import type { DbPool } from '../db.js';
import type { LlmClient } from './llm.js';
import { numbersIn } from './commentary.js';

export type Intent =
  | { kind: 'top_scorer' }
  | { kind: 'top_bowler' }
  | { kind: 'batter_runs'; player: string }
  | { kind: 'bowler_wickets'; player: string }
  | { kind: 'current_score' }
  | { kind: 'run_rate' }
  | { kind: 'target' }
  | { kind: 'over_runs'; innings: number; over: number }
  | { kind: 'recent_balls'; count: number }
  | { kind: 'match_status' };

export const INTENT_KINDS = [
  'top_scorer',
  'top_bowler',
  'batter_runs',
  'bowler_wickets',
  'current_score',
  'run_rate',
  'target',
  'over_runs',
  'recent_balls',
  'match_status',
] as const;

const MAX_PLAYER_LENGTH = 80;
const MAX_OVER = 1000;

function cleanPlayer(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PLAYER_LENGTH) return null;
  return trimmed;
}

/**
 * Runtime validation for intents (especially LLM JSON): reject missing or
 * malformed required fields instead of letting them reach SQL with undefined.
 */
export function validateIntent(value: unknown): Intent | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  switch (raw.kind) {
    case 'top_scorer':
    case 'top_bowler':
    case 'current_score':
    case 'run_rate':
    case 'target':
    case 'match_status':
      return { kind: raw.kind };
    case 'batter_runs':
    case 'bowler_wickets': {
      const player = cleanPlayer(raw.player);
      return player ? { kind: raw.kind, player } : null;
    }
    case 'over_runs': {
      const innings = raw.innings === undefined ? 1 : raw.innings;
      if (innings !== 1 && innings !== 2) return null;
      if (typeof raw.over !== 'number' || !Number.isInteger(raw.over)) return null;
      if (raw.over < 0 || raw.over > MAX_OVER) return null;
      return { kind: 'over_runs', innings, over: raw.over };
    }
    case 'recent_balls': {
      const count = raw.count === undefined ? 6 : raw.count;
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) return null;
      return { kind: 'recent_balls', count: Math.min(count, 20) };
    }
    default:
      return null;
  }
}

export interface AskResult {
  answer: string;
  intent: string;
  source: 'llm' | 'template' | 'refusal';
  evidence: unknown;
}

export const REFUSAL =
  'I can only answer from the stored data for this match — scores, batters, bowlers, overs and the leaderboard. I do not have that information.';

function activeLoopSql(): string {
  return `SELECT current_loop, status FROM matches WHERE id = $1`;
}

