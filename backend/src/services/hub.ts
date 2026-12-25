import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type Redis from 'ioredis';
import type pg from 'pg';
import { channelFor } from '../redis.js';

const HEARTBEAT_MS = 25_000;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

interface Client {
  ws: WebSocket;
  matchId: string;
  lastSeq: number;
  state: 'replaying' | 'live' | 'closed';
  buffer: unknown[];
  queue: string[];
  flushing: boolean;
}

interface Hub {
  matchId: string;
  clients: Set<Client>;
  unsubscribe: (() => void) | null;
  detach: (() => void) | null;
  ready: Promise<unknown> | null;
  /** Highest ball seq this hub has seen live (or replayed). */
  lastSeq: number | null;
  /** In-flight first replay on a cold hub; later connections wait for it. */
  coldStart: Promise<void> | null;
  /**
   * Recent ball events (seq-ordered, capped) kept in memory so connection
   * storms near the live edge replay with zero extra DB queries.
   */
  recentBalls: Map<number, Record<string, unknown>>;
}

const RECENT_BALLS_CAP = 500;

export interface HubStats {
  connections: number;
  matches: number;
  replaying: number;
}

/**
 * Raw WebSocket hub at /ws?matchId=<id>&since=<seq>.
 *
 * Per connection: subscribe to the match channel FIRST (buffering live
 * events), then query every ball after `since`, send them in order, flush the
 * buffer with seq-dedupe, then switch to live. Subscribe-before-query is what
 * closes the race where a ball commits between replay and live.
 */
export class MatchHub {
  private readonly hubs = new Map<string, Hub>();
  private readonly matchProbe = new Map<string, { known: boolean; expires: number }>();
  private readonly wss: WebSocketServer;
  private readonly stats = { connections: 0, replaying: 0 };

