import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Scoreboard } from '../src/components/Scoreboard';
import type { Match } from '../src/lib/types';

const match: Match = {
  id: 'demo',
  title: 'Krikbuzz Demo',
  teamA: 'Mumbai Mavericks',
  teamB: 'Chennai Chargers',
  venue: 'Wankhede Stadium',
  format: 'T20',
  oversPerInnings: 6,
  status: 'live',
  loop: 1,
  lastSeq: 42,
  innings: [
    {
      number: 1,
      batting_team: 'Mumbai Mavericks',
      bowling_team: 'Chennai Chargers',
      runs: 47,
      wickets: 2,
      legal_balls: 25,
      current_over: 4,
      deliveries_in_over: 1,
      target: null,
      is_complete: false,
      ended_reason: null,
    },
  ],
  predictionWindow: { loop: 1, innings: 1, over: 4 },
};

describe('Scoreboard', () => {
  it('renders the live score, overs and run rate', () => {
    const { container } = render(<Scoreboard match={match} latestBall={undefined} loading={false} />);
    const text = container.textContent ?? '';
    expect(text).toContain('47'); // runs
    expect(text).toContain('/2'); // wickets
    expect(text).toContain('4.1 ov'); // overs from legal balls
    expect(text).toContain('11.28'); // CRR = 47*6/25
    expect(text).toContain('● Live');
    expect(text).toContain('Wankhede Stadium');
  });

  it('shows a loading skeleton without a match', () => {
    const { container } = render(<Scoreboard match={undefined} latestBall={undefined} loading />);
    expect(container.querySelector('.animate-pulse')).not.toBeNull();
  });

  it('shows an empty state when the match is missing', () => {
    render(<Scoreboard match={undefined} latestBall={undefined} loading={false} />);
    expect(screen.getByText('Match not found.')).not.toBeNull();
  });

  it('labels the scoreboard region for screen readers', () => {
    render(<Scoreboard match={match} latestBall={undefined} loading={false} />);
    const region = screen.getByLabelText('Live scoreboard');
    expect(region).not.toBeNull();
    // Score updates are announced politely.
    expect(region.querySelector('[aria-live="polite"]')).not.toBeNull();
  });
});
