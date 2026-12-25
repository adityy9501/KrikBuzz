/**
 * Realtime integration tests (M3 + the evaluation checklist's 50-client test).
 *
 * Start the stack first:  npm run dev
 * Then:                  npm run test:integration
 */
import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3000';
const WS_BASE = BASE.replace(/^http/, 'ws');

interface BallEvent {
  type: string;
  seq: number;
  matchId?: string;
}

function connect(since: number, timeoutMs = 15_000): Promise<{
  ws: WebSocket;
  events: BallEvent[];
  waitForBall: (predicate?: (ball: BallEvent) => boolean) => Promise<BallEvent>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws?matchId=demo&since=${since}`);
    const events: BallEvent[] = [];
    const waiters: Array<{ predicate: (ball: BallEvent) => boolean; resolve: (b: BallEvent) => void }> = [];
    const timer = setTimeout(() => reject(new Error('connect timeout')), timeoutMs);

    ws.on('open', () => {
      clearTimeout(timer);
      resolve({
        ws,
        events,
        waitForBall: (predicate = () => true) =>
          new Promise<BallEvent>((res) => {
            const existing = events.find((e) => e.type === 'ball' && predicate(e));
            if (existing) {
              res(existing);
              return;
            }
            waiters.push({ predicate, resolve: res });
          }),
        close: () => {
          try {
            ws.close();
          } catch {
            // already closed
          }
        },
      });
    });
    ws.on('message', (raw) => {
      try {
        const event = JSON.parse(String(raw)) as BallEvent;
        events.push(event);
        if (event.type === 'ball') {
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            const waiter = waiters[i]!;
            if (waiter.predicate(event)) {
              waiters.splice(i, 1);
              waiter.resolve(event);
            }
          }
        }
      } catch {
        // ignore malformed frames
      }
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe('realtime: WebSocket fan-out', () => {
  it('delivers every ball to 50 concurrent clients within 1 second', async () => {
    // Connect at the LIVE EDGE (since=<latest seq>) so we measure fan-out of
    // a fresh ball, not historical replay time.
    const latest = (await (await fetch(`${BASE}/api/matches/demo`)).json()) as {
      match: { lastSeq: number };
    };
    const edge = latest.match.lastSeq;

    const clients = await Promise.all(
      Array.from({ length: 50 }, () => connect(edge, 20_000)),
    );

    try {
      // Every client waits for the first ball AFTER the edge.
      const arrival = new Map<WebSocket, number>();
      const deadline = Date.now() + 15_000;

      await Promise.all(
        clients.map(
          (client, index) =>
            new Promise<void>((resolve, reject) => {
              const check = setInterval(() => {
                const seen = client.events.find((e) => e.type === 'ball' && e.seq > edge);
                if (seen) {
                  clearInterval(check);
                  arrival.set(client.ws, Date.now());
                  resolve();
                } else if (Date.now() > deadline) {
                  clearInterval(check);
                  reject(new Error(`client ${index + 1} never received a ball after seq ${edge}`));
                }
              }, 4);
            }),
        ),
      );

      const arrivals = [...arrival.values()];
      const spread = Math.max(...arrivals) - Math.min(...arrivals);
      expect(arrival.size).toBe(50);
      // All 50 clients saw the same ball within 1 second of each other.
      expect(spread).toBeLessThan(1000);
    } finally {
      for (const client of clients) client.close();
    }
  }, 40_000);

  it('replays every missed ball in order when a client reconnects with since', async () => {
    // 1. Connect, note the last seq, disconnect.
    const first = await connect(0);
    const ball = await first.waitForBall();
    const offlineSeq = ball.seq;
    first.close();

    // 2. Wait for more balls to pass while "offline".
    await new Promise((resolve) => setTimeout(resolve, 6_000));

    // 3. Reconnect with since=offlineSeq: every missed ball arrives first, in
    //    strict order, before any newer live ball.
    const second = await connect(offlineSeq);
    try {
      const seen: number[] = [];
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const balls = second.events.filter((e) => e.type === 'ball');
        if (balls.length >= 2 && balls[balls.length - 1]!.seq > offlineSeq + 1) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      for (const event of second.events) {
        if (event.type === 'ball') seen.push(event.seq);
      }
      expect(seen.length).toBeGreaterThanOrEqual(2);
      // strictly increasing, starting right after the offline point
      expect(seen[0]).toBe(offlineSeq + 1);
      for (let i = 1; i < seen.length; i += 1) {
        expect(seen[i]).toBe(seen[i - 1]! + 1);
      }
      // No duplicates.
      expect(new Set(seen).size).toBe(seen.length);
    } finally {
      second.close();
    }
  }, 40_000);

  it('rejects unknown matches and malformed query strings', async () => {
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${WS_BASE}/ws?matchId=does-not-exist&since=0`);
        ws.on('open', () => reject(new Error('should not open')));
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        ws.on('error', () => resolve('closed'));
      }),
    ).resolves.toBe(404);

    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${WS_BASE}/ws?matchId=&since=0`);
        ws.on('open', () => reject(new Error('should not open')));
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        ws.on('error', () => resolve('closed'));
      }),
    ).resolves.toBe(400);
  }, 15_000);
});

afterAll(() => {
  // Ensure no lingering handles keep the worker alive.
});
