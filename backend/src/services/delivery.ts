import type { DbPool, Queryable } from '../db.js';
import { withTransaction } from '../db.js';
import {
  applyDelivery,
  deliveriesInOverToPersist,
  isInningsComplete,
  isLegalDelivery,
  runsTotal,
  type ExtraType,
} from '../domain/cricket.js';

export interface MatchRow {
  id: string;
  title: string;
  team_a: string;
  team_b: string;
  venue: string;
  format: string;
  overs_per_innings: number;
  max_wickets: number;
  status: string;
  sim_enabled: boolean;
  current_loop: number;
  next_seq: number;
  sim_state: SimulatorState;
  created_at: Date;
  updated_at: Date;
}

export interface InningsRow {
  id: string;
  match_id: string;
  loop: number;
  number: number;
  batting_team: string;
  bowling_team: string;
  runs: number;
  wickets: number;
  legal_balls: number;
  current_over: number;
  deliveries_in_over: number;
  target: number | null;
  is_complete: boolean;
  ended_reason: string | null;
}

export interface BallRow {
  id: number;
  match_id: string;
  seq: number;
  loop: number;
  innings: number;
  over: number;
  delivery_in_over: number;
  legal: boolean;
  legal_ball_in_over: number | null;
  striker: string;
  non_striker: string;
  bowler: string;
  runs_batter: number;
  runs_extras: number;
  extra_type: ExtraType | null;
  runs_total: number;
  is_wicket: boolean;
  wicket_type: string | null;
  dismissed_batter: string | null;
  score_runs: number;
  score_wickets: number;
  score_legal_balls: number;
  commentary: string | null;
  commentary_source: string | null;
  created_at: Date;
}

/** Mutable state the demo simulator keeps on the match row. */
export interface SimulatorState {
  phase?: 'innings1' | 'innings2';
  orders?: Record<string, string[]>; // team -> batting order
  striker?: string;
  nonStriker?: string;
  bowler?: string;
  bowlerIndex?: number;
  nextBatterIndex?: number;
}

export interface RecordBallInput {
  matchId: string;
  loop?: number;
  /** Used when the match has no simulator state (admin-entered balls). */
  striker?: string;
  nonStriker?: string;
  bowler?: string;
  runsBatter: number;
  runsExtras: number;
  extraType?: ExtraType | null;
  isWicket: boolean;
  wicketType?: string | null;
  dismissedBatter?: string | null;
}

export interface RecordBallResult {
  ball: BallRow;
  inningsEnded: boolean;
  overCompleted: boolean;
  leaderboardSettled: boolean;
  matchFinished: boolean;
  /** Outbox events written in this transaction, for immediate live publish. */
  outboxEvents: Record<string, unknown>[];
}

/**
 * Record one delivery in a single transaction.
 *
 * Holds `SELECT ... FOR UPDATE` on the match row for the whole transaction so
 * sequence allocation, score updates, prediction locking/settlement and the
 * outbox event all commit together. Concurrent writers are serialised per
 * match — which is exactly the demo match — so `seq` can never collide or
 * skip.
 */
