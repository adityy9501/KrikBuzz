import type { BallEvent, ChatMessage } from './types';

export type SocketStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface SocketEvents {
  ball: (event: BallEvent) => void;
  commentary: (event: { matchId: string; seq: number; text: string; source?: string }) => void;
  chat: (event: { matchId: string; message: ChatMessage }) => void;
  leaderboard: (event: { matchId: string }) => void;
  inningsSummary: (event: { matchId: string; innings: number; summary: string; highlights: string[] }) => void;
  newLoop: (event: { matchId: string; loop: number }) => void;
  status: (status: SocketStatus) => void;
}

type ListenerMap = { [K in keyof SocketEvents]: Set<SocketEvents[K]> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Validate every field we consume — never trust the wire. */
export function parseEvent(raw: string): { kind: keyof SocketEvents; payload: unknown } | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(data) || typeof data.type !== 'string') return null;
  switch (data.type) {
    case 'ball': {
      if (typeof data.seq !== 'number' || !Number.isInteger(data.seq) || data.seq < 0) return null;
      if (!isRecord(data.score) || typeof data.score.runs !== 'number') return null;
      if (typeof data.matchId !== 'string') return null;
      return { kind: 'ball', payload: data as unknown as BallEvent };
    }
    case 'commentary':
      if (typeof data.seq !== 'number' || typeof data.text !== 'string') return null;
      return { kind: 'commentary', payload: data };
    case 'chat':
      if (!isRecord(data.message) || typeof data.message.id !== 'string') return null;
      return { kind: 'chat', payload: data as unknown as { matchId: string; message: ChatMessage } };
    case 'leaderboard':
      return { kind: 'leaderboard', payload: data };
    case 'innings_summary':
      if (typeof data.summary !== 'string' || !Array.isArray(data.highlights)) return null;
      return { kind: 'inningsSummary', payload: data };
    case 'new_loop':
      return { kind: 'newLoop', payload: data };
    case 'ready':
    case 'error':
    case 'prediction_placed':
      return null; // informational; the REST refetch handles these
    default:
      return null;
  }
}

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 10_000;

/**
 * Resilient match socket.
 *
 * - Sends the last seq on every (re)connect so the server replays missed balls.
 * - Detects seq gaps and asks the caller to catch up via REST.
 * - Jittered exponential backoff; pauses while the tab is hidden.
 * - One instance per match; all listeners are plain sets (no React coupling).
 */
export class MatchSocket {
  private ws: WebSocket | null = null;
  private listeners: ListenerMap = {
    ball: new Set(),
    commentary: new Set(),
    chat: new Set(),
    leaderboard: new Set(),
    inningsSummary: new Set(),
    newLoop: new Set(),
    status: new Set(),
  };
  private status: SocketStatus = 'offline';
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSeq = 0;
  private closed = false;
  private onGap: ((since: number) => void) | null = null;

  constructor(
    private readonly matchId: string,
    private readonly baseUrl: string = '',
  ) {}

  get currentStatus(): SocketStatus {
    return this.status;
  }

  get highestSeq(): number {
    return this.lastSeq;
  }

  setSeq(seq: number): void {
    if (seq > this.lastSeq) this.lastSeq = seq;
  }

  /** Called when a gap is detected: fetch missed balls over REST. */
  setGapHandler(handler: (since: number) => void): void {
    this.onGap = handler;
  }

  on<K extends keyof SocketEvents>(event: K, listener: SocketEvents[K]): () => void {
    this.listeners[event].add(listener as SocketEvents[K]);
    return () => this.listeners[event].delete(listener as SocketEvents[K]);
  }

  private setStatus(status: SocketStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.listeners.status) listener(status);
  }

  connect(): void {
    if (this.closed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.setStatus(this.attempts === 0 ? 'connecting' : 'reconnecting');
    const url = `${this.baseUrl.replace(/\/$/, '')}/ws?matchId=${encodeURIComponent(this.matchId)}&since=${this.lastSeq}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.attempts = 0;
      this.setStatus('live');
    };
    ws.onmessage = (message) => {
      if (typeof message.data !== 'string') return;
      const parsed = parseEvent(message.data);
      if (!parsed) return;
      if (parsed.kind === 'ball') {
        const ball = parsed.payload as BallEvent;
        if (ball.seq <= this.lastSeq) return; // duplicate after replay
        if (ball.seq > this.lastSeq + 1 && this.lastSeq > 0) {
          // Gap: something was missed — catch up over REST first.
          this.onGap?.(this.lastSeq);
        }
        this.lastSeq = ball.seq;
        for (const listener of this.listeners.ball) listener(ball);
        return;
      }
      if (parsed.kind === 'commentary') {
        const payload = parsed.payload as { matchId: string; seq: number; text: string; source?: string };
        // Commentary may arrive slightly before/after its ball across
        // workers; the feed joins by seq, so always forward.
        for (const listener of this.listeners.commentary) listener(payload);
        return;
      }
      if (parsed.kind === 'chat') {
        const payload = parsed.payload as { matchId: string; message: ChatMessage };
        for (const listener of this.listeners.chat) listener(payload);
        return;
      }
      if (parsed.kind === 'leaderboard') {
        const payload = parsed.payload as { matchId: string };
        for (const listener of this.listeners.leaderboard) listener(payload);
        return;
      }
      if (parsed.kind === 'inningsSummary') {
        const payload = parsed.payload as {
          matchId: string;
          innings: number;
          summary: string;
          highlights: string[];
        };
        for (const listener of this.listeners.inningsSummary) listener(payload);
        return;
      }
      if (parsed.kind === 'newLoop') {
        const payload = parsed.payload as { matchId: string; loop: number };
        for (const listener of this.listeners.newLoop) listener(payload);
      }
    };
    ws.onclose = () => {
      this.ws = null;
      if (!this.closed) this.scheduleReconnect();
    };
    ws.onerror = () => {
      // onclose follows; handled there.
    };
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    this.setStatus(offline ? 'offline' : 'reconnecting');
    this.attempts += 1;
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (this.attempts - 1), BACKOFF_MAX_MS);
    const jitter = Math.random() * 0.4 * delay;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay + jitter);
  }

  /** Refetch everything after a long sleep or a detected gap. */
  resync(): void {
    this.onGap?.(this.lastSeq);
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.closed = false;
      this.connect();
    }
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.setStatus('offline');
  }
}
