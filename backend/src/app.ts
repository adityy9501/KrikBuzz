import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import type { WebSocketServer } from 'ws';
import type pg from 'pg';
import type Redis from 'ioredis';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from './config.js';
import {
  HttpError,
  authenticate,
  createUser,
  loginUser,
  requireAdmin,
  type AuthenticatedUser,
} from './services/auth.js';
import {
  getLeaderboard,
  getMyPredictions,
  getPredictionWindow,
  placePrediction,
  checkChatRateLimit,
} from './services/predictions.js';
import { postChat, recentChat } from './services/chat.js';
import { askTheMatch } from './ai/ask.js';
import { moderateWithLlm } from './ai/moderation.js';
import { recordDelivery, type MatchRow, type BallRow } from './services/delivery.js';
import { publishBallFastPath } from './services/outbox-relay.js';
import { randomOutcome } from './services/simulator.js';
import { MatchHub } from './services/hub.js';
import { PushService, isPushSubscription } from './services/push.js';
import type { LlmClient } from './ai/llm.js';
import { channelFor } from './redis.js';

export interface AppDeps {
  config: AppConfig;
  pool: pg.Pool;
  redis: Redis;
  subscriber: Redis;
  llm: LlmClient;
  push: PushService;
}

const signupSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(80),
});
const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128),
});
const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(0).max(49),
  bucket: z.enum(['0-5', '6-10', '11+']),
});
const chatSchema = z.object({ text: z.string().min(1).max(280) });
const askSchema = z.object({ question: z.string().min(1).max(500) });

function parseBody<T>(schema: z.ZodSchema<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new HttpError(400, 'invalid_body', 'Invalid request body', result.error.flatten());
  }
  return result.data;
}

