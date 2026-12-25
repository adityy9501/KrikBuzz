export interface Score {
  runs: number;
  wickets: number;
  legalBalls: number;
}

export interface Innings {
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

export interface PredictionWindow {
  loop: number;
  innings: number;
  over: number;
}

export interface Match {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  venue: string;
  format: string;
  oversPerInnings: number;
  status: string;
  loop: number;
  lastSeq: number;
  innings: Innings[];
  predictionWindow: PredictionWindow | null;
}

export interface BallEvent {
  type: 'ball';
  matchId: string;
  seq: number;
  loop: number;
  innings: number;
  over: number;
  deliveryInOver: number;
  legal: boolean;
  legalBallInOver: number | null;
  striker: string;
  nonStriker: string;
  bowler: string;
  runsBatter: number;
  runsExtras: number;
  extraType: string | null;
  runsTotal: number;
  isWicket: boolean;
  wicketType: string | null;
  dismissedBatter: string | null;
  score: Score;
  closedPredictionOver: { innings: number; over: number } | null;
  inningsEnded: boolean;
  overCompleted: boolean;
  commentary?: string | null;
  commentarySource?: 'llm' | 'template' | null;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}

export interface LeaderboardRow {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictions: number;
  exacts: number;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

export type BallRecord = BallEvent & { commentary?: string | null };