export async function recordDelivery(
  pool: DbPool,
  input: RecordBallInput,
): Promise<RecordBallResult> {
  return withTransaction(pool, async (client) => {
    // One round-trip: lock the match row, fetch the active innings and the runs
    // already scored in the current over. Keeping the transaction short matters
    // because the app and database live in different cloud regions.
    const matched = await client.query<
      MatchRow & { active_innings: (InningsRow & { runs_in_over: number }) | null }
    >(
      `SELECT m.*, (
         SELECT to_jsonb(i) || jsonb_build_object('runs_in_over', COALESCE((
           SELECT SUM(b.runs_total) FROM balls b
            WHERE b.match_id = i.match_id AND b.loop = i.loop AND b.innings = i.number
              AND b.over = floor(i.legal_balls / 6.0)::int
         ), 0)::int)
         FROM innings i
         WHERE i.match_id = m.id AND i.loop = COALESCE($2::int, m.current_loop)
           AND i.is_complete = false
         ORDER BY i.number ASC LIMIT 1
       ) AS active_innings
       FROM matches m
       WHERE m.id = $1
       FOR UPDATE OF m`,
      [input.matchId, input.loop ?? null],
    );
    const match = matched.rows[0];
    if (!match) throw Object.assign(new Error(`Match ${input.matchId} not found`), { statusCode: 404 });
    const loop = input.loop ?? match.current_loop;
    if (input.loop !== undefined && input.loop !== match.current_loop) {
      throw new Error(`Loop ${input.loop} is not active for match ${input.matchId}`);
    }
    const activeInnings = match.active_innings;
    if (!activeInnings) {
      throw new Error(`No active innings for match ${input.matchId} loop ${loop}`);
    }

    const legalBefore = activeInnings.legal_balls;
    const over = Math.floor(legalBefore / 6);
    const legal = isLegalDelivery(input.extraType);
    const legalBallInOver = legal ? (legalBefore % 6) + 1 : null;
    const deliveryInOver = activeInnings.deliveries_in_over + 1;
    const total = runsTotal(input);

    // Batting/bowling roles: derived from the match's simulator state under
    // the same lock, so rotation (strike change, wicket, over change) is
    // atomic with the ball write. Falls back to caller-provided names.
    const sim = match.sim_state ?? {};
    const hasSim = Boolean(sim.phase && sim.orders);
    const order = hasSim ? sim.orders?.[activeInnings.batting_team] ?? [] : [];
    const bowlingOrder = hasSim ? sim.orders?.[activeInnings.bowling_team] ?? [] : [];
    const striker = input.striker ?? sim.striker ?? order[0] ?? 'Batter';
    const nonStriker = input.nonStriker ?? sim.nonStriker ?? order[1] ?? 'Batter 2';
    const bowler = input.bowler ?? sim.bowler ?? bowlingOrder[0] ?? 'Bowler';

    const nextState = applyDelivery(
      {
        runs: activeInnings.runs,
        wickets: activeInnings.wickets,
        legalBalls: legalBefore,
        deliveriesInOver: activeInnings.deliveries_in_over,
        runsInOver: 0,
      },
      input,
    );
    const runsInOverBefore = activeInnings.runs_in_over;
    const runsInOverAfter = runsInOverBefore + total;

    // Prediction lock: the first delivery of an over closes its window. This
    // is computed under the same match lock that serialises prediction
    // inserts, so a prediction can never land after the over has started.
    const isFirstBallOfOver = deliveryInOver === 1;

    const targetReached =
      activeInnings.target !== null && nextState.runs >= activeInnings.target;
    const inningsComplete =
      targetReached ||
      isInningsComplete(
        { runs: nextState.runs, wickets: nextState.wickets, legalBalls: nextState.legalBalls },
        match.max_wickets,
        match.overs_per_innings,
      );
    const overCompleted =
      legal && nextState.legalBalls % 6 === 0 && nextState.legalBalls > legalBefore;
    const matchFinished = inningsComplete && activeInnings.number === 2;

    // Rotate simulator roles under the same lock as the ball write.
    let nextSimJson: string | null = null;
    if (hasSim) {
      const nextSim: SimulatorState = { ...sim };
      if (input.isWicket) {
        const incoming = order[sim.nextBatterIndex ?? 2];
        if (incoming) {
          nextSim.striker = incoming;
          nextSim.nextBatterIndex = (sim.nextBatterIndex ?? 2) + 1;
        }
      } else if (total % 2 === 1) {
        nextSim.striker = nonStriker;
        nextSim.nonStriker = striker;
      }
      if (overCompleted) {
        const endSwap = nextSim.striker;
        nextSim.striker = nextSim.nonStriker ?? endSwap;
        nextSim.nonStriker = endSwap;
        const nextBowlerIndex = ((sim.bowlerIndex ?? 0) + 1) % Math.max(bowlingOrder.length, 1);
        nextSim.bowlerIndex = nextBowlerIndex;
        nextSim.bowler = bowlingOrder[nextBowlerIndex] ?? bowler;
      }
      if (inningsComplete && activeInnings.number === 1) {
        const nextOrders = sim.orders ?? {};
        const nextBatting = activeInnings.bowling_team;
        const nextBowling = activeInnings.batting_team;
        const nextOrder = nextOrders[nextBatting] ?? [];
        const nextBowlers = nextOrders[nextBowling] ?? [];
        nextSim.phase = 'innings2';
        nextSim.striker = nextOrder[0] ?? 'Batter';
        nextSim.nonStriker = nextOrder[1] ?? 'Batter 2';
        nextSim.nextBatterIndex = 2;
        nextSim.bowlerIndex = 0;
        nextSim.bowler = nextBowlers[0] ?? 'Bowler';
      }
      nextSimJson = JSON.stringify(nextSim);
    }

    const seq = match.next_seq + 1;
    const ballResult = await client.query<BallRow>(
      `INSERT INTO balls (
         match_id, seq, loop, innings, over, delivery_in_over, legal, legal_ball_in_over,
         striker, non_striker, bowler, runs_batter, runs_extras, extra_type, runs_total,
         is_wicket, wicket_type, dismissed_batter,
         score_runs, score_wickets, score_legal_balls
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       RETURNING *`,
      [
        match.id,
        seq,
        loop,
        activeInnings.number,
        over,
        deliveryInOver,
        legal,
        legalBallInOver,
        striker,
        nonStriker,
        bowler,
        input.runsBatter,
        input.runsExtras,
        input.extraType ?? null,
        total,
        input.isWicket,
        input.wicketType ?? null,
        input.dismissedBatter ?? null,
        nextState.runs,
        nextState.wickets,
        nextState.legalBalls,
      ],
    );
    const ball = ballResult.rows[0];
    if (!ball) throw new Error('Failed to insert ball');

    // Match + innings updates share one round-trip (two data-modifying CTEs).
    await client.query(
      `WITH m AS (
         UPDATE matches
            SET next_seq = $2,
                sim_state = CASE WHEN $3::jsonb IS NULL THEN sim_state ELSE $3::jsonb END,
                updated_at = now()
          WHERE id = $1
       ), i AS (
         UPDATE innings
            SET runs = $4, wickets = $5, legal_balls = $6,
                current_over = $7, deliveries_in_over = $8
          WHERE id = $9
       )
       SELECT 1`,
      [
        match.id,
        seq,
        nextSimJson,
        nextState.runs,
        nextState.wickets,
        nextState.legalBalls,
        Math.floor(nextState.legalBalls / 6),
        deliveriesInOverToPersist(overCompleted, deliveryInOver),
        activeInnings.id,
      ],
    );

    // Settle predictions for the over that just finished (or the partial over
    // at innings end). UPDATE ... WHERE points IS NULL keeps this idempotent.
    let leaderboardSettled = false;
    if (overCompleted || inningsComplete) {
      const settled = await client.query(
        `UPDATE predictions
            SET points = CASE WHEN bucket = $4 THEN 10
                              WHEN (bucket = '0-5' AND $4 = '6-10') OR (bucket = '6-10' AND $4 = '11+') OR (bucket = '6-10' AND $4 = '0-5') OR (bucket = '11+' AND $4 = '6-10') THEN 3
                              ELSE 0 END,
                is_exact = bucket = $4,
                scored_at = now()
          WHERE match_id = $1 AND loop = $2 AND innings = $3 AND over = $5
            AND points IS NULL`,
        [match.id, loop, activeInnings.number, bucketFor(runsInOverAfter), over],
      );
      leaderboardSettled = (settled.rowCount ?? 0) > 0;
    }

    if (inningsComplete) {
      const reason =
        nextState.wickets >= match.max_wickets
          ? 'all_out'
          : nextState.runs >= (activeInnings.target ?? Number.MAX_SAFE_INTEGER)
            ? 'target_chased'
            : 'overs_complete';
      await client.query(
        `UPDATE innings SET is_complete = true, ended_reason = $2, ended_at = now() WHERE id = $1`,
        [activeInnings.id, reason],
      );
      if (activeInnings.number === 1) {
        await client.query(
          `INSERT INTO innings (match_id, loop, number, batting_team, bowling_team, target)
           VALUES ($1, $2, 2, $3, $4, $5)`,
          [
            match.id,
            loop,
            activeInnings.bowling_team,
            activeInnings.batting_team,
            nextState.runs + 1,
          ],
        );
      } else {
        await client.query(
          `UPDATE matches SET status = 'finished', updated_at = now() WHERE id = $1`,
          [match.id],
        );
      }
      await client.query(
        `INSERT INTO jobs (kind, dedupe_key, payload)
         VALUES ('innings_summary', $1, $2)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [
          `summary:${match.id}:${loop}:${activeInnings.number}`,
          JSON.stringify({ matchId: match.id, loop, innings: activeInnings.number }),
        ],
      );
    }

    // Outbox (relay publishes after commit; WS hub fans out) and the queued AI
    // commentary job share one round-trip.
    const outboxEvents: Record<string, unknown>[] = [
      ballEvent(match, ball, isFirstBallOfOver, inningsComplete, overCompleted),
    ];
    if (leaderboardSettled) {
      outboxEvents.push({ type: 'leaderboard', matchId: match.id, loop });
    }
    await client.query(
      `WITH o AS (
         INSERT INTO outbox (channel, event)
         SELECT $1, e FROM jsonb_array_elements($2::jsonb) AS e
       ), j AS (
         INSERT INTO jobs (kind, dedupe_key, payload)
         VALUES ('commentary', $3, $4)
         ON CONFLICT (dedupe_key) DO NOTHING
       )
       SELECT 1`,
      [
        `match:${match.id}`,
        JSON.stringify(outboxEvents),
        `commentary:${match.id}:${seq}`,
        JSON.stringify({ matchId: match.id, seq }),
      ],
    );

    return {
      ball,
      inningsEnded: inningsComplete,
      overCompleted,
      leaderboardSettled,
      matchFinished,
      outboxEvents,
    };
  });
}

function bucketFor(runs: number): string {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function ballEvent(
  match: Pick<MatchRow, 'id'>,
  ball: BallRow,
  isFirstBallOfOver: boolean,
  inningsEnded: boolean,
  overCompleted: boolean,
): Record<string, unknown> {
  return {
    type: 'ball',
    matchId: match.id,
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
    // First ball of an over: clients close the prediction window for it.
    closedPredictionOver: isFirstBallOfOver
      ? { innings: ball.innings, over: ball.over }
      : null,
    inningsEnded,
    overCompleted,
    createdAt: ball.created_at.toISOString(),
  };
}

export async function lockMatch(client: Queryable, matchId: string): Promise<MatchRow> {
  const result = await client.query<MatchRow>('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [
    matchId,
  ]);
  const match = result.rows[0];
  if (!match) throw Object.assign(new Error(`Match ${matchId} not found`), { statusCode: 404 });
  return match;
}

export async function getActiveInnings(
  client: Queryable,
  matchId: string,
  loop: number,
): Promise<InningsRow | null> {
  const result = await client.query<InningsRow>(
    `SELECT * FROM innings WHERE match_id = $1 AND loop = $2 AND is_complete = false
      ORDER BY number ASC LIMIT 1`,
    [matchId, loop],
  );
  return result.rows[0] ?? null;
}

export async function isOverStarted(
  client: Queryable,
  matchId: string,
  loop: number,
  innings: number,
  over: number,
): Promise<boolean> {
  const result = await client.query<{ exists: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM balls WHERE match_id = $1 AND loop = $2 AND innings = $3 AND over = $4
     ) AS exists`,
    [matchId, loop, innings, over],
  );
  return Boolean(result.rows[0]?.exists);
}
