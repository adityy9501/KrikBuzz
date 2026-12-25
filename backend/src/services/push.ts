import { sendNotification } from 'web-push';
import type pg from 'pg';
import type { AppConfig } from '../config.js';

export interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export function isPushSubscription(value: unknown): value is PushSubscription {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const keys = record.keys as Record<string, unknown> | undefined;
  return (
    typeof record.endpoint === 'string' &&
    record.endpoint.startsWith('https://') &&
    typeof keys === 'object' &&
    keys !== null &&
    typeof keys.p256dh === 'string' &&
    typeof keys.auth === 'string'
  );
}

/**
 * Bonus: wicket push notifications.
 *
 * Claims wicket balls atomically (`UPDATE ... WHERE push_notified_at IS NULL
 * FOR UPDATE SKIP LOCKED`) so multiple instances push each wicket exactly
 * once, fans out a best-effort Web Push to every subscription, and prunes
 * subscriptions the push service reports as gone (404/410).
 */
export class PushService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly config: AppConfig,
  ) {}

  get enabled(): boolean {
    return this.config.vapid.enabled;
  }

  get publicKey(): string {
    return this.config.vapid.publicKey;
  }

  async subscribe(
    userId: string,
    subscription: PushSubscription,
    userAgent?: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE
         SET user_id = EXCLUDED.user_id,
             p256dh = EXCLUDED.p256dh,
             auth = EXCLUDED.auth,
             last_used_at = now()`,
      [userId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, userAgent ?? null],
    );
  }

  async unsubscribe(userId: string, endpoint: string): Promise<void> {
    await this.pool.query(
      'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
      [userId, endpoint],
    );
  }

  /**
   * Send an immediate test notification to every subscription a user has.
   * Also prunes subscriptions the push service reports as gone (404/410).
   */
  async sendTest(userId: string): Promise<{ subscriptions: number; delivered: number }> {
    if (!this.enabled) return { subscriptions: 0, delivered: 0 };
    const subs = (
      await this.pool.query<{ id: number; endpoint: string; p256dh: string; auth: string }>(
        'SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1',
        [userId],
      )
    ).rows;
    let delivered = 0;
    const payload = JSON.stringify({
      title: 'Krikbuzz Live — alerts are on',
      body: 'You will get a notification like this every time a wicket falls.',
      url: '/',
    });
    for (const sub of subs) {
      try {
        await sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          {
            vapidDetails: {
              subject: this.config.vapid.subject,
              publicKey: this.config.vapid.publicKey,
              privateKey: this.config.vapid.privateKey,
            },
            TTL: 120,
          },
        );
        delivered += 1;
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await this.pool
            .query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id])
            .catch(() => {});
        }
      }
    }
    return { subscriptions: subs.length, delivered };
  }

  /**
   * Claim and deliver pending wicket pushes. Returns the number delivered.
   * Called on an interval by the background workers (embedded or separate).
   */
  async flushWickets(): Promise<number> {
    if (!this.enabled) return 0;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const balls = (
        await client.query<{
          id: number;
          match_id: string;
          striker: string | null;
          dismissed_batter: string | null;
          wicket_type: string | null;
          score_runs: number;
          score_wickets: number;
          over: number;
        }>(
          `UPDATE balls SET push_notified_at = now()
            WHERE id IN (
              SELECT id FROM balls
               WHERE is_wicket AND push_notified_at IS NULL
               ORDER BY id
               FOR UPDATE SKIP LOCKED
               LIMIT 20
            )
            RETURNING id, match_id, striker, dismissed_batter, wicket_type,
                      score_runs, score_wickets, over`,
        )
      ).rows;
      if (balls.length === 0) {
        await client.query('COMMIT');
        return 0;
      }

      const subs = (
        await client.query<{ id: number; endpoint: string; p256dh: string; auth: string }>(
          'SELECT id, endpoint, p256dh, auth FROM push_subscriptions',
        )
      ).rows;
      await client.query('COMMIT');

      if (subs.length === 0) return 0;

      let delivered = 0;
      for (const ball of balls) {
        const dismissed = ball.dismissed_batter ?? ball.striker;
        const payload = JSON.stringify({
          title: `WICKET! ${dismissed} is gone`,
          body: `${ball.wicket_type ?? 'Out'} — ${ball.score_runs}/${ball.score_wickets} after over ${ball.over + 1}`,
          url: `/`,
          matchId: ball.match_id,
          seq: ball.id,
        });
        for (const sub of subs) {
          try {
            await sendNotification(
              { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
              payload,
              {
                vapidDetails: {
                  subject: this.config.vapid.subject,
                  publicKey: this.config.vapid.publicKey,
                  privateKey: this.config.vapid.privateKey,
                },
                TTL: 120,
              },
            );
            delivered += 1;
          } catch (error) {
            const statusCode = (error as { statusCode?: number }).statusCode;
            if (statusCode === 404 || statusCode === 410) {
              // Subscription is dead — remove it.
              await this.pool
                .query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id])
                .catch(() => {});
            }
            // Other failures (network, 429) are best-effort; the ball is
            // already marked notified so we never spam retries.
          }
        }
      }
      return delivered;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Background loop; safe to run in any number of instances. */
  async start(signal: AbortSignal, intervalMs = 2_000): Promise<void> {
    if (!this.enabled) return;
    while (!signal.aborted) {
      try {
        await this.flushWickets();
      } catch (error) {
        console.error(
          JSON.stringify({ level: 'error', msg: 'push flush failed', error: String(error) }),
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
  }
}
