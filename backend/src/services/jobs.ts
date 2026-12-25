import type pg from 'pg';
import type Redis from 'ioredis';
import { LlmError, type LlmClient } from '../ai/llm.js';
import {
  generateCommentaryBatch,
  templateCommentary,
  type BallFacts,
  type BatchBall,
} from '../ai/commentary.js';
import { generateInningsSummary } from '../ai/summary.js';
import { channelFor } from '../redis.js';

// Minimum gap between LLM calls: Groq's on-demand tier allows 10 requests
// per minute, so the worker spaces batched calls ~6.5s apart.
const LLM_MIN_GAP_MS = 8_000;
let lastLlmCallAt = 0;
/** Set when the provider reports a long-horizon limit (daily quota). */
let llmPausedUntil = 0;

async function waitForLlmSlot(): Promise<void> {
  const wait = lastLlmCallAt + LLM_MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastLlmCallAt = Date.now();
}

function templateFor(ball: {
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
}): string {
  const facts: BallFacts = {
    striker: ball.striker,
    bowler: ball.bowler,
    runsBatter: ball.runs_batter,
    runsExtras: ball.runs_extras,
    extraType: ball.extra_type,
    runsTotal: ball.runs_total,
    isWicket: ball.is_wicket,
    wicketType: ball.wicket_type,
    score: { runs: ball.score_runs, wickets: ball.score_wickets, legalBalls: ball.score_legal_balls },
    over: ball.over,
    deliveryInOver: ball.delivery_in_over,
  };
  return templateCommentary(facts);
}

