import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './lib/api';
import { useAuth } from './lib/auth';
import { useLiveMatch } from './lib/useLiveMatch';
import { AuthForm } from './components/AuthForm';
import { Scoreboard } from './components/Scoreboard';
import { BallFeed } from './components/BallFeed';
import { PredictionPanel } from './components/PredictionPanel';
import { Leaderboard } from './components/Leaderboard';
import { ChatPanel } from './components/ChatPanel';
import { AskPanel } from './components/AskPanel';
import { ConnectionBanner } from './components/ConnectionBanner';
import { SummariesPanel } from './components/SummariesPanel';
import { TabBar, type TabId } from './components/TabBar';
import { PushToggle } from './components/PushToggle';
import { localAlertsEnabled, showBrowserNotification } from './lib/alerts';

const MATCH_ID = 'demo';

export function App() {
  const { user, loading, logout } = useAuth();
  const [authOpen, setAuthOpen] = useState(false);
  const [authReason, setAuthReason] = useState<string | null>(null);

  const requireAuth = useCallback((reason: string) => {
    setAuthReason(reason);
    setAuthOpen(true);
  }, []);

  const closeAuth = useCallback(() => {
    setAuthOpen(false);
    setAuthReason(null);
  }, []);

  useEffect(() => {
    if (user) closeAuth();
  }, [user, closeAuth]);

  useEffect(() => {
    if (!authOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeAuth();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKey);
    };
  }, [authOpen, closeAuth]);

  if (loading) {
    return (
      <div className="flex min-h-full items-center justify-center text-white/60" role="status">
        Loading…
      </div>
    );
  }
  return (
    <>
      <MatchCentre user={user} onLogout={logout} onRequireAuth={requireAuth} />
      {authOpen && (
        <div
          className="fixed inset-0 z-50 overflow-y-auto bg-pitch-950"
          role="dialog"
          aria-modal="true"
          aria-label="Log in or sign up"
        >
          <AuthForm onDismiss={closeAuth} reason={authReason} />
        </div>
      )}
    </>
  );
}

function MatchCentre({
  user,
  onLogout,
  onRequireAuth,
}: {
  user: { id: string; name: string; role: string } | null;
  onLogout: () => void;
  onRequireAuth: (reason: string) => void;
}) {
  const [tab, setTab] = useState<TabId>('live');
  const live = useLiveMatch(MATCH_ID);
  const latestBall = live.balls[live.balls.length - 1];
  const notifiedSeqRef = useRef<number | null>(null);

  useEffect(() => {
    if (!latestBall) return;
    if (notifiedSeqRef.current === null) {
      notifiedSeqRef.current = latestBall.seq;
      return;
    }
    if (latestBall.seq <= notifiedSeqRef.current) return;
    notifiedSeqRef.current = latestBall.seq;
    if (!latestBall.isWicket || !localAlertsEnabled()) return;
    const dismissed = latestBall.dismissedBatter ?? latestBall.striker;
    showBrowserNotification(`WICKET! ${dismissed} is gone`, {
      body: `${latestBall.wicketType ?? 'Out'} — ${latestBall.score.runs}/${latestBall.score.wickets} after over ${latestBall.over + 1}`,
      tag: `krikbuzz-wicket-${latestBall.seq}`,
    });
  }, [latestBall]);

  // Register the service worker whenever the browser supports it (needed for
  // the push bell's subscription flow; harmless in dev where public/sw.js is
  // served statically).
  useEffect(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((error) => {
        // Offline support is a bonus; never block the app on it.
        console.warn('Service worker registration failed', error);
      });
    }
  }, []);

  const tabs = useMemo(
    () => ({
      live: (
        <div className="space-y-4">
          <Scoreboard match={live.match} latestBall={latestBall} loading={live.matchLoading} />
          {live.matchError && (
            <div className="rounded-xl border border-red-500/40 bg-red-950/30 p-3 text-sm" role="alert">
              Failed to load the match.{' '}
              <button type="button" className="tab-focus underline" onClick={live.refetchMatch}>
                Retry
              </button>
            </div>
          )}
          <BallFeed
            balls={live.balls}
            commentary={live.commentary}
            hasMore={live.hasMore}
            loadingOlder={live.loadingOlder}
            onLoadOlder={live.loadOlder}
          />
          <SummariesPanel matchId={MATCH_ID} />
        </div>
      ),
      predict: (
        <div className="space-y-4">
          <Scoreboard match={live.match} latestBall={latestBall} loading={live.matchLoading} />
          <PredictionPanel
            matchId={MATCH_ID}
            window={live.match?.predictionWindow ?? null}
            onRequireAuth={() =>
              onRequireAuth('Log in to lock your prediction and climb the leaderboard.')
            }
          />
          <section aria-label="Leaderboard">
            <h2 className="mb-2 text-sm font-bold tracking-wide uppercase text-white/60">Leaderboard</h2>
            <Leaderboard matchId={MATCH_ID} currentUserId={user?.id} />
          </section>
        </div>
      ),
      chat: (
        <div className="h-[calc(100dvh-8.5rem)]">
          <ChatPanel
            matchId={MATCH_ID}
            onRequireAuth={() =>
              onRequireAuth('Log in to join the fan chat and send messages.')
            }
          />
        </div>
      ),
      ask: (
        <div className="space-y-4">
          <AskPanel matchId={MATCH_ID} />
          <SummariesPanel matchId={MATCH_ID} />
        </div>
      ),
    }),
    [live, latestBall, user?.id, onRequireAuth],
  );

  return (
    <div className="mx-auto flex min-h-full max-w-lg flex-col">
      <ConnectionBanner status={live.status} />
      <header className="flex items-center justify-between px-4 pt-3 pb-1">
        <div>
          <h1 className="text-lg font-black tracking-tight">
            Krikbuzz <span className="text-flame-500">Live</span>
          </h1>
          <p className="text-[11px] text-white/50">
            {user ? (
              <>
                {user.name}
                {user.role === 'admin' && (
                  <span className="ml-1.5 rounded bg-flame-500/25 px-1.5 py-0.5 text-flame-400">admin</span>
                )}
              </>
            ) : (
              'Guest · watching live'
            )}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <PushToggle
            onRequireAuth={() =>
              onRequireAuth('Log in to enable wicket alerts on this device.')
            }
          />
          {user ? (
            <button
              type="button"
              onClick={onLogout}
              className="tab-focus rounded-lg border border-white/15 px-3 py-1.5 text-xs font-semibold text-white/70 hover:border-white/40"
            >
              Log out
            </button>
          ) : (
            <button
              type="button"
              onClick={() =>
                onRequireAuth('Log in to predict, chat and set wicket alerts — watching live stays free.')
              }
              className="tab-focus rounded-lg bg-flame-500 px-3 py-1.5 text-xs font-bold text-pitch-950 transition hover:brightness-105"
            >
              Log in
            </button>
          )}
        </div>
      </header>

      <main className="flex-1 px-4 pt-2 pb-24">{tabs[tab]}</main>

      <TabBar active={tab} onChange={setTab} />
    </div>
  );
}