/** Best-effort in-memory sliding window for auth/ask endpoints. */
function makeIpLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = Date.now();
    const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (list.length >= limit) {
      hits.set(key, list);
      return false;
    }
    list.push(now);
    hits.set(key, list);
    if (hits.size > 10_000) hits.clear();
    return true;
  };
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, pool, redis, subscriber, llm, push } = deps;
  const app = Fastify({
    logger: false,
    trustProxy: config.trustProxy,
    bodyLimit: 64 * 1024,
  });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    // Bearer-token API (no cookies): reflect any origin so the live link also
    // works when a test harness calls it from another browser origin.
    origin: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  const authLimit = makeIpLimiter(30, 60_000);
  const askLimit = makeIpLimiter(20, 60_000);

  app.setErrorHandler((error, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof HttpError) {
      void reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      });
      return;
    }
    if ((error as { statusCode?: number }).statusCode === 429) {
      void reply.status(429).send({ error: 'rate_limited', message: 'Too many requests' });
      return;
    }
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'unhandled error',
        route: request.url,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    void reply.status(500).send({ error: 'internal_error', message: 'Internal server error' });
  });

  async function optionalAuth(request: FastifyRequest): Promise<AuthenticatedUser | null> {
    try {
      return await authenticate(pool, request.headers.authorization);
    } catch {
      return null;
    }
  }

  async function requiredAuth(request: FastifyRequest): Promise<AuthenticatedUser> {
    return authenticate(pool, request.headers.authorization);
  }

  // ── Health ────────────────────────────────────────────────────────────────
  app.get('/api/health', async () => ({ status: 'ok' }));

  // ── Auth ──────────────────────────────────────────────────────────────────
  app.post('/api/auth/signup', async (request, reply) => {
    const ip = request.ip;
    if (!authLimit(`signup:${ip}`)) {
      return reply.status(429).send({ error: 'rate_limited', message: 'Too many signups' });
    }
    const body = parseBody(signupSchema, request.body);
    const result = await createUser(pool, body);
    return reply.status(201).send(result);
  });

  app.post('/api/auth/login', async (request, reply) => {
    const ip = request.ip;
    if (!authLimit(`login:${ip}`)) {
      return reply.status(429).send({ error: 'rate_limited', message: 'Too many logins' });
    }
    const body = parseBody(loginSchema, request.body);
    const result = await loginUser(pool, body);
    return reply.send(result);
  });

  app.get('/api/auth/me', async (request, reply) => {
    const user = await requiredAuth(request);
    return reply.send({ user });
  });

  // ── Matches ───────────────────────────────────────────────────────────────
  async function matchSummary(match: MatchRow) {
    const innings = (
      await pool.query(
        `SELECT number, batting_team, bowling_team, runs, wickets, legal_balls,
                current_over, deliveries_in_over, target, is_complete, ended_reason
           FROM innings WHERE match_id = $1 AND loop = $2 ORDER BY number`,
        [match.id, match.current_loop],
      )
    ).rows;
    const predictionWindow = await getPredictionWindow(pool, match.id);
    return {
      id: match.id,
      title: match.title,
      teamA: match.team_a,
      teamB: match.team_b,
      venue: match.venue,
      format: match.format,
      oversPerInnings: match.overs_per_innings,
      status: match.status,
      loop: match.current_loop,
      lastSeq: match.next_seq,
      innings,
      predictionWindow,
      updatedAt: match.updated_at,
    };
  }

  app.get('/api/matches', async (_request, reply) => {
    const matches = (
      await pool.query<MatchRow>(`SELECT * FROM matches ORDER BY created_at ASC`)
    ).rows;
    return reply.send({ matches: await Promise.all(matches.map(matchSummary)) });
  });

  app.get('/api/matches/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const match = (
      await pool.query<MatchRow>('SELECT * FROM matches WHERE id = $1', [id])
    ).rows[0];
    if (!match) return reply.status(404).send({ error: 'not_found', message: 'Match not found' });
    return reply.send({ match: await matchSummary(match) });
  });

  app.get('/api/matches/:id/balls', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { since?: string; before?: string; limit?: string };
    const sinceRaw = query.since ? Number.parseInt(query.since, 10) : Number.NaN;
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
    const beforeRaw = query.before ? Number.parseInt(query.before, 10) : Number.NaN;
    const before = Number.isFinite(beforeRaw) && beforeRaw > 0 ? beforeRaw : null;
    const limitRaw = query.limit ? Number.parseInt(query.limit, 10) : Number.NaN;
    // Contract: `balls?since=` returns EVERY ball after seq (up to the safety
    // cap). `limit` is optional for pagination and capped at 500.
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, limitRaw) : 2000;

    // Newest-first page, then reversed so callers always get ascending seq.
    // `since` = live catch-up cursor; `before` = older-history cursor.
    const rows = (
      await pool.query<BallRow>(
        `SELECT * FROM balls
          WHERE match_id = $1 AND seq > $2 AND ($3::bigint IS NULL OR seq < $3)
          ORDER BY seq DESC
          LIMIT $4`,
        [id, since, before, limit + 1],
      )
    ).rows;
    const hasDroppedOlder = rows.length > limit;
    const kept = hasDroppedOlder ? rows.slice(0, limit) : rows;
    let hasMore = hasDroppedOlder;
    if (!hasMore && kept.length > 0) {
      const oldest = kept[kept.length - 1]!.seq;
      const older = await pool.query<{ more: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM balls WHERE match_id = $1 AND seq < $2) AS more',
        [id, oldest],
      );
      hasMore = Boolean(older.rows[0]?.more);
    }
    return reply.send({ balls: kept.reverse().map(serialiseBall), hasMore });
  });

  app.get('/api/matches/:id/summaries', async (request, reply) => {
    const { id } = request.params as { id: string };
    const rows: Array<{ highlights: unknown; [key: string]: unknown }> = (
      await pool.query(
        `SELECT loop, innings, summary, highlights, source, created_at
           FROM innings_summaries WHERE match_id = $1 ORDER BY loop, innings`,
        [id],
      )
    ).rows;
    return reply.send({
      // pg returns jsonb already parsed; be defensive about string values.
      summaries: rows.map((row) => ({
        ...row,
        highlights:
          typeof row.highlights === 'string' ? JSON.parse(row.highlights) : row.highlights,
      })),
    });
  });

  // ── Predictions ───────────────────────────────────────────────────────────
  app.post('/api/matches/:id/predictions', async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await requiredAuth(request);
    const body = parseBody(predictionSchema, request.body);
    const result = await placePrediction(pool, id, user, body);
    await redis
      .publish(
        channelFor(config.redisKeyPrefix, `match:${id}`),
        JSON.stringify({ type: 'prediction_placed', matchId: id }),
      )
      .catch(() => {});
    return reply.status(201).send(result);
  });

  app.get('/api/matches/:id/predictions', async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await requiredAuth(request);
    const predictions = await getMyPredictions(pool, id, user.id);
    return reply.send({ predictions });
  });

  app.get('/api/matches/:id/leaderboard', async (request, reply) => {
    const { id } = request.params as { id: string };
    const leaderboard = await getLeaderboard(pool, id);
    return reply.send({ leaderboard });
  });

  // ── Chat ──────────────────────────────────────────────────────────────────
  app.get('/api/matches/:id/chat', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as { before?: string; limit?: string };
    const before = typeof query.before === 'string' && query.before.length > 0 ? query.before : undefined;
    if (before && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(before)) {
      throw new HttpError(400, 'invalid_cursor', 'before must be a message id');
    }
    const limitRaw = query.limit ? Number.parseInt(query.limit, 10) : Number.NaN;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
    const page = await recentChat(pool, id, { before, limit });
    return reply.send(page);
  });

  app.post('/api/matches/:id/chat', async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await requiredAuth(request);
    const body = parseBody(chatSchema, request.body);

    const allowed = await checkChatRateLimit(redis, config.redisKeyPrefix, id, user.id).catch(
      () => true, // Redis down: fail open on the limit, moderation still applies
    );
    if (!allowed) {
      return reply
        .status(429)
        .send({ error: 'rate_limited', message: 'Slow down — max 5 messages per 10 seconds' });
    }

    const moderate = async (text: string) => {
      if (!llm.enabled) return { blocked: false };
      try {
        return await moderateWithLlm(llm, text);
      } catch (error) {
        // Tiered moderation: the deterministic rules already ran and always
        // block clear abuse (422). If the classifier is unavailable (rate
        // limit, outage), degrade to rules-only rather than taking chat down.
        console.error(
          JSON.stringify({
            level: 'error',
            msg: 'llm moderation unavailable, rules-only',
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return { blocked: false };
      }
    };

    const message = await postChat(pool, id, user, body.text, moderate);
    await redis
      .publish(
        channelFor(config.redisKeyPrefix, `match:${id}`),
        JSON.stringify({ type: 'chat', matchId: id, message }),
      )
      .catch(() => {});
    return reply.status(201).send({ message });
  });

  // ── Ask the match ─────────────────────────────────────────────────────────
  app.post('/api/matches/:id/ask', async (request, reply) => {
    const { id } = request.params as { id: string };
    const ip = request.ip;
    if (!askLimit(`ask:${ip}`)) {
      return reply.status(429).send({ error: 'rate_limited', message: 'Too many questions' });
    }
    const body = parseBody(askSchema, request.body);
    const user = await optionalAuth(request);
    const result = await askTheMatch(pool, llm, id, body.question);
    pool
      .query(
        `INSERT INTO ask_logs (match_id, user_id, question, answer, intent, source, evidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, user?.id ?? null, body.question, result.answer, result.intent, result.source, JSON.stringify(result.evidence)],
      )
      .catch(() => {});
    return reply.send({ answer: result.answer, source: result.source });
  });

  // ── Web Push (bonus: wicket notifications) ───────────────────────────────
  app.get('/api/push/public-key', async (_request, reply) =>
    reply.send({ publicKey: push.enabled ? push.publicKey : null }),
  );

  app.post('/api/push/subscribe', async (request, reply) => {
    const user = await requiredAuth(request);
    const body = request.body as unknown;
    if (!isPushSubscription(body)) {
      throw new HttpError(400, 'invalid_subscription', 'Invalid push subscription');
    }
    if (!push.enabled) {
      throw new HttpError(503, 'push_disabled', 'Push notifications are not configured');
    }
    await push.subscribe(user.id, body, request.headers['user-agent']);
    return reply.status(201).send({ ok: true });
  });

  app.post('/api/push/unsubscribe', async (request, reply) => {
    const user = await requiredAuth(request);
    const body = request.body as { endpoint?: unknown };
    if (typeof body?.endpoint !== 'string') {
      throw new HttpError(400, 'invalid_subscription', 'endpoint is required');
    }
    await push.unsubscribe(user.id, body.endpoint);
    return reply.send({ ok: true });
  });

  app.post('/api/push/test', async (request, reply) => {
    const user = await requiredAuth(request);
    if (!push.enabled) {
      throw new HttpError(503, 'push_disabled', 'Push notifications are not configured');
    }
    const result = await push.sendTest(user.id);
    if (result.subscriptions === 0) {
      throw new HttpError(400, 'no_subscription', 'Turn on wicket alerts in this browser first');
    }
    if (result.delivered === 0) {
      throw new HttpError(502, 'push_failed', 'The push service rejected the test notification');
    }
    return reply.send({ ok: true, delivered: result.delivered });
  });

  // ── Admin: manual simulation trigger ──────────────────────────────────────
  app.post('/api/matches/:id/simulate', async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = await requiredAuth(request);
    await requireAdmin(user);
    const outcome = randomOutcome();
    const result = await recordDelivery(pool, { matchId: id, ...outcome });
    await publishBallFastPath(redis, config.redisKeyPrefix, id, result.outboxEvents).catch(() => {});
    return reply.status(201).send({ seq: result.ball.seq });
  });

  // ── Realtime hub + static frontend ────────────────────────────────────────
  const knownMatch = async (matchId: string): Promise<boolean> => {
    const row = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
    return Boolean(row.rows[0]);
  };
  const hub = new MatchHub(app.server, redis, subscriber, pool, config.redisKeyPrefix, knownMatch);
  app.addHook('onClose', async () => {
    await hub.close();
  });
  app.get('/api/realtime/stats', async () => hub.statsSnapshot());

  const indexHtmlPath = path.join(config.webDist, 'index.html');
  let indexHtml: string | null = null;
  if (existsSync(indexHtmlPath)) {
    indexHtml = await import('node:fs/promises').then((fs) => fs.readFile(indexHtmlPath, 'utf8'));
    // index.html enabled so GET / serves the shell (a disabled directory index
    // makes the static plugin answer 403 for "/").
    await app.register(fastifyStatic, { root: config.webDist, prefix: '/', index: ['index.html'] });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/') || request.url.startsWith('/ws')) {
        return reply.status(404).send({ error: 'not_found', message: 'Route not found' });
      }
      // SPA fallback: serve the shell directly (sendFile can 403 under some
      // static-plugin configurations; an in-memory copy is also faster).
      return reply.type('text/html; charset=utf-8').send(indexHtml ?? 'Not found');
    });
  }

  return app;
}

function serialiseBall(ball: BallRow) {
  return {
    seq: ball.seq,
    loop: ball.loop,
    innings: ball.innings,
    over: ball.over,
    deliveryInOver: ball.delivery_in_over,
    legal: ball.legal,
    legalBallInOver: ball.legal_ball_in_over,
    striker: ball.striker,
    nonStriker: ball.non_striker,
    bowler: ball.bowler,
    runsBatter: ball.runs_batter,
    runsExtras: ball.runs_extras,
    extraType: ball.extra_type,
    runsTotal: ball.runs_total,
    isWicket: ball.is_wicket,
    wicketType: ball.wicket_type,
    dismissedBatter: ball.dismissed_batter,
    score: {
      runs: ball.score_runs,
      wickets: ball.score_wickets,
      legalBalls: ball.score_legal_balls,
    },
    commentary: ball.commentary,
    commentarySource: ball.commentary_source,
    createdAt: ball.created_at.toISOString(),
  };
}
