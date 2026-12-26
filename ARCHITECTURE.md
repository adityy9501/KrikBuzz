# Architecture — Krikbuzz Live

Realtime cricket match centre: React PWA, Fastify API + raw-`ws` hub, Postgres
(source of truth), Redis/Valkey (pub/sub, locks, rate limits), and a
leader-elected simulator that drives the always-live `demo` match forever.

```
 ┌──────────────────────────────┐
 │  React 19 PWA (Vite, TW v4)  │   mobile-first: Live · Predict · Chat · Ask
 │  TanStack Query + MatchSocket│   service worker: app shell offline + push
 └───────────────┬──────────────┘
                 │ HTTPS REST + WSS /ws?matchId=&since=
                 ▼
 ┌──────────────────────────────┐        ┌─────────────────────────────────┐
 │  Fastify API (stateless, N×) │◄──────►│  Postgres (Aiven, TLS verify)   │
 │  auth · matches · preds      │        │  users/sessions · matches       │
 │  chat · ask · push · static  │        │  innings · balls · predictions  │
 │  + WebSocket hub (raw ws)    │        │  chat · outbox · jobs           │
 │  + embedded worker (1×)      │        │  summaries · ask_logs (JSONB)   │
 └──────────┬───────────────────┘        └─────────────────────────────────┘
            │ pub/sub (match:{id} channel)
            ▼
 ┌──────────────────────────────┐
 │  Redis/Valkey                │   pub/sub · Lua rate limit · simulator lock
 └──────────────────────────────┘
            ▲
 ┌──────────┴───────────────────┐
 │  Worker loops (embedded or   │   outbox relay (pg advisory-lock leader)
 │  separate process):          │   AI jobs (SKIP LOCKED claim)
 │  relay · jobs · simulator    │   simulator (Redis lock, 2.5s tick)
 └──────────────────────────────┘
```

## Components

| Piece | File(s) | Responsibility |
|---|---|---|
| Domain rules | `backend/src/domain/cricket.ts` | Pure strike rotation, over/innings end, score math (unit-tested) |
| Delivery transaction | `backend/src/services/delivery.ts` | The only write path for a ball: ball + score + prediction settle + outbox + commentary job in **one** tx |
| Outbox relay | `backend/src/services/outbox-relay.ts` | Publishes committed outbox rows to Redis in `id` order; one leader via `pg_try_advisory_lock`; ball-only fast-path helper publishes committed balls directly |
| WebSocket hub | `backend/src/services/hub.ts` | `/ws` upgrade, subscribe-first → replay → flush → live, seq dedupe, slow-consumer cut |
| AI jobs | `backend/src/services/jobs.ts` | Commentary batches (≤8 balls/call) + innings summaries, retries, stale-claim reclaim |
| Simulator | `backend/src/services/simulator.ts` | 2.5s tick, Redis lock leader, 6-over innings, infinite loop reset + retention pruning |
| AI | `backend/src/ai/*` | LLM client, grounded commentary, Ask (intent → SQL → evidence check), moderation, summaries |
| Auth | `backend/src/services/auth.ts` | Argon2id hashes, opaque session tokens stored SHA-256, `fan`/`admin` roles |
| Predictions | `backend/src/services/predictions.ts` | Window from stored balls, insert under match row lock, settle on over end, loop-scoped leaderboard, Redis Lua chat limiter |
| Push | `backend/src/services/push.ts` | VAPID web-push on wickets (subscription storage in `push_subscriptions`) |
| PWA | `frontend/src/**`, `frontend/public/sw.js` | Live UI, offline shell + last-scorecard snapshot, push SW, voice Ask |

## Data model (PostgreSQL)

