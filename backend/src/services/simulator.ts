import type pg from 'pg';
import type Redis from 'ioredis';
import { recordDelivery, type MatchRow } from './delivery.js';
import { publishBallFastPath } from './outbox-relay.js';

const LOCK_TTL_MS = 5_000;
/**
 * Retention window for the always-looping demo match. Balls/outbox/jobs are
 * pruned per completed loop so the free-tier database cannot fill up before
 * 31 Jan, while keeping enough history for WS replay and the live feed
 * (~10 loops ≈ 20-40 minutes of play).
 */
const KEEP_LOOPS = 10;

interface Outcome {
  runsBatter: number;
  runsExtras: number;
  extraType: 'wide' | 'noball' | 'bye' | 'legbye' | null;
  isWicket: boolean;
  wicketType: string | null;
}

/** Weighted ball-by-ball outcome model. */
export function randomOutcome(rng: () => number = Math.random): Outcome {
  const roll = rng();
  if (roll < 0.06) {
    const types = ['Bowled', 'Caught', 'LBW', 'Run out', 'Stumped'];
    return {
      runsBatter: 0,
      runsExtras: 0,
      extraType: null,
      isWicket: true,
      wicketType: types[Math.floor(rng() * types.length)] ?? 'Bowled',
    };
  }
  if (roll < 0.10) return { runsBatter: 0, runsExtras: 1, extraType: 'wide', isWicket: false, wicketType: null };
  if (roll < 0.115) return { runsBatter: 0, runsExtras: 1, extraType: 'noball', isWicket: false, wicketType: null };
  if (roll < 0.135) return { runsBatter: 0, runsExtras: 1, extraType: 'bye', isWicket: false, wicketType: null };
  if (roll < 0.15) return { runsBatter: 0, runsExtras: 1, extraType: 'legbye', isWicket: false, wicketType: null };
  if (roll < 0.50) return { runsBatter: 0, runsExtras: 0, extraType: null, isWicket: false, wicketType: null };
  if (roll < 0.75) return { runsBatter: 1, runsExtras: 0, extraType: null, isWicket: false, wicketType: null };
  if (roll < 0.83) return { runsBatter: 2, runsExtras: 0, extraType: null, isWicket: false, wicketType: null };
  if (roll < 0.86) return { runsBatter: 3, runsExtras: 0, extraType: null, isWicket: false, wicketType: null };
  if (roll < 0.97) return { runsBatter: 4, runsExtras: 0, extraType: null, isWicket: false, wicketType: null };
  return { runsBatter: 6, runsExtras: 0, extraType: null, isWicket: false, wicketType: null };
}

/**
 * Leader-elected demo simulator. Every tick takes a short Redis lock so only
 * one instance writes balls, even with multiple API/worker processes. A dead
 * leader's lock expires and another instance takes over from the persisted
 * match state — nothing lives only in memory.
 */
export class DemoSimulator {
  private running = false;
  private readonly lockOwner = `${process.pid}:${Math.random().toString(36).slice(2)}`;

  constructor(
    private readonly pool: pg.Pool,
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly intervalMs: number,
  ) {}

  private get lockKey(): string {
    return `${this.prefix}:lock:simulator`;
  }

  async tick(): Promise<boolean> {
    const acquired = await this.redis.set(
      this.lockKey,
      this.lockOwner,
      'PX',
      LOCK_TTL_MS,
      'NX',
    );
    if (acquired !== 'OK') return false;
    try {
      const match = (
        await this.pool.query<MatchRow>(
          `SELECT * FROM matches WHERE sim_enabled = true AND status = 'live' LIMIT 1`,
        )
      ).rows[0];
      if (!match) return false;

      const outcome = randomOutcome();
      const result = await recordDelivery(this.pool, { matchId: match.id, ...outcome });

      // Fast path: publish the ball now that the transaction committed instead
      // of waiting for the relay poll; the relay's later duplicate is dropped
      // by seq. Non-ball events stay relay-only.
      await publishBallFastPath(this.redis, this.prefix, match.id, result.outboxEvents).catch(
        (error) => {
          console.error(
            JSON.stringify({ level: 'error', msg: 'direct publish failed', error: String(error) }),
          );
        },
      );

      // When the match finishes, start the next looping round.
      if (result.matchFinished) {
        await this.startNextLoop(match.id);
      }
      return true;
    } finally {
      // Release only our own lock.
      await this.redis
        .eval(
          `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`,
          1,
          this.lockKey,
          this.lockOwner,
        )
        .catch(() => {});
    }
  }

