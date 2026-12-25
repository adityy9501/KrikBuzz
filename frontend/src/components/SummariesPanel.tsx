import { useSummaries } from '../lib/useLiveMatch';

/** G2: AI innings summaries with exactly three highlights. */
export function SummariesPanel({ matchId }: { matchId: string }) {
  const { data, isLoading } = useSummaries(matchId);
  const summaries = data?.summaries ?? [];

  if (isLoading) {
    return (
      <div className="animate-pulse space-y-2" aria-hidden="true">
        <div className="h-20 rounded-xl bg-white/10" />
      </div>
    );
  }
  if (summaries.length === 0) return null;

  return (
    <section aria-label="Innings summaries" className="space-y-3">
      <h2 className="text-sm font-bold tracking-wide uppercase text-white/60">Innings summaries</h2>
      {summaries.map((summary) => (
        <article
          key={`${summary.loop}-${summary.innings}`}
          className="rounded-2xl border border-white/10 bg-pitch-900 p-4"
        >
          <p className="text-xs font-semibold text-gold-400">
            Loop {summary.loop} · Innings {summary.innings}
            {summary.source === 'template' && <span className="ml-2 text-white/40">fallback</span>}
          </p>
          <p className="mt-2 text-sm leading-relaxed text-white/85">{summary.summary}</p>
          <ul className="mt-3 space-y-1.5">
            {summary.highlights.map((highlight, index) => (
              <li key={index} className="flex gap-2 text-sm text-white/70">
                <span aria-hidden="true" className="text-flame-400">
                  ▸
                </span>
                {highlight}
              </li>
            ))}
          </ul>
        </article>
      ))}
    </section>
  );
}