- `users(id, email unique lower, password_hash, name, role fan|admin)`
- `sessions(id, user_id, token_hash unique, expires_at)` — only SHA-256 of the bearer token is stored.
- `matches(id pk ('demo'), title, teams, overs_per_innings, status live|finished, sim_enabled, current_loop, next_seq, sim_state jsonb)` — `FOR UPDATE` row lock serialises balls and predictions.
- `innings(match_id, loop, number 1|2, runs, wickets, legal_balls, target, is_complete, ended_reason)` — unique `(match, loop, number)`; partial unique index: one active innings per loop.
- `balls(match_id, seq, loop, innings, over, delivery_in_over, legal, extras, runs, wicket, striker/bowler, score snapshot, commentary, commentary_source, created_at)` — unique `(match_id, seq)`, indexes for feed, replay, per-over aggregates. Score snapshot is correct *to the ball*.
- `predictions(match_id, loop, innings, over, user_id, bucket 0-5|6-10|11+, points, is_exact)` — unique `(match, loop, innings, over, user_id)`; partial index for leaderboard.
- `chat_messages(match_id, user_id, text ≤280, created_at)`.
- `outbox(id, channel, event jsonb, published_at)` — transactional outbox for ordered broadcast; partial index on unpublished rows.
- `jobs(id, kind commentary|innings_summary, dedupe_key unique, payload, status, attempts, available_at, locked_at)` — Postgres queue with `FOR UPDATE SKIP LOCKED`.
- `innings_summaries(match_id, loop, innings, summary, highlights jsonb[3], source llm|template)` — unique `(match, loop, innings)`.
- `ask_logs(question, answer, intent, source, evidence jsonb)` — audit trail for every Ask.

### Retention (must stay up until 31 Jan on Aiven free tier)

The demo match loops forever at ~1 ball / 2.5s (~35k balls/day). To keep the
database bounded, `simulator.startNextLoop()` prunes in the same transaction:
keep the last **10 loops** (~700 balls, ~30 min) of `balls`, `predictions`,
`innings_summaries`, `innings`; delete outbox replay rows and commentary/
summary jobs older than the kept `MIN(seq)` / loop; drop published non-seq
outbox events after 1 day. Every read path is loop-scoped (`WHERE loop = current_loop`),
so pruning cannot affect scoring, Ask or leaderboards; WS replay only needs
the recent window (clients older than that simply resume at the oldest kept ball).

## The write path — one ball, one transaction

`recordDelivery()` (`FOR UPDATE` on the match row):

1. Allocate `matches.next_seq`; insert `balls` with per-ball score snapshot.
2. Update `innings` (runs, wickets, legal balls, over/innings completion; innings 2 target).
3. If the over just completed, **settle** that over's predictions in the same tx: exact bucket = 10, adjacent = 3, else 0.
4. Insert outbox row `{type:'ball', seq, matchId, …}`.
5. Enqueue a `commentary` job (`dedupe_key = commentary:{matchId}:{seq}`).
6. On wicket, enqueue push notification (async worker).

Commit → outbox relay publishes to `match:{id}` → hub fans out. Because the
outbox row is in the same tx, **a committed ball can never be lost** between DB
and Redis; at-least-once duplicates are absorbed by seq dedupe. The simulator
and admin delivery path also publish the committed ball event directly to Redis
as a low-latency fast path; non-ball events (leaderboard invalidation) stay
relay-only so clients receive them once.

## Realtime protocol (M3)

Client: `WS /ws?matchId=demo&since=<lastSeq>` (raw JSON frames).

Server `MatchHub.onConnection` state machine per socket:

1. **Subscribe first** to `match:{id}` in Redis and buffer live events for this client (crash-safe: nothing published after the subscribe can be missed).
2. **Replay** missed balls in order: at the live edge (`since >= hub.lastSeq`) replay is skipped entirely; near-edge gaps are served from the hub's bounded 500-ball in-memory ring; older gaps (or a cold hub) fall back to the `outbox` query (`seq > since`, limit 5000) with `balls` left-joined for stored `commentary` + `commentarySource`.
   - If the hub has not observed any ball yet it uses a single coalesced DB replay cached by the first waiting client, so a connect storm on a cold hub costs one query instead of one per socket.
3. **Flush** the buffer sorted by seq, dropping balls `<= client.lastSeq` (dedupe).
4. **Live**: forward every event for the match channel.

Event types: `ball`, `commentary`, `chat`, `leaderboard`, `innings_summary`, `new_loop`, `ready`, `error`.

Important detail: `commentary` carries the same `seq` as its ball and arrives
later. The dedupe cursor therefore only advances on `ball` events; commentary
events always pass through. (This was a real bug caught in review: previously
commentary events were dropped as "duplicates", so the feed never showed AI
lines live.)

