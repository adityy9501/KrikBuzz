import { describe, expect, it } from 'vitest';
import { parseEvent } from '../src/lib/socket';

describe('parseEvent wire validation', () => {
  const validBall = JSON.stringify({
    type: 'ball',
    matchId: 'demo',
    seq: 5,
    loop: 1,
    innings: 1,
    over: 0,
    deliveryInOver: 1,
    legal: true,
    legalBallInOver: 1,
    striker: 'A',
    nonStriker: 'B',
    bowler: 'C',
    runsBatter: 4,
    runsExtras: 0,
    extraType: null,
    runsTotal: 4,
    isWicket: false,
    wicketType: null,
    dismissedBatter: null,
    score: { runs: 4, wickets: 0, legalBalls: 1 },
    closedPredictionOver: { innings: 1, over: 0 },
    inningsEnded: false,
    overCompleted: false,
    createdAt: '2026-12-23T00:00:00.000Z',
  });

  it('accepts a well-formed ball event', () => {
    const parsed = parseEvent(validBall);
    expect(parsed?.kind).toBe('ball');
    expect((parsed?.payload as { seq: number }).seq).toBe(5);
  });

  it('rejects malformed JSON', () => {
    expect(parseEvent('not-json')).toBeNull();
  });

  it('rejects a ball without a numeric seq', () => {
    const bad = JSON.stringify({ type: 'ball', matchId: 'demo', score: { runs: 1 } });
    expect(parseEvent(bad)).toBeNull();
  });

  it('rejects a ball with a non-integer seq', () => {
    const bad = JSON.stringify({ type: 'ball', matchId: 'demo', seq: 1.5, score: { runs: 1 } });
    expect(parseEvent(bad)).toBeNull();
  });

  it('rejects a ball without a score object', () => {
    const bad = JSON.stringify({ type: 'ball', matchId: 'demo', seq: 1 });
    expect(parseEvent(bad)).toBeNull();
  });

  it('accepts commentary and chat events', () => {
    expect(parseEvent(JSON.stringify({ type: 'commentary', seq: 1, text: 'FOUR!' }))?.kind).toBe('commentary');
    expect(
      parseEvent(JSON.stringify({ type: 'chat', matchId: 'demo', message: { id: 'm1' } }))?.kind,
    ).toBe('chat');
  });

  it('ignores unknown or informational event types', () => {
    expect(parseEvent(JSON.stringify({ type: 'ready', matchId: 'demo' }))).toBeNull();
    expect(parseEvent(JSON.stringify({ type: 'secret_admin_event', payload: 1 }))).toBeNull();
  });

  it('rejects chat events without a message id', () => {
    expect(parseEvent(JSON.stringify({ type: 'chat', message: {} }))).toBeNull();
  });
});