interface JobRow {
  id: number;
  kind: 'commentary' | 'innings_summary';
  payload: { matchId: string; seq?: number; loop?: number; innings?: number };
  attempts: number;
  max_attempts: number;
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
      // A worker that dies mid-processing leaves rows stuck in 'processing'
      // forever (the claim below only reads 'queued'). Anything locked for
      // >5 min is dead — its ball is re-covered by the next batch anyway,
      // so put the row back in line instead of leaking it.
      await client.query(
        `UPDATE jobs SET status = 'queued', locked_at = NULL, available_at = now()
          WHERE status = 'processing' AND locked_at < now() - interval '5 minutes'`,
      );
      const jobs = (
        await client.query<JobRow>(
          `SELECT id, kind, payload, attempts, max_attempts FROM jobs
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
          const retryAfterMs =
            error instanceof LlmError && error.retryAfterMs !== null ? error.retryAfterMs : null;
          // Long waits (rate-limit windows) are honoured exactly; everything
          // else keeps the short exponential backoff.
          const delaySeconds =
            retryAfterMs !== null && retryAfterMs > 30_000
              ? Math.min(retryAfterMs / 1000, 6 * 3600)
              : Math.min(30, Math.pow(2, job.attempts));
          await client.query(
            `UPDATE jobs
                SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
                    available_at = now() + (interval '1 second' * $3),
                    last_error = $2,
                    locked_at = NULL
              WHERE id = $1`,
            [job.id, message.slice(0, 500), delaySeconds],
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
      await this.processCommentary(client, job.payload.matchId, job.payload.seq, job);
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

  private async processCommentary(
    client: pg.PoolClient,
    matchId: string,
    seq: number,
    job: JobRow,
  ): Promise<void> {
    // Batch: one LLM call covers every ball still missing commentary (the
    // free LLM tier allows ~10 requests/min while balls arrive ~24/min).
    const pending = (
      await client.query<{
        seq: number;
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
        `SELECT seq, striker, bowler, runs_batter, runs_extras, extra_type, runs_total,
                is_wicket, wicket_type, score_runs, score_wickets, score_legal_balls,
                over, delivery_in_over
           FROM balls
          WHERE match_id = $1 AND commentary IS NULL
          ORDER BY seq ASC
          LIMIT 8`,
        [matchId],
      )
    ).rows;

    if (pending.length === 0) return;

    const balls: BatchBall[] = pending.map((ball) => ({
      seq: ball.seq,
      facts: {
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
      },
    }));

    const writeTemplates = async () => {
      for (const ball of balls) {
        const text = templateCommentary(ball.facts);
        const updated = await client.query(
          `UPDATE balls SET commentary = $3, commentary_source = 'template'
            WHERE match_id = $1 AND seq = $2 AND commentary IS NULL`,
          [matchId, ball.seq, text],
        );
        if (updated.rowCount && updated.rowCount > 0) {
          await this.redis.publish(
            channelFor(this.prefix, `match:${matchId}`),
            JSON.stringify({ type: 'commentary', matchId, seq: ball.seq, text, source: 'template' }),
          );
        }
      }
      // One batch covers up to 8 balls, so the other balls' own jobs (one
      // was enqueued per ball) are now redundant — close them here or the
      // queue would grow at 1 job/ball while batches drain 8 balls/call.
      await this.markCoveredDone(client, matchId, balls.map((ball) => ball.seq));
    };

    // Provider asked us to pause (daily quota / long rate-limit window):
    // don't burn calls — give these balls their template lines now. New
    // balls try again after the pause expires, so AI resumes automatically.
    if (!this.llm.enabled || Date.now() < llmPausedUntil) {
      await writeTemplates();
      return;
    }

    // Keep LLM call rate under the provider's requests-per-minute budget.
    await waitForLlmSlot();

    let lines: Map<number, { text: string; source: 'llm' | 'template' }>;
    try {
      lines = await generateCommentaryBatch(this.llm, balls);
    } catch (error) {
      const attempt = job.attempts + 1; // SELECT ran before the claim increment
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'commentary batch failed',
          matchId,
          attempt,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      if (error instanceof LlmError && error.status === 429) {
        const pauseMs = Math.min(error.retryAfterMs ?? 60_000, 6 * 3600_000);
        if (pauseMs <= 30_000 && attempt < job.max_attempts) {
          throw error; // short window: retry shortly, keep the AI chance
        }
        // Long-horizon limit (e.g. daily quota): pause the whole LLM path
        // and cover these balls deterministically instead of thrashing.
        llmPausedUntil = Date.now() + pauseMs;
        console.error(
          JSON.stringify({
            level: 'warn',
            msg: 'llm paused, commentary falls back to templates',
            until: new Date(llmPausedUntil).toISOString(),
          }),
        );
        await writeTemplates();
        return;
      }
      if (attempt >= job.max_attempts) {
        // Final attempt: guarantee every pending ball still gets a line.
        await writeTemplates();
        return;
      }
      throw error; // retry with backoff (e.g. transient timeout)
    }

    const covered: number[] = [];
    for (const ball of balls) {
      const line = lines.get(ball.seq);
      if (!line) continue;
      const updated = await client.query(
        `UPDATE balls SET commentary = $3, commentary_source = $4
          WHERE match_id = $1 AND seq = $2 AND commentary IS NULL`,
        [matchId, ball.seq, line.text, line.source],
      );
      covered.push(ball.seq);
      // Another worker batch may have covered this ball first: never publish
      // a line that did not win the write (avoids conflicting text on screen).
      if (updated.rowCount === 0) continue;
      await this.redis.publish(
        channelFor(this.prefix, `match:${matchId}`),
        JSON.stringify({ type: 'commentary', matchId, seq: ball.seq, text: line.text, source: line.source }),
      );
    }
    await this.markCoveredDone(client, matchId, covered);
    // NOTE: the triggering ball is not special-cased here. If it was outside
    // this batch's window, a later batch picks it up (pending is ordered by
    // seq ASC and these balls are the oldest still missing commentary).
  }

  /**
   * Close queued jobs whose ball just received commentary from this batch.
   * Jobs are enqueued 1:1 with balls for atomicity, but processed in batches
   * of up to 8 — without this the queue would grow at the ball arrival rate
   * while only ~1/8th of the jobs ever did the work.
   */
  private async markCoveredDone(client: pg.PoolClient, matchId: string, seqs: number[]): Promise<void> {
    if (seqs.length === 0) return;
    await client.query(
      `UPDATE jobs SET status = 'done', finished_at = now()
        WHERE kind = 'commentary' AND status = 'queued'
          AND payload->>'matchId' = $1
          AND (payload->>'seq')::bigint = ANY($2::bigint[])`,
      [matchId, seqs],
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
