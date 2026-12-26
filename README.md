# Krikbuzz Live — realtime cricket match centre with grounded AI

**Live app:** https://krikbuzz-production-92fc8bc6.up.railway.app  
**Repository:** https://github.com/adityy9501/KrikBuzz

Guests can open the live match centre and watch scores, the ball-by-ball feed,
summaries, leaderboard and read-only fan chat without an account. Logging in
unlocks predictions, sending chat messages and wicket alerts; admin accounts
can also trigger simulation (`POST /api/matches/demo/simulate`).

A production-grade full-stack implementation of the Round 2 problem statement:
ball-by-ball live scores, predictions with a scored leaderboard, fan chat with
rate limiting and AI moderation, an AI innings summary, and an **"Ask the
match"** Q&A that can never invent a number.

```
React PWA (mobile-first) ──HTTPS/WSS──> Fastify API + raw-ws hub (stateless, N×)
                                              │                │
                                    Postgres (source of truth)  Redis/Valkey (pub/sub, locks, limits)
                                              ▲                ▲
                          Background: outbox relay → AI jobs → demo simulator (leader-elected)
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for the component diagram, data model, realtime state machine, AI guardrails, retention strategy and trade-offs.

## Repository layout

```
backend/    Fastify API, WebSocket hub, worker (relay + AI jobs + simulator)
  src/domain/cricket.ts        pure scoring rules (unit-tested)
  src/services/delivery.ts     recordDelivery(): THE transaction
  src/services/hub.ts          raw ws hub: subscribe → replay → flush → live
  src/services/outbox-relay.ts ordered, leader-elected event publisher
  src/ai/                      LLM client, commentary, Ask, moderation, summaries
  migrations/                  SQL schema
  test/unit, test/integration
frontend/   React 19 + Vite + TanStack Query + Tailwind v4 PWA
scripts/    smoke.mjs, g1-two-instances.mjs, loadtest.mjs
certs/      Aiven project CA (Postgres TLS verification)
```

## Quick start

```bash
npm install
cp .env.example .env          # fill in DATABASE_URL / REDIS_URL / LLM_API_KEY
npm run migrate               # applies SQL migrations (advisory-locked)
npm run seed:admin            # creates the admin user from ADMIN_* env + always-live `demo` match
npm run dev                   # API :3000 + worker + web :5173
```

Production build (API serves the built PWA). Background workers run
**inside the API process by default** (`WORKERS_MODE=embedded`, one container
— claapo-style); every loop is leader-elected/lock-protected so scaling the
API horizontally stays safe:

```bash
npm run build && npm start     # API on :3000 serving frontend/dist
# or: docker compose up --build   (single service)

