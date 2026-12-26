import { describe, expect, it } from 'vitest';
import { allowedNumbers, answerIsGrounded, validateIntent } from '../../src/ai/ask.js';

describe('validateIntent', () => {
  it('accepts simple intents and trims player names', () => {
    expect(validateIntent({ kind: 'top_scorer' })).toEqual({ kind: 'top_scorer' });
    expect(validateIntent({ kind: 'batter_runs', player: '  Virat Kohli  ' })).toEqual({
      kind: 'batter_runs',
      player: 'Virat Kohli',
    });
    expect(validateIntent({ kind: 'bowler_wickets', player: 'Bumrah' })).toEqual({
      kind: 'bowler_wickets',
      player: 'Bumrah',
    });
  });

  it('rejects missing or malformed required fields instead of throwing later', () => {
    expect(validateIntent({ kind: 'batter_runs' })).toBeNull();
    expect(validateIntent({ kind: 'batter_runs', player: '   ' })).toBeNull();
    expect(validateIntent({ kind: 'batter_runs', player: 42 })).toBeNull();
    expect(validateIntent({ kind: 'bowler_wickets' })).toBeNull();
    expect(validateIntent({ kind: 'over_runs' })).toBeNull();
    expect(validateIntent({ kind: 'over_runs', over: '2' })).toBeNull();
    expect(validateIntent({ kind: 'over_runs', over: -1 })).toBeNull();
    expect(validateIntent({ kind: 'over_runs', over: 1.5 })).toBeNull();
    expect(validateIntent({ kind: 'over_runs', innings: 3, over: 1 })).toBeNull();
    expect(validateIntent({ kind: 'recent_balls', count: 0 })).toBeNull();
    expect(validateIntent({ kind: 'recent_balls', count: '5' })).toBeNull();
    expect(validateIntent({ kind: 'unsupported' })).toBeNull();
    expect(validateIntent(null)).toBeNull();
  });

  it('defaults optional fields and clamps recent-ball counts', () => {
    expect(validateIntent({ kind: 'over_runs', over: 2 })).toEqual({
      kind: 'over_runs',
      innings: 1,
      over: 2,
    });
    expect(validateIntent({ kind: 'over_runs', innings: 2, over: 5 })).toEqual({
      kind: 'over_runs',
      innings: 2,
      over: 5,
    });
    expect(validateIntent({ kind: 'recent_balls' })).toEqual({ kind: 'recent_balls', count: 6 });
    expect(validateIntent({ kind: 'recent_balls', count: 99 })).toEqual({
      kind: 'recent_balls',
      count: 20,
    });
  });
});

describe('Ask numeric grounding', () => {
  it('rejects hallucinated numbers even in the old 0-12 range', () => {
    const evidence = { player: 'Virat Kohli', runs: 4 };
    expect(answerIsGrounded('Virat Kohli has scored 4 runs.', evidence)).toBe(true);
    expect(answerIsGrounded('Virat Kohli has scored 11 runs.', evidence)).toBe(false);
    expect(answerIsGrounded('Virat Kohli has scored 6 runs.', evidence)).toBe(false);
    expect(answerIsGrounded('Virat Kohli has scored 1 run.', evidence)).toBe(false);
  });

  it('allows over notation derived from legal_balls', () => {
    const evidence = {
      innings: [
        {
          number: 1,
          runs: 47,
          wickets: 2,
          legal_balls: 25,
          batting_team: 'Mumbai Mavericks',
          is_complete: false,
        },
      ],
    };
    expect([...allowedNumbers(evidence)].sort((a, b) => a - b)).toEqual([1, 2, 4, 25, 47]);
    expect(
      answerIsGrounded('Mumbai Mavericks are 47/2 after 4.1 overs.', evidence),
    ).toBe(true);
    expect(answerIsGrounded('Mumbai Mavericks are 47/3 after 4.1 overs.', evidence)).toBe(
      false,
    );
  });
});
