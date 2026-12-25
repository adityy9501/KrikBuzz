import { oversFromLegalBalls, runRate } from '../lib/api';
import type { BallEvent, Match } from '../lib/types';

interface Props {
  match: Match | undefined;
  latestBall: BallEvent | undefined;
  loading: boolean;
}

/** Live scoreboard. Updates are announced politely for screen readers. */
export function Scoreboard({ match, latestBall, loading }: Props) {
  if (loading && !match) {
    return (
      <div className="animate-pulse rounded-2xl bg-pitch-900 p-4" aria-hidden="true">
        <div className="h-5 w-2/3 rounded bg-white/10" />
        <div className="mt-3 h-12 w-1/2 rounded bg-white/10" />
      </div>
    );
  }
  if (!match) {
    return (
      <div className="rounded-2xl border border-white/10 bg-pitch-900 p-6 text-center text-white/60">
        Match not found.
      </div>
    );
  }

  const current =
    match.innings.find((inn) => !inn.is_complete) ?? match.innings[match.innings.length - 1];
  const isChase = current?.target != null;
  const crr = current ? runRate(current.runs, current.legal_balls) : 0;
  const overs = current ? oversFromLegalBalls(current.legal_balls) : '0.0';
  const lastEvent =
    latestBall && latestBall.loop === match.loop
      ? latestBall.isWicket
        ? `WICKET — ${latestBall.wicketType ?? 'out'}`
        : latestBall.runsTotal === 0
          ? 'Dot ball'
          : latestBall.extraType === 'wide'
            ? 'Wide'
            : latestBall.extraType === 'noball'
              ? 'No ball'
              : `${latestBall.runsTotal} run${latestBall.runsTotal === 1 ? '' : 's'}`
      : null;

  return (
    <section
      className="rounded-2xl border border-white/10 bg-gradient-to-b from-pitch-800 to-pitch-900 p-4 shadow-lg"
      aria-label="Live scoreboard"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold tracking-widest text-flame-400 uppercase">
            {match.status === 'live' ? '● Live' : match.status}
            <span className="ml-2 text-white/40">Loop {match.loop}</span>
          </p>
          <h2 className="mt-1 text-base font-bold leading-tight">{match.title}</h2>
          <p className="text-xs text-white/50">{match.venue}</p>
        </div>
        <span className="rounded-full bg-pitch-700 px-2.5 py-1 text-xs font-bold text-white/80">
          {current?.batting_team ?? ''}
        </span>
      </div>

      <div className="mt-4 flex items-end justify-between gap-4" aria-live="polite" aria-atomic="true">
        <div>
          <p className="text-5xl font-black tracking-tight tabular-nums">
            {current?.runs ?? 0}
            <span className="text-white/40">/</span>
            {current?.wickets ?? 0}
          </p>
          <p className="mt-1 text-sm text-white/60">
            {overs} ov · {current?.batting_team ?? ''}
          </p>
        </div>
        <div className="text-right">
          <p className="text-sm text-white/60">
            CRR <span className="font-bold text-white tabular-nums">{crr.toFixed(2)}</span>
          </p>
          {current && current.target != null && (
            <p className="mt-1 text-xs text-gold-400">
              Target {current.target} · need {Math.max(0, current.target - current.runs)} runs
            </p>
          )}
          {!current?.is_complete && current && current.legal_balls > 0 && (
            <p className="mt-1 text-xs text-white/50">
              Over {current.current_over + 1} · ball {current.deliveries_in_over + 1}
            </p>
          )}
        </div>
      </div>

      {lastEvent && (
        <p
          className={`mt-3 rounded-lg px-3 py-2 text-center text-sm font-bold ${
            latestBall?.isWicket
              ? 'wicket-flash bg-red-700/60 text-white'
              : 'bg-pitch-700 text-white/90'
          }`}
        >
          {lastEvent}
        </p>
      )}

      {current?.is_complete && (
        <p className="mt-3 rounded-lg bg-gold-400/15 px-3 py-2 text-center text-sm font-semibold text-gold-400">
          Innings complete — {current.runs}/{current.wickets} ({current.ended_reason?.replace('_', ' ')})
        </p>
      )}
      {match.status === 'finished' && (
        <p className="mt-3 rounded-lg bg-flame-500/20 px-3 py-2 text-center text-sm font-bold text-flame-400">
          Match complete · next loop starting shortly
        </p>
      )}
    </section>
  );
}
