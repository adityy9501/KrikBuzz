// Pure cricket scoring domain. No I/O, no database — every rule lives here so
// it can be unit-tested exhaustively.

export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye';
export type Bucket = '0-5' | '6-10' | '11+';

export interface DeliveryInput {
  runsBatter: number;
  runsExtras: number;
  extraType?: ExtraType | null;
  isWicket: boolean;
  wicketType?: string | null;
  dismissedBatter?: string | null;
}

export interface OverState {
  runsInOver: number;
  legalBallsInOver: number;
}

export function runsTotal(ball: Pick<DeliveryInput, 'runsBatter' | 'runsExtras'>): number {
  return ball.runsBatter + ball.runsExtras;
}

/** A delivery counts as legal only when it is not a wide and not a no-ball. */
export function isLegalDelivery(extraType?: ExtraType | null): boolean {
  return extraType !== 'wide' && extraType !== 'noball';
}

export function oversFromLegalBalls(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export function runRate(runs: number, legalBalls: number): number {
  if (legalBalls === 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

export function bucketForRuns(runs: number): Bucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function isAdjacentBucket(a: Bucket, b: Bucket): boolean {
  const order: Bucket[] = ['0-5', '6-10', '11+'];
  return Math.abs(order.indexOf(a) - order.indexOf(b)) === 1;
}

/** 10 points for the exact bucket, 3 for the adjacent bucket, 0 otherwise. */
export function scorePrediction(
  predicted: Bucket,
  actualRuns: number,
): { points: number; exact: boolean } {
  const actual = bucketForRuns(actualRuns);
  const exact = predicted === actual;
  const points = exact ? 10 : isAdjacentBucket(predicted, actual) ? 3 : 0;
  return { points, exact };
}

/** Apply one delivery to an innings; returns the post-ball state. */
export function applyDelivery(
  state: { runs: number; wickets: number; legalBalls: number; deliveriesInOver: number; runsInOver: number },
  ball: DeliveryInput,
): typeof state {
  const legal = isLegalDelivery(ball.extraType);
  const total = runsTotal(ball);
  return {
    runs: state.runs + total,
    wickets: state.wickets + (ball.isWicket ? 1 : 0),
    legalBalls: state.legalBalls + (legal ? 1 : 0),
    deliveriesInOver: state.deliveriesInOver + 1,
    runsInOver: state.runsInOver + total,
  };
}

/** Number of deliveries to persist for the current over (counts extras; resets on over end). */
export function deliveriesInOverToPersist(overCompleted: boolean, deliveryInOver: number): number {
  return overCompleted ? 0 : deliveryInOver;
}

export function isInningsComplete(
  state: { runs: number; wickets: number; legalBalls: number },
  maxWickets: number,
  oversPerInnings: number,
): boolean {
  return (
    state.wickets >= maxWickets || state.legalBalls >= oversPerInnings * 6
  );
}