Client `MatchSocket`: sends its last seq on every reconnect, detects gaps
(`seq > last+1`) and asks the hook to REST-catch-up (`balls?since=`), jittered
exponential backoff 0.5s→10s, pauses nothing on hidden tabs (browser throttles).
`useLiveMatch` joins REST + WS by seq, keeps up to 1500 loaded balls (feed
renders the newest 15 with "Load older" paging), and persists the last
scorecard snapshot in `localStorage` for the offline PWA.

Hub scale-out (G1): hubs are stateless except their Redis subscription; any
instance can serve any client, and a client reconnecting to another instance
replays from Postgres/outbox. `scripts/g1-two-instances.mjs` proves one ball
reaches both instances < 1s and reconnect cross-instance replays. Near-edge
replays come from a bounded 500-ball in-memory ring per hub (one coalesced DB
replay on a cold hub), so a 50-client connect/reconnect storm costs at most one
query instead of 50; older gaps fall back to Postgres/outbox.

## Predictions (M4)

- Window is **derived from stored balls** (no timers): over `N` is open while no
  delivery of over `N` exists; the first ball of `N` closes it.
- `POST /predictions` takes the same match row lock as delivery, so a
  prediction can never land after the over starts; unique constraint →
  duplicate is `409`.
- Settlement happens inside the 6th legal ball's transaction (or innings end).
  Over total includes extras. Leaderboard is `SUM(points)` for the **current
  loop** (fresh race every ~4-minute loop).

## AI guardrails (M6) — "how do you stop the model inventing stats?"

**Commentary (per ball, never blocking the feed):**
- Facts come only from the persisted ball row (striker, bowler, runs, extras, wicket, score, over).
- Generated *after* broadcast by the job worker; the live path never awaits the LLM.
- One LLM call covers up to **8 pending balls** (free-tier RPM is ~10/min while balls arrive ~24/min), calls spaced ≥8s.
- Every integer in the generated line must appear in that ball's fact packet (`commentaryIsGrounded`); otherwise one retry, then a deterministic template. Every ball always gets exactly one line, `source = llm | template`.
- Rate limits: honour `Retry-After`; short window → retry; long horizon (daily quota) → pause the AI path and cover with templates until the window expires, then auto-resume.
- Writes use `UPDATE ... WHERE commentary IS NULL`; only the worker that won the write publishes the `commentary` event (no conflicting text across replicas).

**Ask the match:**
- LLM (or keyword fallback) only *classifies* into an allowlisted intent (`top_scorer`, `top_bowler`, `batter_runs`, `bowler_wickets`, `current_score`, `run_rate`, `target`, `over_runs`, `recent_balls`, `match_status`).
- The **server** runs parameterised, loop-scoped SQL and builds an evidence object.
- The LLM only *phrases* an answer from that evidence; every number in the answer is validated against the evidence (`numbersIn`), else template/fallback.
- Unknown/out-of-scope question → deterministic refusal (never a guess). Every call is logged in `ask_logs`.

**Moderation:** deterministic abuse rules always run (including obfuscated variants); the LLM classifier adds context when available. If the LLM is down/rate-limited, rules-only still returns 422 for abuse, so chat never depends on the provider.

## Failure modes & trade-offs

| Decision | Trade-off / why |
|---|---|
| Postgres outbox + Redis pub/sub instead of Redis-only publish | Extra table + relay latency (~100ms poll), but no lost ball between commit and broadcast; ordering guaranteed by outbox id |
| One DB transaction per ball with row lock | Serialises delivery and predictions per match (fine: 1 match, 1 ball / 2.5s); gives contiguous `seq`, atomic prediction locking |
| Batched LLM commentary | Line latency up to ~tens of seconds instead of ~3s, but fits free-tier RPM and keeps LLM spend bounded; feed/ball is never delayed |
| Embedded workers by default (`WORKERS_MODE=embedded`) | Simpler single Railway service; every loop is leader-elected/lock-protected so horizontal scale stays safe; split with `WORKERS_MODE=separate` when needed |
| Raw `ws` instead of Socket.IO | No protocol overhead, exact control of frames/replay, tiny dependency |
| Outbox replay enriched by join on `balls` | Replay query costs a join, but reconnecting clients receive commentary too; skipped entirely at the live edge |
| Retention of last 10 loops | Old history unavailable after ~30 min, in exchange for bounded storage on free tier and clean UI/summaries; all features are loop-scoped so nothing breaks |
| Offline snapshot in localStorage | Only last scorecard + 60 balls, not full offline actions; enough for the bonus "offline scorecard" while keeping data RLS-free and tiny |
| Pagination (balls + chat) | `balls?since=` keeps the contract (every ball after seq, ascending, cap 2000); optional `limit` (max 500) / `before=<seq>` pages history and adds `hasMore`. `chat` keyset-pages on `(created_at, id)` with `before=<messageId>`. UI renders 15 balls at a time with "Show older"/"Load older events" and "Back to latest"; loaded balls capped at 1500 in memory |