/** Deterministic intent detection — also the fallback when the LLM is down. */
export function detectIntentFallback(question: string): Intent | null {
  const q = question.toLowerCase();
  const overMatch = q.match(/over\s+(\d+)/);
  if (q.includes('top scorer') || q.includes('highest run') || q.includes('most run')) {
    return { kind: 'top_scorer' };
  }
  if (q.includes('top wicket') || q.includes('most wicket') || q.includes('best bowl')) {
    return { kind: 'top_bowler' };
  }
  if (q.includes('run rate') || q.includes('strike rate') === false && q.includes('rate per over')) {
    return { kind: 'run_rate' };
  }
  if (q.includes('target')) return { kind: 'target' };
  if (q.includes('score') || q.includes('scoreboard') || q.includes('runs')) {
    if (overMatch) {
      const inningsMatch = q.match(/innings\s+(\d)/);
      return {
        kind: 'over_runs',
        innings: inningsMatch ? Number(inningsMatch[1]) : 1,
        over: Number(overMatch[1]),
      };
    }
    const nameMatch = question.match(/([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:has\s+)?(?:scored\s+)?(\d+)\s*runs/i);
    if (nameMatch) return { kind: 'batter_runs', player: nameMatch[1]! };
    if (/\d+\s*runs/.test(q) === false) return { kind: 'current_score' };
    const playerMatch = question.match(/\b([a-z]+)\b\s+(?:has\s+)?(?:scored\s+)?(\d+)\s*runs/i);
    if (playerMatch) return { kind: 'batter_runs', player: playerMatch[1]! };
    return { kind: 'current_score' };
  }
  if (q.includes('wicket') && /\b([a-z]+)\b/.test(q)) {
    const playerMatch = question.match(/\b([a-z]+)\b\s+(?:has\s+)?(?:took|taken|taken?|has)\s+(?:\d+\s*)?wicket/i);
    if (playerMatch) return { kind: 'bowler_wickets', player: playerMatch[1]! };
  }
  if (q.includes('last') || q.includes('recent') || q.includes('latest')) {
    const countMatch = q.match(/(\d+)/);
    return { kind: 'recent_balls', count: countMatch ? Math.min(Number(countMatch[1]), 20) : 6 };
  }
  if (q.includes('status') || q.includes('who is winning') || q.includes('who won')) {
    return { kind: 'match_status' };
  }
  return null;
}

async function detectIntent(llm: LlmClient, question: string): Promise<Intent | null> {
  if (llm.enabled) {
    try {
      const raw = await llm.complete(
        [
          {
            role: 'system',
            content:
              'Map the cricket question to ONE intent from this JSON: ' +
              `{"kind": ${INTENT_KINDS.map((k) => `"${k}"`).join('|')}} ` +
              'plus optional fields: player (string), over (number), innings (number), count (number). ' +
              'If the question cannot be answered from stored match data, answer {"kind":"unsupported"}. Reply JSON only.',
          },
          { role: 'user', content: question },
        ],
        { json: true },
      );
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && (parsed as { kind?: unknown }).kind === 'unsupported') {
        return null;
      }
      const intent = validateIntent(parsed);
      if (intent) return intent;
    } catch {
      // fall through to keyword detection
    }
  }
  return validateIntent(detectIntentFallback(question));
}

interface EvidencePayload {
  [key: string]: unknown;
}

