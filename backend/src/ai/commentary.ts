import type { LlmClient } from './llm.js';

export interface BallFacts {
  striker: string;
  bowler: string;
  runsBatter: number;
  runsExtras: number;
  extraType: string | null;
  runsTotal: number;
  isWicket: boolean;
  wicketType: string | null;
  score: { runs: number; wickets: number; legalBalls: number };
  over: number;
  deliveryInOver: number;
}

/** Extract every integer that appears in a generated line. */
export function numbersIn(text: string): number[] {
  return [...text.matchAll(/-?\d+/g)].map((m) => Number(m[0]));
}

/**
 * Guardrail: a commentary line may only contain numbers that exist in the
 * fact packet (score, over, delivery, runs). Anything else is rejected.
 */
export function commentaryIsGrounded(text: string, facts: BallFacts): boolean {
  const allowed = new Set<number>([
    facts.score.runs,
    facts.score.wickets,
    facts.over,
    facts.over + 1,
    facts.deliveryInOver,
    facts.runsBatter,
    facts.runsExtras,
    facts.runsTotal,
    0,
    1,
    2,
    3,
    4,
    6,
  ]);
  return numbersIn(text).every((n) => allowed.has(n));
}

export function templateCommentary(facts: BallFacts): string {
  const { striker, bowler, runsTotal, isWicket, wicketType, extraType, score } = facts;
  const overs = `${Math.floor(score.legalBalls / 6)}.${score.legalBalls % 6}`;
  if (isWicket) {
    return `${wicketType ?? 'Wicket'}! ${striker} is gone. ${score.runs}/${score.wickets} after ${overs} overs.`;
  }
  if (extraType === 'wide') return `Wide from ${bowler}, ${score.runs}/${score.wickets}.`;
  if (extraType === 'noball') return `No ball from ${bowler} — ${runsTotal} extra${runsTotal === 1 ? '' : 's'}.`;
  if (runsTotal === 0) return `Dot ball. ${bowler} to ${striker}. ${score.runs}/${score.wickets}.`;
  if (runsTotal >= 4) {
    return `FOUR! ${striker} finds the boundary off ${bowler}. ${score.runs}/${score.wickets}.`;
  }
  return `${runsTotal} run${runsTotal === 1 ? '' : 's'} — ${striker} to ${bowler}. ${score.runs}/${score.wickets}.`;
}

/**
 * Generate one commentary line from the persisted fact packet only.
 * Never blocks the caller's feed: the worker owns the timeout/fallback.
 */
export async function generateCommentary(llm: LlmClient, facts: BallFacts): Promise<{
  text: string;
  source: 'llm' | 'template';
}> {
  if (llm.enabled) {
    try {
      const raw = await llm.complete([
        {
          role: 'system',
          content:
            'You write exactly ONE short cricket commentary line (max 24 words) from the given facts. ' +
            'Use only the provided numbers. No score predictions, no player stats not given. ' +
            'Reply with the line only, no quotes.',
        },
        { role: 'user', content: JSON.stringify(facts) },
      ]);
      const text = raw
        .trim()
        .split('\n')
        .map((line) => line.replace(/^["']|["']$/g, ''))
        .filter(Boolean)[0];
      if (text && text.length <= 240 && commentaryIsGrounded(text, facts)) {
        return { text, source: 'llm' };
      }
    } catch {
      // fall through to the deterministic template
    }
  }
  return { text: templateCommentary(facts), source: 'template' };
}