# Optional split (scale background work independently):
WORKERS_MODE=separate npm start            # API only
WORKERS_MODE=separate npm run start:worker # worker only
```

## Required contract (all covered by `npm run test:integration`)

| Endpoint | Notes |
|---|---|
| `GET /api/health` | `{ "status": "ok" }` |
| `POST /api/auth/signup` / `login` | `{ token, user }`, Bearer auth, Argon2id |
| `GET /api/matches` | list + per-innings score + `predictionWindow` |
| `GET /api/matches/:id/balls?since=` | every ball after `seq`, ascending (safety cap 2000); optional `before=&limit=` pages older/newest (limit max 500) and returns `hasMore` |
| `GET /api/matches/:id/chat?before=&limit=` | latest 50 messages (oldest→newest) + `hasMore`; `before=<messageId>` pages older |
| `WS /ws?matchId=&since=` | raw JSON frames, `{"type":"ball","seq":N,…}` |
| `POST /api/matches/:id/predictions` | `{innings, over, bucket}` — 0-based over |
| `GET /api/matches/:id/leaderboard` | ranked, points DESC |
| `POST /api/matches/:id/chat` | 5/10s per user (Redis Lua), abuse → 422 |
| `POST /api/matches/:id/ask` | `{ "answer": "..." }` |
| `POST /api/matches/:id/simulate` | admin only (403 for fans) |

## How the hard parts work

### M3 — realtime and reconnect (the walkthrough question)

`recordDelivery()` writes the ball, updates the score, settles predictions and
inserts an **outbox event in one transaction** on a row-locked match (`FOR
UPDATE`), so `seq` is contiguous and can never skip or collide. The relay
publishes committed outbox rows in id order (one leader via pg advisory lock);
the hub fans each Redis publish to its local sockets. The simulator/admin path
also publishes the ball event directly to Redis immediately after commit to cut
latency; the relay's later duplicate ball is dropped by the hub's `seq` dedupe.
Non-ball events (e.g. leaderboard invalidation) stay relay-only, so clients
receive them once.

Per connection the hub runs a fixed state machine:

1. **Subscribe to the match channel first** and buffer live events.
2. **Replay missed balls**: if the hub is already at the live edge
   (`since >= hub.lastSeq`) replay is skipped; otherwise it serves the gap from
   its bounded 500-ball in-memory ring when the ring covers it, falling back to
   the outbox `LEFT JOIN balls` query (`seq > since`, limit 5000, commentary
   merged in) for older gaps or a cold hub.
3. Send the missed balls in order.
4. Flush the buffer, dropping any `seq` already sent (at-least-once dedupe).
5. Switch to live.

Subscribe-before-query closes the race where a ball commits between replay and
live; a crash between publish and outbox-marking can duplicate an event but
never lose one — clients dedupe by `seq` and detect gaps (the client fetches
`balls?since=` REST catch-up if it ever sees `seq > last+1`).

### M6 — how the AI is prevented from inventing stats

- **Commentary**: generated from a persisted *fact packet* only, after the ball
  is already broadcast (the feed never waits on the LLM). Every integer in the
  generated line must exist in the facts, otherwise one retry then a
  deterministic template — so every ball always gets one line. Commentary
  jobs are **batched** (one LLM call covers up to 8 balls, calls spaced ≥8s):
  free LLM tiers cap requests/minute (Groq on-demand: 10 RPM) while balls
  arrive ~24/min, and batching is the only way every ball keeps an AI line
  within that budget. When the provider reports a long-horizon limit (daily
  quota), the worker honours the retry-after window, pauses the LLM path and
  covers balls with templates until the window expires — then AI resumes
  automatically, with zero wasted calls in between.
- **Ask the match**: the LLM only *classifies* the question into an allowlisted
  intent (`top_scorer`, `batter_runs`, `current_score`, `run_rate`, `target`,
  `over_runs`, `recent_balls`, …). The **server** executes that query, then the
  LLM phrases an answer from the returned evidence; LLM JSON is runtime-validated
  before any query runs, and every number in the answer is checked against the
  evidence numbers plus over digits derived from `legal_balls` (no blanket small
  number allowlist). Unsupported questions -> refusal, not a guess. No LLM key?
  Keyword intent detection + deterministic templates.
- **Moderation**: deterministic rules always run (incl. censored variants);
  the LLM classifier adds context. If the classifier is unavailable (rate
  limit/outage) the system degrades to rules-only — clear abuse still gets
  422, and chat never goes down with the LLM.

### Predictions (M4) — locking without timers

The prediction window is derived from stored balls: while no delivery of over
*N* exists, *N* is open; the first ball of *N* closes it. Both prediction
inserts and ball recording take the same match row lock, so a prediction can
never land after the over started, and a unique constraint
`(match, loop, user, innings, over)` makes duplicates impossible (409).
Settlement runs inside the ball's transaction when the 6th legal ball commits
(or the innings ends): **10** exact bucket, **3** adjacent, **0** otherwise —
over totals include extras (`1+0+4+wd+0+0+0 = 6` → `6-10`).

### G1 — two hubs, one Redis (proven)

`node scripts/g1-two-instances.mjs` starts a second API instance and asserts:
one forced ball reaches clients on *both* instances with the same `seq`
within 1s, and a client reconnecting to the *other* instance replays the miss.

## Storage retention (stays up until 31 Jan)

The simulator loops the demo match forever (~1 ball / 2.5s ≈ 35k balls/day). At
every loop rollover it prunes inside the same transaction: keep the last 10
loops (~700 balls ≈ 30 min) of balls, predictions, innings, summaries; drop
outbox replay rows and commentary/summary jobs older than the kept seq; drop
published non-seq outbox rows after a day. Every feature is loop-scoped
(WHERE loop = current_loop), so scoring, Ask, leaderboards and WS replay only
need the recent window and the free-tier database stays small.
## What breaks first at 100,000 fans (walkthrough answer)

1. **Per-node WebSocket fanout + egress** — 100k sockets ≈ tens of MB per ball;
   first wall is memory/sockets per process. Mitigation: stateless hubs behind
   an LB (8–12 nodes), one Redis subscription per match per hub (already the
   design), compact payloads, slow-consumer disconnect with REST replay.
2. **Reconnect storms** hammering replay queries → jittered backoff (client
   has it), 5s match-probe cache (server has it), batched replay, read replica.
3. **Redis hot channel** for chat vs balls → already split by concern in the
   event types; split channels next.
4. **LLM moderation spend** at max chat rate → tiered moderation + tighter
   per-user limits.

The 50-client fanout (<1s) and p95 load test (`npm run loadtest`) measure the
same axis today.

## Testing

```bash
npm run test:api          # unit + integration (stack must be running)
npm run test:web          # component/logic tests
node scripts/smoke.mjs    # 22-check contract smoke test
node scripts/loadtest.mjs 50   # fan-out p50/p95/max, fails if p95 > 1s
```

## Security notes

- Argon2id password hashing; opaque session tokens stored **hashed** (SHA-256),
  constant-time comparisons on verification paths.
- Roles (`fan`/`admin`) enforced server-side on every privileged route.
- Zod validation on every body; parameterised SQL everywhere; reflected-origin
  CORS (`origin: true`) for this Bearer-token API (no cookies) so external
  evaluation harnesses can call the live link from any browser origin; Helmet
  headers; 64 kB body limit; auth/ask IP rate limits.
- Postgres TLS verified against the Aiven project CA (`verify-full` semantics).
- LLM keys live only on the server; the browser never sees them.
- No `dangerouslySetInnerHTML` anywhere; every WS frame is schema-validated
  before use; chat/ask inputs length-limited client- and server-side.

## Test logins

- **Admin** — `admin@krikbuzz.live` / `ChangeMe!Admin123` (seeded from
  `ADMIN_*` env by `npm run seed:admin`). Role `admin`, required for
  `POST /api/matches/:id/simulate`.
- **Fan** — sign up in the UI with any email/password (role `fan`). The admin
  account can also be used as a fan everywhere else.

## Feature status

| Requirement | Status |
|---|---|
| M1 auth + roles (server-enforced) | live |
| M2 sequenced balls, correct scorecard | live |
| M3 <1s fan-out + reconnect replay (`since=`) | live (50-client test green) |
| M4 prediction locking/scoring/leaderboard | live (409 on duplicates) |
| M5 chat, 5/10s rate limit, AI moderation 422 | live |
| M6(a) grounded commentary per ball, non-blocking | live (batched LLM + template fallback) |
| M6(b) grounded Ask + refusals | live (intent → server query → evidence-checked phrasing) |
| M7 responsive PWA, loading/empty/error states | live |
| G1 two hubs via Redis pub/sub | proven (`scripts/g1-two-instances.mjs`) |
| G2 AI innings summary + 3 highlights | live |
| Bonus: wicket push (+ in-tab alert fallback when the browser push service is unavailable), offline PWA, voice Ask | live |

## AI usage log

| Date | Provider / model | Used for | Notes |
|---|---|---|---|
| 2026-12-23 | Groq `llama-3.1-8b-instant` | commentary, Ask, moderation | first live wiring; model since deprecated |
| 2026-12-23 | Groq `qwen/qwen3.8-27b` | commentary, Ask, moderation | 10 req/min — too low for 24 balls/min |
| 2026-12-23 | Groq `openai/gpt-oss-20b` | commentary, Ask, moderation | batching added (1 call ≤ 8 balls, ≥8s apart); daily quota enforced |
| 2026-12-25 | Euron EURI `deepseek-ai/DeepSeek-V4-Flash-0731` | commentary, Ask, moderation | **current**; OpenAI-compatible, JSON mode, ~2–4s/call |

Every provider failure path is tested: 429/500 → retry-after honoured → pause
→ deterministic template/rules fallback → auto-resume. The app runs fully
without an LLM key.

## Environment

See [.env.example](.env.example). Required: `DATABASE_URL`, `REDIS_URL`.
Optional: `LLM_API_KEY` (Groq/OpenRouter/OpenAI-compatible — everything degrades
to deterministic fallbacks without it).
