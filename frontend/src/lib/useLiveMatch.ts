import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { MatchSocket, type SocketStatus } from './socket';
import type { BallEvent, ChatMessage, LeaderboardRow, Match } from './types';

const MAX_FEED = 300;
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
    const trimmed = sorted.length > MAX_FEED ? sorted.slice(sorted.length - MAX_FEED) : sorted;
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
        const { balls: missed } = await api.balls(matchId, since);
        mergeBalls(missed);
      } catch {
        // The socket keeps retrying; next event or refetch will reconcile.
      }
    },
    [matchId, mergeBalls],
  );

  const socket = useMemo(() => new MatchSocket(matchId), [matchId]);

  useEffect(() => {
    // Initial window at the live edge (also populates the seq baseline for
    // the socket, so it only replays what arrives while we connect).
    let cancelled = false;
    void (async () => {
      try {
        const { match } = await api.match(matchId);
        if (cancelled) return;
        const since = Math.max(0, match.lastSeq - MAX_FEED);
        const { balls: initial } = await api.balls(matchId, since);
        if (cancelled) return;
        mergeBalls(initial);
        const highest = initial.length > 0 ? initial[initial.length - 1]!.seq : match.lastSeq;
        socket.setSeq(highest);
      } catch {
        if (cancelled) return;
      }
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
      queryClient.setQueryData<{ messages: ChatMessage[] }>(['chat', matchId], (prev) => {
        if (!prev) return prev;
        if (prev.messages.some((m) => m.id === message.id)) return prev;
        return { messages: [...prev.messages, message] };
      });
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
      void queryClient.invalidateQueries({ queryKey: ['match', matchId] });
      void queryClient.invalidateQueries({ queryKey: ['leaderboard', matchId] });
      void queryClient.invalidateQueries({ queryKey: ['summaries', matchId] });
      void refreshFrom(0);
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

export function useMyPredictions(matchId: string) {
  return useQuery({
    queryKey: ['myPredictions', matchId],
    queryFn: () => api.myPredictions(matchId),
    staleTime: 15_000,
  });
}

export type { LeaderboardRow };