async function executeIntent(
  pool: DbPool,
  matchId: string,
  intent: Intent,
): Promise<EvidencePayload | null> {
  const match = (await pool.query(activeLoopSql(), [matchId])).rows[0];
  if (!match) return null;
  const loop = match.current_loop as number;

  switch (intent.kind) {
    case 'top_scorer': {
      const rows = (
        await pool.query(
          `SELECT striker AS player, SUM(runs_batter)::int AS runs
             FROM balls WHERE match_id = $1 AND loop = $2
            GROUP BY striker ORDER BY runs DESC LIMIT 1`,
          [matchId, loop],
        )
      ).rows;
      return rows[0] ? { player: rows[0].player, runs: rows[0].runs } : null;
    }
    case 'top_bowler': {
      const rows = (
        await pool.query(
          `SELECT bowler AS player,
                  COUNT(*) FILTER (WHERE is_wicket)::int AS wickets,
                  SUM(runs_total)::int AS runs_conceded
             FROM balls WHERE match_id = $1 AND loop = $2
            GROUP BY bowler ORDER BY wickets DESC, runs_conceded ASC LIMIT 1`,
          [matchId, loop],
        )
      ).rows;
      return rows[0] ?? null;
    }
    case 'batter_runs': {
      const rows = (
        await pool.query(
          `SELECT striker AS player, SUM(runs_batter)::int AS runs
             FROM balls WHERE match_id = $1 AND loop = $2 AND lower(striker) LIKE '%' || $3 || '%'
            GROUP BY striker ORDER BY runs DESC LIMIT 1`,
          [matchId, loop, intent.player.toLowerCase()],
        )
      ).rows;
      return rows[0] ?? null;
    }
    case 'bowler_wickets': {
      const rows = (
        await pool.query(
          `SELECT bowler AS player,
                  COUNT(*) FILTER (WHERE is_wicket)::int AS wickets
             FROM balls WHERE match_id = $1 AND loop = $2 AND lower(bowler) LIKE '%' || $3 || '%'
            GROUP BY bowler ORDER BY wickets DESC LIMIT 1`,
          [matchId, loop, intent.player.toLowerCase()],
        )
      ).rows;
      return rows[0] ?? null;
    }
    case 'current_score': {
      const rows = (
        await pool.query(
          `SELECT i.number, i.runs, i.wickets, i.legal_balls, i.batting_team, i.is_complete
             FROM innings i WHERE i.match_id = $1 AND i.loop = $2
            ORDER BY i.number ASC`,
          [matchId, loop],
        )
      ).rows;
      return rows.length ? { innings: rows } : null;
    }
    case 'run_rate': {
      const rows = (
        await pool.query(
          `SELECT i.number, i.runs, i.legal_balls,
                  CASE WHEN i.legal_balls = 0 THEN 0
                       ELSE ROUND(i.runs * 6.0 / i.legal_balls, 2) END AS run_rate
             FROM innings i WHERE i.match_id = $1 AND i.loop = $2
            ORDER BY i.number ASC`,
          [matchId, loop],
        )
      ).rows;
      return rows.length ? { innings: rows } : null;
    }
    case 'target': {
      const rows = (
        await pool.query(
          `SELECT number, target, runs FROM innings WHERE match_id = $1 AND loop = $2 AND number = 2`,
          [matchId, loop],
        )
      ).rows;
      return rows[0] ?? null;
    }
    case 'over_runs': {
      const rows = (
        await pool.query(
          `SELECT innings, over, SUM(runs_total)::int AS runs, COUNT(*)::int AS balls
             FROM balls WHERE match_id = $1 AND loop = $2 AND innings = $3 AND over = $4
            GROUP BY innings, over`,
          [matchId, loop, intent.innings, intent.over],
        )
      ).rows;
      return rows[0] ?? null;
    }
    case 'recent_balls': {
      const rows = (
        await pool.query(
          `SELECT seq, innings, over, runs_total, extra_type, is_wicket, wicket_type, striker, bowler
             FROM balls WHERE match_id = $1 AND loop = $2
            ORDER BY seq DESC LIMIT $3`,
          [matchId, loop, intent.count],
        )
      ).rows;
      return rows.length ? { balls: rows.reverse() } : null;
    }
    case 'match_status': {
      const rows = (
        await pool.query(
          `SELECT status, current_loop, title FROM matches WHERE id = $1`,
          [matchId],
        )
      ).rows;
      const innings = (
        await pool.query(
          `SELECT number, runs, wickets, legal_balls, is_complete, batting_team
             FROM innings WHERE match_id = $1 AND loop = $2 ORDER BY number`,
          [matchId, loop],
        )
      ).rows;
      return rows[0] ? { match: rows[0], innings } : null;
    }
    default:
      return null;
  }
}

/**
 * Numbers an answer may mention: every number in the evidence plus the
 * over/ball digits needed to format `legal_balls` as `O.B` (e.g. 25 -> 4.1).
 * No blanket small-number allowance, so a hallucinated 11 for a batter on 4
 * is rejected.
 */
export function allowedNumbers(evidence: unknown): Set<number> {
  const set = new Set<number>();
  const addNumber = (value: number) => {
    for (const n of numbersIn(String(value))) set.add(n);
  };
  const visit = (value: unknown): void => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      addNumber(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'legal_balls' && typeof child === 'number' && Number.isInteger(child) && child >= 0) {
        addNumber(Math.floor(child / 6));
        addNumber(child % 6);
      }
      visit(child);
    }
  };
  visit(evidence);
  return set;
}

export function answerIsGrounded(answer: string, evidence: unknown): boolean {
  const allowed = allowedNumbers(evidence);
  return numbersIn(answer).every((n) => allowed.has(n));
}

