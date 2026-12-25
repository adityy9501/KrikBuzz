import type Redis from 'ioredis';
import type { DbPool } from '../db.js';
import { withTransaction } from '../db.js';
import { HttpError, type PublicUser } from './auth.js';
import { getActiveInnings, isOverStarted, lockMatch } from './delivery.js';

export type Bucket = '0-5' | '6-10' | '11+';

export interface PredictionWindow {
  loop: number;
  innings: number;
  over: number;
}

/**
 * Which over fans may currently predict.
 *
 * While no delivery of the current over exists, the window targets that over;
 * otherwise it targets the next one. Computed from stored balls — no timers.
 */
export async function getPredictionWindow(
  pool: DbPool,
  matchId: string,
): Promise<PredictionWindow | null> {
  const match = (await pool.query('SELECT * FROM matches WHERE id = $1', [matchId])).rows[0];
  if (!match) return null;
  const innings = await getActiveInnings(pool, matchId, match.current_loop);
  if (!innings) return null;
  const overStarted = await isOverStarted(
    pool,
    matchId,
    match.current_loop,
    innings.number,
    innings.current_over,
  );
  return {
    loop: match.current_loop,
    innings: innings.number,
    over: overStarted ? innings.current_over + 1 : innings.current_over,
  };
}

export async function placePrediction(
  pool: DbPool,
  matchId: string,
  user: PublicUser,
  input: { innings: number; over: number; bucket: Bucket },
): Promise<{ points: null; bucket: Bucket; innings: number; over: number }> {
  // Take the match lock so prediction inserts serialise with ball recording:
  // a prediction for over N can never land after the first ball of over N.
  return withTransaction(pool, async (client) => {
    const match = await lockMatch(client, matchId);
    if (match.status === 'finished') {
      throw new HttpError(409, 'match_finished', 'Match is finished');
    }
    const innings = await getActiveInnings(client, matchId, match.current_loop);
    if (!innings) throw new HttpError(409, 'no_innings', 'No active innings');
    if (input.innings !== innings.number || input.over < innings.current_over) {
      throw new HttpError(400, 'invalid_over', 'That over is not open for prediction');
    }
    if (input.over > innings.current_over + 1) {
      throw new HttpError(400, 'invalid_over', 'That over has not been reached yet');
    }
    const started = await isOverStarted(
      client,
      matchId,
      match.current_loop,
      input.innings,
      input.over,
    );
    if (started) {
      throw new HttpError(409, 'over_started', 'This over has already started');
    }
    try {
      await client.query(
        `INSERT INTO predictions (match_id, loop, innings, over, user_id, bucket)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [matchId, match.current_loop, input.innings, input.over, user.id, input.bucket],
      );
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error as { code?: string }).code === '23505') {
        throw new HttpError(
          409,
          'prediction_exists',
          'You already predicted this over',
        );
      }
      throw error;
    }
    return { points: null, bucket: input.bucket, innings: input.innings, over: input.over };
  });
}

export async function getLeaderboard(pool: DbPool, matchId: string, limit = 50) {
  const match = (await pool.query('SELECT current_loop FROM matches WHERE id = $1', [matchId]))
    .rows[0];
  if (!match) throw new HttpError(404, 'not_found', 'Match not found');
  const result = await pool.query(
    `SELECT u.id AS "userId", u.name,
            COALESCE(SUM(p.points), 0)::int AS points,
            COUNT(*)::int AS predictions,
            COUNT(*) FILTER (WHERE p.is_exact)::int AS exacts
       FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.match_id = $1 AND p.loop = $2 AND p.points IS NOT NULL
      GROUP BY u.id, u.name
      ORDER BY points DESC, exacts DESC, u.name ASC
      LIMIT $3`,
    [matchId, match.current_loop, limit],
  );
  return result.rows.map((row, index) => ({ rank: index + 1, ...row }));
}

export async function getMyPredictions(pool: DbPool, matchId: string, userId: string) {
  const result = await pool.query(
    `SELECT innings, over, bucket, points, is_exact, created_at
       FROM predictions WHERE match_id = $1 AND user_id = $2
      ORDER BY created_at DESC LIMIT 100`,
    [matchId, userId],
  );
  return result.rows;
}

/** Sliding-window rate limit: 5 accepted messages per 10 seconds, per user per match. */
const RATE_LIMIT_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local max = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count >= max then
  return 0
end
redis.call('ZADD', key, now, ARGV[4])
redis.call('PEXPIRE', key, window)
return 1
`;

export async function checkChatRateLimit(
  redis: Redis,
  prefix: string,
  matchId: string,
  userId: string,
): Promise<boolean> {
  const key = `${prefix}:ratelimit:chat:${matchId}:${userId}`;
  const result = await redis.eval(
    RATE_LIMIT_LUA,
    1,
    key,
    String(Date.now()),
    String(10_000),
    '5',
    `${Date.now()}:${Math.random()}`,
  );
  return result === 1;
}
