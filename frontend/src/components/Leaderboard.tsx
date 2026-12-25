import { useLeaderboard } from '../lib/useLiveMatch';

interface Props {
  matchId: string;
  currentUserId?: string;
}

export function Leaderboard({ matchId, currentUserId }: Props) {
  const { data, isLoading, isError, refetch, isFetching } = useLeaderboard(matchId);

  if (isLoading) {
    return (
      <div className="animate-pulse space-y-2" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-12 rounded-xl bg-white/10" />
        ))}
      </div>
    );
  }

  if (isError) {
    return (
      <div className="rounded-xl border border-red-500/40 bg-red-950/30 p-4 text-sm" role="alert">
        Couldn’t load the leaderboard.
        <button type="button" className="tab-focus ml-2 underline" onClick={() => void refetch()}>
          Retry
        </button>
      </div>
    );
  }

  const rows = data?.leaderboard ?? [];

  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-white/15 p-6 text-center text-sm text-white/50">
        No predictions scored yet — be the first on the board.
      </div>
    );
  }

  return (
    <ol className="space-y-2" aria-label="Prediction leaderboard">
      {rows.map((row) => (
        <li
          key={row.userId}
          className={`flex items-center gap-3 rounded-xl border px-3 py-2.5 ${
            row.userId === currentUserId
              ? 'border-flame-500/60 bg-flame-500/10'
              : 'border-white/10 bg-pitch-900'
          }`}
        >
          <span
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-black ${
              row.rank === 1 ? 'bg-gold-400 text-pitch-950' : 'bg-pitch-700 text-white/80'
            }`}
            aria-label={`Rank ${row.rank}`}
          >
            {row.rank}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">
            {row.name}
            {row.userId === currentUserId && <span className="ml-1.5 text-xs text-flame-400">(you)</span>}
          </span>
          <span className="text-right">
            <span className="block text-sm font-black tabular-nums">{row.points} pts</span>
            <span className="block text-[11px] text-white/45">
              {row.exacts}/{row.predictions} exact
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}
