import type pg from 'pg';
import type Redis from 'ioredis';
import { channelFor } from '../redis.js';

const RELAY_LOCK_ID = 771203451;

/**
 * Outbox relay: publishes committed events to Redis in `outbox.id` order.
 *
 * A session-level Postgres advisory lock makes exactly one process relay at a
 * time across the whole cluster, so ordering is global; if that process dies
 * the lock releases and another takes over. Rows are marked published only
 * after Redis accepts the PUBLISH, so a crash can duplicate an event but can
 * never lose one — clients deduplicate by `seq`.
 */
/**
 * Low-latency fast path for ball events: publish immediately after the
 * transaction commits, bypassing the relay poll. Non-ball events (e.g.
 * leaderboard invalidation) stay relay-only so clients receive them once.
 * The relay republishes the same ball outbox row later; the hub drops
 * duplicate ball seqs, so ordering and content are unchanged.
 */
export async function publishBallFastPath(
  redis: Redis,
  prefix: string,
  matchId: string,
  events: unknown[],
): Promise<void> {
  const channel = channelFor(prefix, `match:${matchId}`);
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if ((event as { type?: unknown }).type !== 'ball') continue;
    await redis.publish(channel, JSON.stringify(event));
  }
}

export async function runOutboxRelay(
  pool: pg.Pool,
  redis: Redis,
  prefix: string,
  intervalMs: number,
  signal: AbortSignal,
): Promise<void> {
  const client = await pool.connect();
  let locked = false;
  try {
    while (!signal.aborted) {
      if (!locked) {
        const lock = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_lock($1) AS locked',
          [RELAY_LOCK_ID],
        );
        locked = Boolean(lock.rows[0]?.locked);
        if (!locked) {
          await sleep(intervalMs, signal);
          continue;
        }
      }

      const rows = await client.query<{ id: number; channel: string; event: unknown }>(
        `SELECT id, channel, event FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 500`,
      );
      if (rows.rows.length === 0) {
        await sleep(intervalMs, signal);
        continue;
      }

      const ids: number[] = [];
      for (const row of rows.rows) {
        if (signal.aborted) return;
        await redis.publish(channelFor(prefix, row.channel), JSON.stringify(row.event));
        ids.push(row.id);
      }
      // One round-trip for the whole batch; rows republished after a crash are
      // deduplicated by clients using seq.
      await client.query(
        'UPDATE outbox SET published_at = now() WHERE published_at IS NULL AND id = ANY($1::bigint[])',
        [ids],
      );
    }
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [RELAY_LOCK_ID]).catch(() => {});
    client.release();
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
