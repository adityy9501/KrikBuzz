import type pg from 'pg';
import type Redis from 'ioredis';
import type { LlmClient } from '../ai/llm.js';
import { generateCommentary, type BallFacts } from '../ai/commentary.js';
import { generateInningsSummary } from '../ai/summary.js';
import { channelFor } from '../redis.js';

interface JobRow {
  id: number;
  kind: 'commentary' | 'innings_summary';
  payload: { matchId: string; seq?: number; loop?: number; innings?: number };
}

/**
 * Claims queued jobs with `FOR UPDATE SKIP LOCKED` so multiple workers can run
 * without duplicating work. Commentary jobs enrich a ball AFTER it has already
 * been broadcast — the live feed never waits for the LLM.
 */
export class JobWorker {
  constructor(
    private readonly pool: pg.Pool,
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly llm: LlmClient,
    private readonly pollMs: number,
  ) {}

  async runOnce(): Promise<number> {
    const client = await this.pool.connect();
    let processed = 0;
    try {
      await client.query('BEGIN');
      const jobs = (
        await client.query<JobRow>(
          `SELECT id, kind, payload FROM jobs
            WHERE status = 'queued' AND available_at <= now()
            ORDER BY id
            FOR UPDATE SKIP LOCKED
            LIMIT 10`,
        )
      ).rows;
      if (jobs.length === 0) {
        await client.query('ROLLBACK');
        return 0;
      }
      await client.query(
        `UPDATE jobs SET status = 'processing', locked_at = now(), attempts = attempts + 1
          WHERE id = ANY($1::bigint[])`,
        [jobs.map((job) => job.id)],
      );
      await client.query('COMMIT');

      for (const job of jobs) {
        try {
          await this.process(client, job);
          await client.query(
            `UPDATE jobs SET status = 'done', finished_at = now() WHERE id = $1`,
            [job.id],
          );
          processed += 1;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await client.query(
            `UPDATE jobs
                SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
                    available_at = now() + (interval '1 second' * LEAST(30, power(2, attempts))),
                    last_error = $2,
                    locked_at = NULL
              WHERE id = $1`,
            [job.id, message.slice(0, 500)],
          );
        }
      }
      return processed;
    } finally {
      client.release();
    }
  }

  private async process(client: pg.PoolClient, job: JobRow): Promise<void> {
    if (job.kind === 'commentary' && job.payload.seq !== undefined) {
      await this.processCommentary(client, job.payload.matchId, job.payload.seq);
      return;
    }
    if (job.kind === 'innings_summary' && job.payload.loop !== undefined && job.payload.innings !== undefined) {
      await this.processSummary(
        client,
        job.payload.matchId,
        job.payload.loop,
        job.payload.innings,
      );
    }
  }

  private async processCommentary(client: pg.PoolClient, matchId: string, seq: number): Promise<void> {
    const ball = (
      await client.query<{
        striker: string;
        bowler: string;
        runs_batter: number;
        runs_extras: number;
        extra_type: string | null;
        runs_total: number;
        is_wicket: boolean;
        wicket_type: string | null;
        score_runs: number;
        score_wickets: number;
        score_legal_balls: number;
        over: number;
        delivery_in_over: number;
      }>(
        `SELECT striker, bowler, runs_batter, runs_extras, extra_type, runs_total,
                is_wicket, wicket_type, score_runs, score_wickets, score_legal_balls,
                over, delivery_in_over
           FROM balls WHERE match_id = $1 AND seq = $2`,
        [matchId, seq],
      )
    ).rows[0];
    if (!ball) return;

    const facts: BallFacts = {
      striker: ball.striker,
      bowler: ball.bowler,
      runsBatter: ball.runs_batter,
      runsExtras: ball.runs_extras,
      extraType: ball.extra_type,
      runsTotal: ball.runs_total,
      isWicket: ball.is_wicket,
      wicketType: ball.wicket_type,
      score: {
        runs: ball.score_runs,
        wickets: ball.score_wickets,
        legalBalls: ball.score_legal_balls,
      },
      over: ball.over,
      deliveryInOver: ball.delivery_in_over,
    };
    const { text, source } = await generateCommentary(this.llm, facts);
    await client.query(
      `UPDATE balls SET commentary = $3, commentary_source = $4
        WHERE match_id = $1 AND seq = $2`,
      [matchId, seq, text, source],
    );
    await this.redis.publish(
      channelFor(this.prefix, `match:${matchId}`),
      JSON.stringify({ type: 'commentary', matchId, seq, text, source }),
    );
  }

  private async processSummary(
    client: pg.PoolClient,
    matchId: string,
    loop: number,
    innings: number,
  ): Promise<void> {
    const summary = await generateInningsSummary(
      this.pool,
      this.llm,
      matchId,
      loop,
      innings,
    );
    if (!summary) return;
    await client.query(
      `INSERT INTO innings_summaries (match_id, loop, innings, summary, highlights, source, model)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (match_id, loop, innings) DO NOTHING`,
      [
        matchId,
        loop,
        innings,
        summary.summary,
        JSON.stringify(summary.highlights),
        summary.source,
        this.llm.enabled ? this.llm.model : null,
      ],
    );
    await this.redis.publish(
      channelFor(this.prefix, `match:${matchId}`),
      JSON.stringify({ ...summary, type: 'innings_summary' }),
    );
  }

  async start(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const processed = await this.runOnce();
        if (processed === 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.pollMs);
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
        }
      } catch (error) {
        console.error(JSON.stringify({ level: 'error', msg: 'job worker failed', error: String(error) }));
        await new Promise<void>((resolve) => setTimeout(resolve, this.pollMs));
      }
    }
  }
}
