import { describe, expect, it } from 'vitest';
import {
  applyDelivery,
  bucketForRuns,
  deliveriesInOverToPersist,
  isInningsComplete,
  isLegalDelivery,
  isAdjacentBucket,
  oversFromLegalBalls,
  runRate,
  runsTotal,
  scorePrediction,
} from '../../src/domain/cricket.js';

describe('overs and run rate', () => {
  it('counts only legal balls in overs', () => {
    expect(oversFromLegalBalls(0)).toBe('0.0');
    expect(oversFromLegalBalls(5)).toBe('0.5');
    expect(oversFromLegalBalls(6)).toBe('1.0');
    expect(oversFromLegalBalls(11)).toBe('1.5');
    expect(oversFromLegalBalls(12)).toBe('2.0');
  });

  it('computes run rate from legal balls only', () => {
    expect(runRate(0, 0)).toBe(0);
    expect(runRate(30, 30)).toBe(6);
    expect(runRate(10, 12)).toBe(5);
    expect(runRate(7, 10)).toBe(4.2);
  });
});

describe('delivery legality', () => {
  it('wides and no-balls are not legal; byes and leg-byes are', () => {
    expect(isLegalDelivery('wide')).toBe(false);
    expect(isLegalDelivery('noball')).toBe(false);
    expect(isLegalDelivery('bye')).toBe(true);
    expect(isLegalDelivery('legbye')).toBe(true);
    expect(isLegalDelivery(null)).toBe(true);
    expect(isLegalDelivery(undefined)).toBe(true);
  });

  it('totals runs including extras', () => {
    expect(runsTotal({ runsBatter: 4, runsExtras: 0 })).toBe(4);
    expect(runsTotal({ runsBatter: 0, runsExtras: 1 })).toBe(1);
  });
});

describe('applyDelivery', () => {
  it('adds a dot ball', () => {
    const next = applyDelivery(
      { runs: 10, wickets: 1, legalBalls: 5, deliveriesInOver: 5, runsInOver: 8 },
      { runsBatter: 0, runsExtras: 0, extraType: null, isWicket: false },
    );
    expect(next).toEqual({ runs: 10, wickets: 1, legalBalls: 6, deliveriesInOver: 6, runsInOver: 8 });
  });

  it('does not count a wide as a legal ball but counts it as a delivery and a run', () => {
    const next = applyDelivery(
      { runs: 10, wickets: 0, legalBalls: 5, deliveriesInOver: 5, runsInOver: 8 },
      { runsBatter: 0, runsExtras: 1, extraType: 'wide', isWicket: false },
    );
    expect(next.legalBalls).toBe(5);
    expect(next.deliveriesInOver).toBe(6);
    expect(next.runs).toBe(11);
    expect(next.runsInOver).toBe(9);
  });

  it('counts a first-ball wide as delivery 1 without advancing the over', () => {
    const next = applyDelivery(
      { runs: 10, wickets: 0, legalBalls: 0, deliveriesInOver: 0, runsInOver: 0 },
      { runsBatter: 0, runsExtras: 1, extraType: 'wide', isWicket: false },
    );
    expect(next.legalBalls).toBe(0);
    expect(next.deliveriesInOver).toBe(1);
    expect(next.runs).toBe(11);
  });

  it('counts a wicket and the runs off the ball', () => {
    const next = applyDelivery(
      { runs: 40, wickets: 2, legalBalls: 20, deliveriesInOver: 2, runsInOver: 0 },
      { runsBatter: 0, runsExtras: 0, extraType: null, isWicket: true, wicketType: 'Bowled' },
    );
    expect(next.wickets).toBe(3);
    expect(next.runs).toBe(40);
    expect(next.legalBalls).toBe(21);
  });
});