  constructor(
    private readonly server: HttpServer,
    private readonly redis: Redis,
    private readonly subscriber: Redis,
    private readonly pool: pg.Pool,
    private readonly prefix: string,
    private readonly isKnownMatch: (matchId: string) => Promise<boolean>,
  ) {
    this.wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') return;
      const matchId = url.searchParams.get('matchId');
      const sinceRaw = url.searchParams.get('since');
      if (!matchId || !/^[a-z0-9-]{1,64}$/i.test(matchId)) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }
      const since = sinceRaw ? Math.max(0, Number.parseInt(sinceRaw, 10) || 0) : 0;
      void (async () => {
        // Cache probes briefly: connection storms must not become database
        // storms, and a failed probe must never crash the process.
        const cached = this.matchProbe.get(matchId);
        const known =
          cached !== undefined && cached.expires > Date.now()
            ? cached.known
            : await this.isKnownMatch(matchId).catch(() => false);
        this.matchProbe.set(matchId, { known, expires: Date.now() + 5_000 });
        if (!known) {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          this.onConnection(ws, matchId, since);
        });
      })().catch(() => {
        try {
          socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
          socket.destroy();
        } catch {
          // socket already gone
        }
      });
    });

    this.heartbeat = setInterval(() => this.pingAll(), HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  private readonly heartbeat: ReturnType<typeof setInterval>;

  statsSnapshot(): HubStats {
    let replaying = 0;
    for (const hub of this.hubs.values()) {
      for (const client of hub.clients) if (client.state === 'replaying') replaying += 1;
    }
    return { connections: this.stats.connections, matches: this.hubs.size, replaying };
  }

  private async onConnection(ws: WebSocket, matchId: string, since: number): Promise<void> {
    const client: Client = {
      ws,
      matchId,
      lastSeq: since,
      state: 'replaying',
      buffer: [],
      queue: [],
      flushing: false,
    };
    this.stats.connections += 1;
    this.stats.replaying += 1;

    ws.on('close', () => this.removeClient(client));
    ws.on('error', () => this.removeClient(client));
    ws.on('pong', () => {
      (client.ws as WebSocket & { isAlive?: boolean }).isAlive = true;
    });
    (client.ws as WebSocket & { isAlive?: boolean }).isAlive = true;

    // 1. Subscribe FIRST (and await it) so nothing can commit unseen between
    // replay and live: a ball published before the query snapshot is in the
    // replay set; one published after is buffered by this subscription.
    const hub = this.getOrCreateHub(matchId);
    hub.clients.add(client);
    if (!hub.ready) {
      // First subscriber on this hub: register the Redis handler BEFORE
      // subscribing so no event can slip between SUBSCRIBE and the listener.
      const channel = channelFor(this.prefix, `match:${matchId}`);
      const handler = (msgChannel: string, raw: string) => {
        if (msgChannel === channel) this.onChannelMessage(matchId, raw);
      };
      this.subscriber.on('message', handler);
      hub.detach = () => this.subscriber.off('message', handler);
      hub.ready = this.subscriber.subscribe(channel).catch((error) => {
        console.error(
          JSON.stringify({ level: 'error', msg: 'subscribe failed', matchId, error: String(error) }),
        );
        throw error;
      });
      hub.unsubscribe = () => {
        this.subscriber.unsubscribe(channel).catch(() => {});
      };
    }
    try {
      await hub.ready;
    } catch {
      this.enqueue(client, { type: 'error', code: 'subscribe_failed', message: 'Realtime unavailable' });
      this.removeClient(client);
      try {
        client.ws.close(1013, 'realtime unavailable');
      } catch {
        // already closed
      }
      return;
    }

    try {
      // 2. Replay every missed ball in order. Skip the DB round-trip when the
      // client is already at the live edge we have observed: the subscription
      // was set up first, so anything committed-but-not-yet-relayed still
      // arrives live (in order) — a connection storm with since=lastSeq then
      // costs zero database work instead of queueing 50 replay queries
      // behind a small pool while live balls wait in the buffer.
      if (hub.lastSeq === null) {
        if (hub.coldStart) {
          // A cold hub only needs ONE query to learn its edge; the rest wait.
          await hub.coldStart;
        } else {
          let release!: () => void;
          hub.coldStart = new Promise<void>((resolve) => {
            release = resolve;
          });
          try {
            await this.replayFrom(client, hub, matchId, since);
          } finally {
            hub.coldStart = null;
            release();
          }
        }
      }
      const atEdge = hub.lastSeq !== null && since >= hub.lastSeq;
      if (!atEdge) {
        // Warm hub near the edge: serve from the in-memory ring (no DB query
        // per connection). Fall back to Postgres for older gaps/cold hubs.
        const servedFromRing = this.replayFromRing(hub, client, since);
        if (!servedFromRing) {
          await this.replayFrom(client, hub, matchId, since);
        }
      }
      // 3. Flush anything that arrived while we were querying.
      const buffered = [...client.buffer].sort(
        (a, b) => Number((a as { seq?: number }).seq ?? 0) - Number((b as { seq?: number }).seq ?? 0),
      );
      client.buffer = [];
      for (const event of buffered) this.enqueue(client, event);
      client.state = 'live';
      this.stats.replaying -= 1;
      this.enqueue(client, { type: 'ready', matchId, fromSeq: client.lastSeq });
      void this.drain(client);
    } catch (error) {
      this.enqueue(client, { type: 'error', code: 'replay_failed', message: 'Replay failed' });
      client.state = 'live';
      this.stats.replaying -= 1;
      console.error(JSON.stringify({ level: 'error', msg: 'replay failed', matchId, error: String(error) }));
    }
  }

  private async replayFrom(
    client: Client,
    hub: Hub,
    matchId: string,
    since: number,
  ): Promise<void> {
    const rows = await this.pool.query(
      `SELECT o.event || CASE
                WHEN b.seq IS NOT NULL
                  THEN jsonb_build_object('commentary', b.commentary, 'commentarySource', b.commentary_source)
                ELSE '{}'::jsonb
              END AS event
         FROM outbox o
         LEFT JOIN balls b ON b.match_id = $3 AND b.seq = (o.event->>'seq')::bigint
        WHERE o.channel = $1 AND o.published_at IS NOT NULL
          AND (o.event->>'seq') IS NOT NULL AND (o.event->>'seq')::bigint > $2
        ORDER BY (o.event->>'seq')::bigint ASC
        LIMIT 5000`,
      [`match:${matchId}`, since, matchId],
    );
    for (const row of rows.rows) {
      if (client.state === 'closed') return;
      const event = row.event as Record<string, unknown>;
      this.rememberBall(hub, event);
      this.enqueue(client, event);
      const replayedSeq = Number((row.event as { seq?: number }).seq);
      if (Number.isFinite(replayedSeq)) {
        hub.lastSeq = Math.max(hub.lastSeq ?? 0, replayedSeq);
      }
    }
    // No missed balls: the client's since is the edge we now know about.
    if (hub.lastSeq === null) hub.lastSeq = since;
  }

  /** Cache live/replayed ball events in the bounded in-memory ring. */
  private rememberBall(hub: Hub, event: Record<string, unknown>): void {
    const seq = Number(event.seq);
    if (!Number.isFinite(seq)) return;
    if (event.type === 'ball') {
      hub.recentBalls.set(seq, event);
      if (hub.recentBalls.size > RECENT_BALLS_CAP) {
        const oldest = hub.recentBalls.keys().next().value;
        if (oldest !== undefined) hub.recentBalls.delete(oldest);
      }
      return;
    }
    if (event.type === 'commentary') {
      // Attach the line to its ball so replayed balls stay AI-enriched.
      const ball = hub.recentBalls.get(seq);
      if (ball) {
        ball.commentary = event.text;
        ball.commentarySource = event.source ?? null;
      }
    }
  }

  /**
   * Replay missed balls from the in-memory ring when it covers the whole gap
   * (since+1..hub.lastSeq). Returns false to fall back to Postgres.
   */
  private replayFromRing(hub: Hub, client: Client, since: number): boolean {
    if (hub.lastSeq === null || since >= hub.lastSeq) return false;
    const first = hub.recentBalls.keys().next().value;
    if (first === undefined || first > since + 1) return false;
    const missed: Record<string, unknown>[] = [];
    for (const [seq, event] of hub.recentBalls) {
      if (seq > since) missed.push(event);
    }
    if (missed.length === 0) return false;
    missed.sort((a, b) => Number(a.seq) - Number(b.seq));
    const lastMissedSeq = Number(missed[missed.length - 1]!.seq);
    if (lastMissedSeq < hub.lastSeq) return false;
    for (const event of missed) {
      if (client.state === 'closed') return true;
      this.enqueue(client, event);
    }
    return true;
  }

  private getOrCreateHub(matchId: string): Hub {
    let hub = this.hubs.get(matchId);
    if (!hub) {
      hub = {
        matchId,
        clients: new Set(),
        unsubscribe: null,
        detach: null,
        ready: null,
        lastSeq: null,
        coldStart: null,
        recentBalls: new Map(),
      };
      this.hubs.set(matchId, hub);
    }
    return hub;
  }

  private onChannelMessage(matchId: string, raw: string): void {
    const hub = this.hubs.get(matchId);
    if (!hub) return;
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if ((event as { type?: string }).type === 'ball') {
      const seq = Number((event as { seq?: number }).seq);
      if (Number.isFinite(seq)) hub.lastSeq = Math.max(hub.lastSeq ?? 0, seq);
    }
    if (event && typeof event === 'object') {
      this.rememberBall(hub, event as Record<string, unknown>);
    }
    for (const client of hub.clients) {
      if (client.state === 'replaying') {
        if (client.buffer.length < 5000) client.buffer.push(event);
      } else {
        this.enqueue(client, event);
      }
    }
  }

  private enqueue(client: Client, event: unknown): void {
    // Only ball events advance the delivery cursor. Commentary events reuse
    // their ball's seq and must pass through (they arrive after the ball).
    if ((event as { type?: string }).type === 'ball') {
      const seq = Number((event as { seq?: number }).seq ?? NaN);
      if (!Number.isNaN(seq)) {
        if (seq <= client.lastSeq) return; // at-least-once delivery: drop duplicates
        client.lastSeq = seq;
      }
    }
    client.queue.push(JSON.stringify(event));
    void this.drain(client);
  }

  private async drain(client: Client): Promise<void> {
    if (client.flushing) return;
    client.flushing = true;
    try {
      while (client.queue.length > 0 && client.ws.readyState === WebSocket.OPEN) {
        if (client.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
          // Slow consumer: drop the socket; it reconnects with its last seq
          // and replays from Postgres. Better than unbounded memory growth.
          client.ws.close(1013, 'slow consumer');
          return;
        }
        const frame = client.queue.shift();
        if (frame === undefined) break;
        await new Promise<void>((resolve) => {
          client.ws.send(frame, () => resolve());
        });
      }
    } finally {
      client.flushing = false;
    }
  }

  private removeClient(client: Client): void {
    if (client.state === 'closed') return;
    if (client.state === 'replaying') this.stats.replaying -= 1;
    client.state = 'closed';
    this.stats.connections -= 1;
    client.buffer = [];
    client.queue = [];
    const hub = this.hubs.get(client.matchId);
    if (!hub) return;
    hub.clients.delete(client);
    if (hub.clients.size === 0) {
      hub.unsubscribe?.();
      hub.detach?.();
      this.hubs.delete(client.matchId);
    }
  }

  private pingAll(): void {
    for (const hub of this.hubs.values()) {
      for (const client of hub.clients) {
        const ws = client.ws as WebSocket & { isAlive?: boolean };
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          // terminate on next tick
        }
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    for (const hub of this.hubs.values()) {
      hub.unsubscribe?.();
      hub.detach?.();
      for (const client of hub.clients) client.ws.close(1001, 'server shutting down');
    }
    this.hubs.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
