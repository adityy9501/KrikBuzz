import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { MatchSocket, type SocketStatus } from './socket';
import type { BallEvent, ChatMessage, LeaderboardRow, Match } from './types';

const INITIAL_FEED = 300;
const MAX_LOADED = 1500;
const OLDER_PAGE = 30;
const SNAPSHOT_BALLS = 60;

interface MatchSnapshot {
  match: Match;
  balls: BallEvent[];
}

function snapshotKey(matchId: string): string {
  return `krikbuzz.snapshot.${matchId}`;
}

function readSnapshot(matchId: string): MatchSnapshot | null {
  try {
    const raw = localStorage.getItem(snapshotKey(matchId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MatchSnapshot>;
    if (!parsed || typeof parsed !== 'object' || !parsed.match || !Array.isArray(parsed.balls)) {
      return null;
    }
    return { match: parsed.match, balls: parsed.balls };
  } catch {
    return null;
  }
}

export interface CommentaryLine {
  text: string;
  source: 'llm' | 'template' | null;
}

export interface LiveMatchState {
  match: Match | undefined;
  matchLoading: boolean;
  matchError: Error | null;
  balls: BallEvent[];
  commentary: Map<number, CommentaryLine>;
  status: SocketStatus;
  refetchMatch: () => void;
  refreshFrom: (since: number) => Promise<void>;
  hasMore: boolean;
  loadingOlder: boolean;
  loadOlder: () => Promise<number>;
}

/**
 * Live match state: React Query owns the REST side, MatchSocket owns the
 * realtime side, and this hook reconciles them (seq-dedupe + REST catch-up
 * on gaps). One instance per open match.
 */
export function useLiveMatch(matchId: string): LiveMatchState {
  const queryClient = useQueryClient();
  const [snapshot] = useState(() => readSnapshot(matchId));
  const [balls, setBalls] = useState<BallEvent[]>(() => snapshot?.balls ?? []);
  const [commentary, setCommentary] = useState<Map<number, CommentaryLine>>(new Map());
  const [status, setStatus] = useState<SocketStatus>('connecting');
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const ballsRef = useRef<Map<number, BallEvent>>(
    new Map((snapshot?.balls ?? []).map((ball) => [ball.seq, ball])),
  );
  const commentaryRef = useRef<Map<number, CommentaryLine>>(new Map());

  const matchQuery = useQuery({
    queryKey: ['match', matchId],
    queryFn: () => api.match(matchId),
    initialData: snapshot ? { match: snapshot.match } : undefined,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });

  // Offline scorecard: keep a small snapshot so a reload with no network can
  // still render the last known scoreboard and recent balls.
  useEffect(() => {
    const match = matchQuery.data?.match;
    if (!match || balls.length === 0) return;
    try {
      localStorage.setItem(
        snapshotKey(matchId),
        JSON.stringify({ match, balls: balls.slice(-SNAPSHOT_BALLS) } satisfies MatchSnapshot),
      );
    } catch {
      // Storage full or unavailable: offline cache is best-effort.
    }
  }, [matchId, matchQuery.data, balls]);

  const mergeBalls = useCallback((incoming: BallEvent[]) => {
    let changed = false;
    for (const ball of incoming) {
      if (!ballsRef.current.has(ball.seq)) {
        ballsRef.current.set(ball.seq, ball);
        changed = true;
      } else {
        // Later facts (commentary/wicket labels) may refresh an existing row.
        const existing = ballsRef.current.get(ball.seq)!;
        if (ball.commentary && !existing.commentary) {
          ballsRef.current.set(ball.seq, ball);
          changed = true;
        }
      }
    }
    if (!changed) return;
    const sorted = [...ballsRef.current.values()].sort((a, b) => a.seq - b.seq);
    const trimmed = sorted.length > MAX_LOADED ? sorted.slice(sorted.length - MAX_LOADED) : sorted;
    if (trimmed.length < sorted.length) {
      // Drop evicted seqs from the map so memory stays bounded.
      const keep = new Set(trimmed.map((b) => b.seq));
      for (const seq of [...ballsRef.current.keys()]) {
        if (!keep.has(seq)) ballsRef.current.delete(seq);
      }
    }
    setBalls(trimmed);
  }, []);

  const refreshFrom = useCallback(
    async (since: number) => {
      try {
        const { balls: missed } = await api.balls(matchId, { since, limit: INITIAL_FEED });
        mergeBalls(missed);
      } catch {
        // The socket keeps retrying; next event or refetch will reconcile.
      }
    },
    [matchId, mergeBalls],
  );

  const loadOlder = useCallback(async (): Promise<number> => {
    if (loadingOlderRef.current) return 0;
    const seqs = [...ballsRef.current.keys()];
    if (seqs.length === 0) return 0;
    const before = Math.min(...seqs);
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const page = await api.balls(matchId, { before, limit: OLDER_PAGE });
      if (page.balls.length > 0) mergeBalls(page.balls);
      setHasMore(Boolean(page.hasMore));
      return page.balls.length;
    } catch {
      return 0;
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [matchId, mergeBalls]);

  const socket = useMemo(() => new MatchSocket(matchId), [matchId]);

  useEffect(() => {
    // Initial window at the live edge (also populates the seq baseline for
    // the socket, so it only replays what arrives while we connect).
    let cancelled = false;
    const loadInitial = async (): Promise<void> => {
      const { match } = await api.match(matchId);
      if (cancelled) return;
      const since = Math.max(0, match.lastSeq - INITIAL_FEED);
      const page = await api.balls(matchId, { since, limit: INITIAL_FEED });
      if (cancelled) return;
      mergeBalls(page.balls);
      setHasMore(Boolean(page.hasMore));
      const highest =
        page.balls.length > 0 ? page.balls[page.balls.length - 1]!.seq : match.lastSeq;
      socket.setSeq(highest);
    };
    void (async () => {
      try {
        await loadInitial();
      } catch {
        if (cancelled) return;
      }
      if (cancelled) return;
      socket.connect();
    })();

    const offBall = socket.on('ball', (ball) => {
      mergeBalls([ball]);
      // Keep the match header (score/innings/window) fresh without a full refetch.
      queryClient.setQueryData<{ match: Match }>(['match', matchId], (prev) => {
        if (!prev) return prev;
        const innings = prev.match.innings.map((inn) =>
          inn.number === ball.innings && !inn.is_complete
            ? {
                ...inn,
                runs: ball.score.runs,
                wickets: ball.score.wickets,
                legal_balls: ball.score.legalBalls,
                current_over: Math.floor(ball.score.legalBalls / 6),
                deliveries_in_over: ball.score.legalBalls % 6,
              }
            : inn,
        );
        return { match: { ...prev.match, lastSeq: ball.seq, innings } };
      });
      if (ball.closedPredictionOver || ball.inningsEnded || ball.overCompleted) {
        void queryClient.invalidateQueries({ queryKey: ['match', matchId] });
        void queryClient.invalidateQueries({ queryKey: ['leaderboard', matchId] });
      }
    });
    const offCommentary = socket.on('commentary', ({ seq, text, source }) => {
      const line: CommentaryLine = {
        text,
        source: source === 'llm' || source === 'template' ? source : null,
      };
      commentaryRef.current.set(seq, line);
      setCommentary(new Map(commentaryRef.current));
      setBalls((prev) =>
        prev.map((ball) =>
          ball.seq === seq && !ball.commentary
            ? { ...ball, commentary: text, commentarySource: line.source }
            : ball,
        ),
      );
    });
    const offChat = socket.on('chat', ({ message }) => {
      queryClient.setQueryData<{ messages: ChatMessage[]; hasMore?: boolean }>(
        ['chat', matchId],
        (prev) => {
          if (!prev) return prev;
          if (prev.messages.some((m) => m.id === message.id)) return prev;
          return { ...prev, messages: [...prev.messages, message] };
        },
      );
    });
    const offLeaderboard = socket.on('leaderboard', () => {
      void queryClient.invalidateQueries({ queryKey: ['leaderboard', matchId] });
    });
    const offSummary = socket.on('inningsSummary', () => {
      void queryClient.invalidateQueries({ queryKey: ['summaries', matchId] });
    });
    const offLoop = socket.on('newLoop', () => {
      // Fresh loop: clear the feed and refetch everything.
      ballsRef.current.clear();
      commentaryRef.current.clear();
      setBalls([]);
      setCommentary(new Map());
      setHasMore(false);
      void queryClient.invalidateQueries({ queryKey: ['match', matchId] });
      void queryClient.invalidateQueries({ queryKey: ['leaderboard', matchId] });
      void queryClient.invalidateQueries({ queryKey: ['summaries', matchId] });
      void loadInitial().catch(() => {});
    });
    const offStatus = socket.on('status', setStatus);
    socket.setGapHandler((since) => void refreshFrom(since));

    const onVisible = () => {
      if (document.visibilityState === 'visible') socket.resync();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      offBall();
      offCommentary();
      offChat();
      offLeaderboard();
      offSummary();
      offLoop();
      offStatus();
      socket.close();
    };
  }, [socket, matchId, queryClient, mergeBalls, refreshFrom]);

  return {
    match: matchQuery.data?.match,
    matchLoading: matchQuery.isLoading,
    matchError: matchQuery.error instanceof Error ? matchQuery.error : null,
    balls,
    commentary,
    status,
    refetchMatch: () => void matchQuery.refetch(),
    refreshFrom,
    hasMore,
    loadingOlder,
    loadOlder,
  };
}

export function useLeaderboard(matchId: string) {
  return useQuery({
    queryKey: ['leaderboard', matchId],
    queryFn: () => api.leaderboard(matchId),
    staleTime: 10_000,
  });
}

export function useChatHistory(matchId: string) {
  return useQuery({
    queryKey: ['chat', matchId],
    queryFn: () => api.chat(matchId),
    staleTime: 30_000,
  });
}

export function useSummaries(matchId: string) {
  return useQuery({
    queryKey: ['summaries', matchId],
    queryFn: () => api.summaries(matchId),
    staleTime: 60_000,
  });
}

export function useMyPredictions(matchId: string, enabled = true) {
  return useQuery({
    queryKey: ['myPredictions', matchId],
    queryFn: () => api.myPredictions(matchId),
    staleTime: 15_000,
    enabled,
  });
}

export type { LeaderboardRow };
