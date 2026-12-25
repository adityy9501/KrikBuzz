import type { DbPool } from '../db.js';
import type { LlmClient } from './llm.js';

export interface InningsSummary {
  matchId: string;
  loop: number;
  innings: number;
  summary: string;
  highlights: string[];
  source: 'llm' | 'template';
}

interface InningsFacts {
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  endedReason: string | null;
  topScorers: Array<{ player: string; runs: number }>;
  topBowlers: Array<{ player: string; wickets: number }>;
  biggestOver: { over: number; runs: number } | null;
  boundaries: number;
  extras: number;
}

function numbersSet(...values: number[]): Set<number> {
  return new Set(values);
}

function highlightsGrounded(highlights: string[], facts: InningsFacts): boolean {
  const allowed = numbersSet(
    facts.runs,
    facts.wickets,
    Math.floor(facts.legalBalls / 6),
    facts.legalBalls % 6,
    facts.boundaries,
    facts.extras,
    facts.biggestOver?.over ?? -1,
    facts.biggestOver?.runs ?? -1,
    ...facts.topScorers.flatMap((s) => [s.runs]),
    ...facts.topBowlers.flatMap((b) => [b.wickets]),
  );
  return (
    highlights.length === 3 &&
    highlights.every((line) =>
      [...line.matchAll(/-?\d+/g)].every((m) => allowed.has(Number(m[0]))),
    )
  );
}

function templateSummary(facts: InningsFacts): { summary: string; highlights: string[] } {
  const overs = `${Math.floor(facts.legalBalls / 6)}.${facts.legalBalls % 6}`;
  const top = facts.topScorers[0];
  const bowler = facts.topBowlers[0];
  const summary = `${facts.battingTeam} posted ${facts.runs}/${facts.wickets} in ${overs} overs against ${facts.bowlingTeam}.`;
  const highlights = [
    top ? `${top.player} top-scored with ${top.runs} runs.` : 'No batter reached double figures.',
    bowler && bowler.wickets > 0
      ? `${bowler.player} was the pick of the bowlers with ${bowler.wickets} wicket(s).`
      : 'No wickets fell for the bowling side.',
    facts.biggestOver
      ? `Over ${facts.biggestOver.over} went for ${facts.biggestOver.runs} runs — the costliest of the innings.`
      : 'The innings finished without a costly over.',
  ];
  return { summary, highlights };
}

async function gatherFacts(
  pool: DbPool,
  matchId: string,
  loop: number,
  inningsNumber: number,
): Promise<InningsFacts | null> {
  const match = (
    await pool.query('SELECT team_a, team_b FROM matches WHERE id = $1', [matchId])
  ).rows[0];
  const innings = (
    await pool.query(
      `SELECT * FROM innings WHERE match_id = $1 AND loop = $2 AND number = $3`,
      [matchId, loop, inningsNumber],
    )
  ).rows[0];
  if (!match || !innings) return null;

  const scorers = (
    await pool.query(
      `SELECT striker AS player, SUM(runs_batter)::int AS runs
         FROM balls WHERE match_id = $1 AND loop = $2 AND innings = $3
        GROUP BY striker ORDER BY runs DESC LIMIT 3`,
      [matchId, loop, inningsNumber],
    )
  ).rows;
  const bowlers = (
    await pool.query(
      `SELECT bowler AS player, COUNT(*) FILTER (WHERE is_wicket)::int AS wickets
         FROM balls WHERE match_id = $1 AND loop = $2 AND innings = $3
        GROUP BY bowler ORDER BY wickets DESC LIMIT 3`,
      [matchId, loop, inningsNumber],
    )
  ).rows;
  const overs = (
    await pool.query(
      `SELECT over, SUM(runs_total)::int AS runs
         FROM balls WHERE match_id = $1 AND loop = $2 AND innings = $3
        GROUP BY over ORDER BY runs DESC LIMIT 1`,
      [matchId, loop, inningsNumber],
    )
  ).rows;
  const extras = (
    await pool.query(
      `SELECT COALESCE(SUM(runs_extras), 0)::int AS extras,
              COUNT(*) FILTER (WHERE runs_total = 4)::int AS boundaries
         FROM balls WHERE match_id = $1 AND loop = $2 AND innings = $3`,
      [matchId, loop, inningsNumber],
    )
  ).rows[0];

  return {
    battingTeam: innings.batting_team,
    bowlingTeam: innings.bowling_team,
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls: innings.legal_balls,
    endedReason: innings.ended_reason,
    topScorers: scorers,
    topBowlers: bowlers,
    biggestOver: overs[0] ?? null,
    boundaries: extras?.boundaries ?? 0,
    extras: extras?.extras ?? 0,
  };
}

export async function generateInningsSummary(
  pool: DbPool,
  llm: LlmClient,
  matchId: string,
  loop: number,
  inningsNumber: number,
): Promise<InningsSummary | null> {
  const facts = await gatherFacts(pool, matchId, loop, inningsNumber);
  if (!facts) return null;

  if (llm.enabled) {
    try {
      const raw = await llm.complete([
        {
          role: 'system',
          content:
            'Write a 2-3 sentence innings summary and EXACTLY 3 one-line highlights. ' +
            'Use only the facts provided; never invent numbers. ' +
            'Reply JSON: {"summary":"...","highlights":["...","...","..."]}',
        },
        { role: 'user', content: JSON.stringify(facts) },
      ]);
      const parsed = JSON.parse(raw) as { summary?: string; highlights?: string[] };
      if (
        parsed.summary &&
        Array.isArray(parsed.highlights) &&
        highlightsGrounded(parsed.highlights, facts)
      ) {
        return {
          matchId,
          loop,
          innings: inningsNumber,
          summary: parsed.summary,
          highlights: parsed.highlights,
          source: 'llm',
        };
      }
    } catch {
      // fall through to template
    }
  }
  const fallback = templateSummary(facts);
  return {
    matchId,
    loop,
    innings: inningsNumber,
    summary: fallback.summary,
    highlights: fallback.highlights,
    source: 'template',
  };
}