function templateAnswer(intent: Intent, evidence: EvidencePayload): string | null {
  switch (intent.kind) {
    case 'top_scorer':
      return `${evidence.player} is the top scorer with ${evidence.runs} runs.`;
    case 'top_bowler':
      return `${evidence.player} has ${evidence.wickets} wicket(s), conceding ${evidence.runs_conceded} runs.`;
    case 'batter_runs':
      return `${evidence.player} has scored ${evidence.runs} runs.`;
    case 'bowler_wickets':
      return `${evidence.player} has taken ${evidence.wickets} wicket(s).`;
    case 'current_score': {
      const innings = evidence.innings as Array<{ number: number; runs: number; wickets: number; legal_balls: number; batting_team: string }>;
      return innings
        .map(
          (i) =>
            `Innings ${i.number} (${i.batting_team}): ${i.runs}/${i.wickets} after ${Math.floor(i.legal_balls / 6)}.${i.legal_balls % 6} overs.`,
        )
        .join(' ');
    }
    case 'run_rate': {
      const innings = evidence.innings as Array<{ number: number; runs: number; legal_balls: number; run_rate: number }>;
      return innings
        .map((i) => `Innings ${i.number} run rate: ${i.run_rate} (${i.runs} runs from ${Math.floor(i.legal_balls / 6)}.${i.legal_balls % 6} overs).`)
        .join(' ');
    }
    case 'target':
      return `Target for the chasing side: ${evidence.target}. They are ${evidence.runs} runs into it.`;
    case 'over_runs':
      return `Innings ${evidence.innings}, over ${evidence.over}: ${evidence.runs} runs from ${evidence.balls} ball(s).`;
    case 'recent_balls': {
      const balls = evidence.balls as Array<{ seq: number; runs_total: number; is_wicket: boolean; wicket_type: string | null }>;
      return balls
        .map((b) => (b.is_wicket ? `Ball ${b.seq}: WICKET (${b.wicket_type})` : `Ball ${b.seq}: ${b.runs_total} run(s)`))
        .join('; ');
    }
    case 'match_status': {
      const match = evidence.match as { status: string };
      const innings = evidence.innings as Array<{ number: number; runs: number; wickets: number; legal_balls: number; is_complete: boolean; batting_team: string }>;
      const current = innings.find((i) => !i.is_complete) ?? innings[innings.length - 1];
      if (!current) return null;
      return `Match is ${match.status}. Innings ${current.number} (${current.batting_team}): ${current.runs}/${current.wickets} after ${Math.floor(current.legal_balls / 6)}.${current.legal_balls % 6} overs.`;
    }
    default:
      return null;
  }
}

/**
 * "Ask the match": the LLM only chooses an intent and phrases an answer from
 * evidence the server fetched. Every number in the final answer must exist in
 * the evidence; otherwise we retry once and then use the deterministic template.
 */
export async function askTheMatch(
  pool: DbPool,
  llm: LlmClient,
  matchId: string,
  question: string,
): Promise<AskResult> {
  const intent = await detectIntent(llm, question);
  if (!intent) {
    return { answer: REFUSAL, intent: 'unsupported', source: 'refusal', evidence: null };
  }
  const evidence = await executeIntent(pool, matchId, intent);
  if (evidence === null || Object.keys(evidence).length === 0) {
    return {
      answer: 'I do not have that data for this match yet.',
      intent: intent.kind,
      source: 'refusal',
      evidence: null,
    };
  }

  if (llm.enabled) {
    try {
      const raw = await llm.complete([
        {
          role: 'system',
          content:
            'Answer the cricket question using ONLY the evidence JSON. ' +
            'Never invent or estimate numbers not present in the evidence. ' +
            'If the evidence does not answer the question, say you cannot answer. One or two sentences.',
        },
        { role: 'user', content: `Question: ${question}\nEvidence: ${JSON.stringify(evidence)}` },
      ]);
      const answer = raw.trim();
      if (answer && answerIsGrounded(answer, evidence)) {
        return { answer, intent: intent.kind, source: 'llm', evidence };
      }
    } catch {
      // fall through to template
    }
  }
  const template = templateAnswer(intent, evidence);
  return template
    ? { answer: template, intent: intent.kind, source: 'template', evidence }
    : { answer: REFUSAL, intent: intent.kind, source: 'refusal', evidence };
}