## What breaks first at 100,000 fans

1. **Per-node socket/egress** — 100k sockets × ~300B per ball × 24/min; first wall is memory/FDs per process and the 1Gbps NIC. Mitigate: stateless hubs behind an LB (8–12 nodes), one Redis subscription per match per node (already the design), shorter payloads, gzip/permessage-deflate, slow-consumer disconnect with REST replay.
2. **Reconnect storms** — replay queries hammer the pool. Mitigate: `since >= lastSeq` fast path (already), 5s match-probe cache, jittered client backoff, read replica for replay.
3. **Redis fan-out** — one hot `match:demo` channel; split by event type (chat/leaderboard separate from balls) next.
4. **AI spend** — moderation on every chat message; tighter per-user limits, rule-first moderation, or a dedicated small model.

## Deployment

- **Railway** single service (`KrikBuzz`) builds the Docker image from GitHub `main`, runs `node backend/dist/index.js` with `WORKERS_MODE=embedded`; API serves REST + `/ws` + built PWA on the same origin. CORS uses `origin: true` (Bearer tokens, no cookies) so external evaluation harnesses can call the API from any browser origin; `CORS_ORIGINS` remains in config/env for dev tooling but does not reject origins.
- Aiven Postgres (TLS verified against `certs/aiven-project-ca.pem`) and Aiven Valkey (`rediss://`).
- LLM: any OpenAI-compatible endpoint via `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` (currently Euron EURI `deepseek-ai/DeepSeek-V4-Flash-0731`). Empty key = deterministic fallbacks everywhere.
- Health: `GET /api/health` → `{"status":"ok"}`.
- Local: `npm run dev` (API + worker + Vite) or `npm run build && npm start`; `docker compose up --build` for a single container.

## Verification

- `npm test --prefix backend` — 27 contract tests (every required endpoint), realtime tests (50 concurrent clients <1s; reconnect replay in order), unit cricket rules.
- `npm test --prefix frontend` — socket parser, validation, scoreboard rendering.
- `node scripts/smoke.mjs` — 22-check end-to-end contract smoke (base URL overridable via `SMOKE_BASE`).
- `node scripts/loadtest.mjs 50` — WS fan-out p50/p95/max, p95 must be < 1000ms.
- `node scripts/g1-two-instances.mjs` — cross-instance fan-out + replay via Redis.

## Walkthrough crib sheet

- **Reconnecting fan gets missed balls:** client sends `since=lastSeq` → hub subscribes first, replays missed balls from its 500-ball ring (or `outbox LEFT JOIN balls` for older/cold gaps), flushes buffered live events with seq dedupe, then live; gaps trigger REST catch-up; client also refetches on tab visible.
- **Stopping the AI inventing stats:** commentary grounded by integer-subset check against persisted fact packet; Ask LLM JSON is runtime-validated before any query, then intent→server SQL→evidence→answer-number check against evidence numbers plus over digits derived from `legal_balls`; refusal otherwise; prompt-injection resistant because the model never generates queries and never sees raw free-form facts beyond the evidence packet.
- **What breaks first at 100k:** socket/egress per node → stateless hubs + LB; reconnect storm → fast path + probe cache + backoff; Redis hot channel → channel split; AI spend → rule-first moderation.
- **Scaling background work:** `WORKERS_MODE=separate` + `npm run start:worker`; relay leader via pg advisory lock, jobs via `SKIP LOCKED`, simulator via Redis lock.