  /** Reset the match for a fresh loop; seq keeps increasing across loops. */
  private async startNextLoop(matchId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const match = (
        await client.query<MatchRow>('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId])
      ).rows[0];
      if (!match || match.status !== 'finished') {
        await client.query('ROLLBACK');
        return;
      }
      const loop = match.current_loop + 1;
      const sim = match.sim_state ?? {};
      const teams = [match.team_a, match.team_b];
      const orderA = sim.orders?.[match.team_a] ?? [];
      const orderB = sim.orders?.[match.team_b] ?? [];
      await client.query(
        `UPDATE matches SET status = 'live', current_loop = $2, sim_state = $3, updated_at = now()
          WHERE id = $1`,
        [
          matchId,
          loop,
          JSON.stringify({
            ...sim,
            phase: 'innings1',
            striker: orderA[0] ?? 'Batter',
            nonStriker: orderA[1] ?? 'Batter 2',
            nextBatterIndex: 2,
            bowlerIndex: 0,
            bowler: orderB[0] ?? 'Bowler',
          }),
        ],
      );
      await client.query(
        `INSERT INTO innings (match_id, loop, number, batting_team, bowling_team)
         VALUES ($1, $2, 1, $3, $4)`,
        [matchId, loop, teams[0]!, teams[1]!],
      );
      await client.query(
        `INSERT INTO outbox (channel, event) VALUES ($1, $2)`,
        [
          `match:${matchId}`,
          JSON.stringify({ type: 'new_loop', matchId, loop }),
        ],
      );
      await this.pruneOldLoops(client, matchId, loop);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(JSON.stringify({ level: 'error', msg: 'startNextLoop failed', error: String(error) }));
    } finally {
      client.release();
    }
  }

  /**
   * Bounded storage for an endlessly looping match: keep only the last
   * KEEP_LOOPS loops of balls/predictions/summaries/innings and drop the
   * matching outbox replay rows + job rows by seq, so every table stays
   * O(window) instead of growing ~35k rows/day forever.
   */
  private async pruneOldLoops(
    client: pg.PoolClient,
    matchId: string,
    newLoop: number,
  ): Promise<void> {
    const oldestKeptLoop = newLoop - KEEP_LOOPS + 1;
    if (oldestKeptLoop <= 1) return;
    await client.query('DELETE FROM balls WHERE match_id = $1 AND loop < $2', [
      matchId,
      oldestKeptLoop,
    ]);
    await client.query('DELETE FROM predictions WHERE match_id = $1 AND loop < $2', [
      matchId,
      oldestKeptLoop,
    ]);
    await client.query('DELETE FROM innings_summaries WHERE match_id = $1 AND loop < $2', [
      matchId,
      oldestKeptLoop,
    ]);
    await client.query('DELETE FROM innings WHERE match_id = $1 AND loop < $2', [
      matchId,
      oldestKeptLoop,
    ]);
    const cutoff = (
      await client.query<{ min_seq: string | null }>(
        'SELECT MIN(seq)::text AS min_seq FROM balls WHERE match_id = $1',
        [matchId],
      )
    ).rows[0]?.min_seq;
    if (cutoff) {
      await client.query(
        `DELETE FROM outbox
          WHERE channel = $1 AND published_at IS NOT NULL
            AND (event->>'seq') ~ '^[0-9]+$'
            AND (event->>'seq')::bigint < $2`,
        [`match:${matchId}`, cutoff],
      );
      await client.query(
        `DELETE FROM jobs
          WHERE kind = 'commentary' AND payload->>'matchId' = $1
            AND (payload->>'seq') ~ '^[0-9]+$'
            AND (payload->>'seq')::bigint < $2`,
        [matchId, cutoff],
      );
    }
    await client.query(
      `DELETE FROM jobs
        WHERE kind = 'innings_summary' AND payload->>'matchId' = $1
          AND (payload->>'loop') ~ '^[0-9]+$'
          AND (payload->>'loop')::int < $2`,
      [matchId, oldestKeptLoop],
    );
    // Non-ball outbox events (new_loop) are never replayed by seq; keep a day.
    await client.query(
      `DELETE FROM outbox
        WHERE channel = $1 AND published_at IS NOT NULL
          AND (event->>'seq') IS NULL
          AND created_at < now() - interval '1 day'`,
      [`match:${matchId}`],
    );
  }

  async start(signal: AbortSignal): Promise<void> {
    if (this.running) return;
    this.running = true;
    // Fixed cadence: the interval is measured start-to-start, so a slow DB
    // round-trip does not push the next ball past the 3-second PRD bound.
    while (!signal.aborted) {
      const startedAt = Date.now();
      let failed = false;
      try {
        await this.tick();
      } catch (error) {
        failed = true;
        console.error(JSON.stringify({ level: 'error', msg: 'simulator tick failed', error: String(error) }));
      }
      // A failed tick retries almost immediately so a transient DB error does
      // not leave a >3s hole with no ball.
      const waitMs = failed
        ? 300
        : Math.max(0, this.intervalMs - (Date.now() - startedAt));
      if (waitMs > 0) await sleep(waitMs, signal);
    }
    this.running = false;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
