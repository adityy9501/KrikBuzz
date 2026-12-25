import type { BallEvent } from '../lib/types';

interface Props {
  balls: BallEvent[];
  commentary: Map<number, string>;
}

function overLabel(ball: BallEvent): string {
  return `${ball.innings === 2 ? '2nd' : '1st'} inns · ov ${ball.over + 1}`;
}

/** Ball-by-ball feed, newest first. */
export function BallFeed({ balls, commentary }: Props) {
  const ordered = [...balls].sort((a, b) => b.seq - a.seq).slice(0, 60);

  if (ordered.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-white/15 p-8 text-center text-sm text-white/50">
        Waiting for the first ball…
      </div>
    );
  }

  return (
    <ol className="space-y-2" aria-label="Ball by ball feed">
      {ordered.map((ball) => {
        const line = commentary.get(ball.seq) ?? ball.commentary;
        const isWicket = ball.isWicket;
        return (
          <li
            key={ball.seq}
            className={`ball-in rounded-xl border px-3 py-2.5 ${
              isWicket
                ? 'border-red-500/50 bg-red-950/40'
                : ball.runsTotal >= 4
                  ? 'border-flame-500/40 bg-flame-500/10'
                  : 'border-white/10 bg-pitch-900'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-white/50">
                {overLabel(ball)} · ball {ball.deliveryInOver}
                {!ball.legal && (
                  <span className="ml-1.5 rounded bg-white/10 px-1.5 py-0.5 uppercase">
                    {ball.extraType ?? 'extra'}
                  </span>
                )}
              </span>
              <span
                className={`rounded-md px-2 py-0.5 text-xs font-black tabular-nums ${
                  isWicket ? 'bg-red-600 text-white' : 'bg-pitch-700 text-white/90'
                }`}
              >
                {isWicket ? 'W' : `${ball.runsTotal}`}
              </span>
            </div>
            <p className="mt-1 text-sm text-white/85">
              {isWicket
                ? `${ball.wicketType ?? 'Wicket'}! ${ball.dismissedBatter ?? ball.striker} out`
                : `${ball.striker} · ${ball.bowler}`}
              <span className="text-white/45">
                {' '}
                — {ball.score.runs}/{ball.score.wickets}
              </span>
            </p>
            {line && <p className="mt-1 text-xs text-flame-400/90 italic">{line}</p>}
          </li>
        );
      })}
    </ol>
  );
}