describe('over totals and prediction scoring', () => {
  it('buckets runs', () => {
    expect(bucketForRuns(0)).toBe('0-5');
    expect(bucketForRuns(5)).toBe('0-5');
    expect(bucketForRuns(6)).toBe('6-10');
    expect(bucketForRuns(10)).toBe('6-10');
    expect(bucketForRuns(11)).toBe('11+');
    expect(bucketForRuns(47)).toBe('11+');
  });

  it('scores exact, adjacent and wrong buckets', () => {
    expect(scorePrediction('0-5', 3)).toEqual({ points: 10, exact: true });
    expect(scorePrediction('0-5', 7)).toEqual({ points: 3, exact: false });
    expect(scorePrediction('0-5', 14)).toEqual({ points: 0, exact: false });
    expect(scorePrediction('6-10', 4)).toEqual({ points: 3, exact: false });
    expect(scorePrediction('6-10', 12)).toEqual({ points: 3, exact: false });
    expect(scorePrediction('11+', 9)).toEqual({ points: 3, exact: false });
    expect(scorePrediction('11+', 2)).toEqual({ points: 0, exact: false });
  });

  it('knows adjacent buckets', () => {
    expect(isAdjacentBucket('0-5', '6-10')).toBe(true);
    expect(isAdjacentBucket('6-10', '11+')).toBe(true);
    expect(isAdjacentBucket('0-5', '11+')).toBe(false);
    expect(isAdjacentBucket('0-5', '0-5')).toBe(false);
  });

  it('settles an over where extras make the total: 1+0+4+wd+0+0+0 = 6 runs in bucket 6-10', () => {
    // Ball-by-ball through one over with a wide: 6 legal deliveries plus the
    // wide (7 total), total 6 runs → the over is complete at 6 legal balls.
    let state = { runs: 0, wickets: 0, legalBalls: 0, deliveriesInOver: 0, runsInOver: 0 };
    const deliveries = [
      { runsBatter: 1, runsExtras: 0, extraType: null, isWicket: false },
      { runsBatter: 0, runsExtras: 0, extraType: null, isWicket: false },
      { runsBatter: 4, runsExtras: 0, extraType: null, isWicket: false },
      { runsBatter: 0, runsExtras: 1, extraType: 'wide' as const, isWicket: false },
      { runsBatter: 0, runsExtras: 0, extraType: null, isWicket: false },
      { runsBatter: 0, runsExtras: 0, extraType: null, isWicket: false },
      { runsBatter: 0, runsExtras: 0, extraType: null, isWicket: false },
    ];
    for (const ball of deliveries) state = applyDelivery(state, ball);
    // 7 deliveries were bowled including the wide; 6 legal balls complete the over.
    expect(state.deliveriesInOver).toBe(7);
    expect(state.runsInOver).toBe(6);
    expect(state.legalBalls).toBe(6);
    expect(bucketForRuns(state.runsInOver)).toBe('6-10');
    expect(scorePrediction('6-10', state.runsInOver).points).toBe(10);
    expect(scorePrediction('0-5', state.runsInOver).points).toBe(3);
  });

  it('persists extras in deliveries_in_over and resets only when the over completes', () => {
    expect(deliveriesInOverToPersist(false, 7)).toBe(7);
    expect(deliveriesInOverToPersist(false, 1)).toBe(1);
    expect(deliveriesInOverToPersist(true, 6)).toBe(0);
    expect(deliveriesInOverToPersist(true, 7)).toBe(0);
  });
});

describe('innings completion', () => {
  it('ends on wickets, overs or target handled outside', () => {
    expect(isInningsComplete({ runs: 90, wickets: 6, legalBalls: 36 }, 6, 6)).toBe(true);
    expect(isInningsComplete({ runs: 90, wickets: 3, legalBalls: 36 }, 6, 6)).toBe(true);
    expect(isInningsComplete({ runs: 90, wickets: 3, legalBalls: 35 }, 6, 6)).toBe(false);
    expect(isInningsComplete({ runs: 90, wickets: 5, legalBalls: 35 }, 6, 6)).toBe(false);
    expect(isInningsComplete({ runs: 90, wickets: 6, legalBalls: 10 }, 6, 6)).toBe(true);
  });
});
