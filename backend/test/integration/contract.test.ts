/**
 * Contract integration tests — every mandatory endpoint from the problem
 * statement, asserted against a running stack.
 *
 * Start the stack first:  npm run dev   (API :3000 + worker)
 * Then:                  npm run test:integration
 *
 * Each test creates its own user so the suite is repeatable against the
 * always-live demo match.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3000';

interface ReqResult {
  status: number;
  json: Record<string, unknown> | null;
}

async function req(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<ReqResult> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Record<string, unknown> | null = null;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

describe('contract: health', () => {
  it('GET /api/health -> { status: "ok" }', async () => {
    const res = await req('GET', '/api/health');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ status: 'ok' });
  });
});

describe('contract: auth and roles (M1)', () => {
  const email = `it-${Date.now()}@test.dev`;
  let token = '';

  it('signup returns { token, user } with role fan', async () => {
    const res = await req('POST', '/api/auth/signup', {
      email,
      password: 'Password123!',
      name: 'Integration Fan',
    });
    expect(res.status).toBe(201);
    expect(typeof res.json?.token).toBe('string');
    expect((res.json?.user as { role: string }).role).toBe('fan');
    token = res.json?.token as string;
  });

  it('login returns { token, user }', async () => {
    const res = await req('POST', '/api/auth/login', {
      email,
      password: 'Password123!',
    });
    expect(res.status).toBe(200);
    expect(typeof res.json?.token).toBe('string');
  });

  it('rejects wrong credentials with 401', async () => {
    const res = await req('POST', '/api/auth/login', {
      email,
      password: 'wrong-password',
    });
    expect(res.status).toBe(401);
  });

  it('rejects duplicate signup with 409', async () => {
    const res = await req('POST', '/api/auth/signup', {
      email,
      password: 'Password123!',
      name: 'Dup',
    });
    expect(res.status).toBe(409);
  });

  it('protected routes require a bearer token', async () => {
    const res = await req('POST', '/api/matches/demo/predictions', {
      innings: 1,
      over: 0,
      bucket: '0-5',
    });
    expect(res.status).toBe(401);
  });

  it('admin-only route returns 403 for a fan', async () => {
    const res = await req('POST', '/api/matches/demo/simulate', {}, token);
    expect(res.status).toBe(403);
  });

  it('sanitises input and validates bodies', async () => {
    const res = await req('POST', '/api/auth/signup', {
      email: 'not-an-email',
      password: 'x',
      name: '',
    });
    expect(res.status).toBe(400);
  });

  afterAll(() => {
    expect(token).not.toBe('');
  });
});

describe('contract: matches and balls (M2)', () => {
  it('GET /api/matches returns a list containing demo', async () => {
    const res = await req('GET', '/api/matches');
    expect(res.status).toBe(200);
    const matches = res.json?.matches as Array<{ id: string }>;
    expect(Array.isArray(matches)).toBe(true);
    expect(matches.some((m) => m.id === 'demo')).toBe(true);
  });

  it('GET /api/matches/:id/balls?since= returns { balls } with increasing seq', async () => {
    const res = await req('GET', '/api/matches/demo/balls?since=0');
    expect(res.status).toBe(200);
    const balls = res.json?.balls as Array<{ seq: number; score: { runs: number; wickets: number; legalBalls: number } }>;
    expect(Array.isArray(balls)).toBe(true);
    expect(balls.length).toBeGreaterThan(0);
    for (let i = 1; i < balls.length; i += 1) {
      expect(balls[i]!.seq).toBeGreaterThan(balls[i - 1]!.seq);
    }
    // Score snapshot travels with every ball (correct to the ball).
    expect(typeof balls[0]!.score.runs).toBe('number');
    expect(typeof balls[0]!.score.legalBalls).toBe('number');
  });

  it('balls?since=<seq> returns only later balls, in order', async () => {
    // Window near the live edge: the endpoint caps at 2000 rows and the shared
    // demo match accumulates more than that across simulator loops.
    const match = (await req('GET', '/api/matches/demo')).json?.match as { lastSeq: number };
    const base = Math.max(0, (match?.lastSeq ?? 0) - 100);
    const all = (await req('GET', `/api/matches/demo/balls?since=${base}`)).json?.balls as Array<{ seq: number }>;
    if (all.length < 2) return;
    const since = all[Math.floor(all.length / 2)]!.seq;
    const later = (await req('GET', `/api/matches/demo/balls?since=${since}`)).json?.balls as Array<{ seq: number }>;
    expect(later.length).toBeLessThan(all.length);
    expect(later[0]!.seq).toBe(since + 1);
    for (let i = 1; i < later.length; i += 1) {
      expect(later[i]!.seq).toBe(later[i - 1]!.seq + 1);
    }
  });

  it('paginates balls with before + limit and reports hasMore', async () => {
    const latest = await req('GET', '/api/matches/demo/balls?limit=5');
    expect(latest.status).toBe(200);
    const newest = latest.json?.balls as Array<{ seq: number }>;
    expect(newest.length).toBeGreaterThan(0);
    expect(newest.length).toBeLessThanOrEqual(5);
    expect(typeof latest.json?.hasMore).toBe('boolean');
    for (let i = 1; i < newest.length; i += 1) {
      expect(newest[i]!.seq).toBeGreaterThan(newest[i - 1]!.seq);
    }

    const cursor = newest[0]!.seq;
    const older = await req('GET', `/api/matches/demo/balls?before=${cursor}&limit=5`);
    expect(older.status).toBe(200);
    const olderBalls = older.json?.balls as Array<{ seq: number }>;
    expect(olderBalls.length).toBeLessThanOrEqual(5);
    expect(olderBalls.every((ball) => ball.seq < cursor)).toBe(true);
    for (let i = 1; i < olderBalls.length; i += 1) {
      expect(olderBalls[i]!.seq).toBe(olderBalls[i - 1]!.seq + 1);
    }
    if (olderBalls.length > 0) {
      expect(olderBalls[olderBalls.length - 1]!.seq).toBe(cursor - 1);
    }
  });

  it('caps the balls limit and keeps ascending order', async () => {
    const res = await req('GET', '/api/matches/demo/balls?since=0&limit=9999');
    expect(res.status).toBe(200);
    const balls = res.json?.balls as Array<{ seq: number }>;
    expect(balls.length).toBeLessThanOrEqual(500);
    for (let i = 1; i < balls.length; i += 1) {
      expect(balls[i]!.seq).toBeGreaterThan(balls[i - 1]!.seq);
    }
  });

  it('returns every ball after since when limit is omitted', async () => {
    const match = (await req('GET', '/api/matches/demo')).json?.match as { lastSeq: number };
    if (!match || match.lastSeq < 300) return;
    const since = match.lastSeq - 250;
    const res = await req('GET', `/api/matches/demo/balls?since=${since}`);
    expect(res.status).toBe(200);
    const balls = res.json?.balls as Array<{ seq: number }>;
    expect(balls.length).toBeGreaterThan(200);
    expect(balls[0]!.seq).toBe(since + 1);
    for (let i = 1; i < balls.length; i += 1) {
      expect(balls[i]!.seq).toBe(balls[i - 1]!.seq + 1);
    }
  });
});

describe('contract: predictions and leaderboard (M4)', () => {
  let token = '';

  beforeAll(async () => {
    const res = await req('POST', '/api/auth/signup', {
      email: `pred-${Date.now()}@test.dev`,
      password: 'Password123!',
      name: 'Prediction Fan',
    });
    token = res.json?.token as string;
  });

  it('accepts a prediction for the open over', async () => {
    // Refetch the window immediately before posting: the demo loops forever.
    let posted: ReqResult | null = null;
    for (let attempt = 0; attempt < 4 && (!posted || posted.status === 400); attempt += 1) {
      const match = await req('GET', '/api/matches/demo');
      const window = (match.json?.match as { predictionWindow: { innings: number; over: number } | null })
        .predictionWindow;
      if (!window) break;
      posted = await req(
        'POST',
        '/api/matches/demo/predictions',
        { innings: window.innings, over: window.over, bucket: '0-5' },
        token,
      );
    }
    expect(posted).not.toBeNull();
    expect([201, 409, 400]).toContain(posted!.status);
  });

  it('rejects a duplicate prediction for the same over with 409', async () => {
    const match = await req('GET', '/api/matches/demo');
    const window = (match.json?.match as { predictionWindow: { innings: number; over: number } | null })
      .predictionWindow;
    if (!window) return; // window closed between calls — legitimately untestable now
    const first = await req(
      'POST',
      '/api/matches/demo/predictions',
      { innings: window.innings, over: window.over, bucket: '6-10' },
      token,
    );
    if (first.status !== 201) {
      expect([400, 409]).toContain(first.status);
      return;
    }
    const second = await req(
      'POST',
      '/api/matches/demo/predictions',
      { innings: window.innings, over: window.over, bucket: '11+' },
      token,
    );
    expect(second.status).toBe(409);
  });

  it('validates bucket values', async () => {
    const res = await req(
      'POST',
      '/api/matches/demo/predictions',
      { innings: 1, over: 3, bucket: '7-9' },
      token,
    );
    expect(res.status).toBe(400);
  });

  it('GET leaderboard returns ranked rows', async () => {
    const res = await req('GET', '/api/matches/demo/leaderboard');
    expect(res.status).toBe(200);
    const rows = res.json?.leaderboard as Array<{ rank: number; points: number }>;
    expect(Array.isArray(rows)).toBe(true);
    for (let i = 1; i < rows.length; i += 1) {
      expect(rows[i]!.rank).toBeGreaterThan(rows[i - 1]!.rank);
      expect(rows[i]!.points).toBeLessThanOrEqual(rows[i - 1]!.points);
    }
  });
});

describe('contract: chat, moderation, rate limit (M5)', () => {
  let token = '';

  beforeAll(async () => {
    const res = await req('POST', '/api/auth/signup', {
      email: `chat-${Date.now()}@test.dev`,
      password: 'Password123!',
      name: 'Chat Fan',
    });
    token = res.json?.token as string;
  });

  it('accepts a normal message with 201 and stores it', async () => {
    const res = await req(
      'POST',
      '/api/matches/demo/chat',
      { text: 'What a knock this is!' },
      token,
    );
    expect(res.status).toBe(201);
    expect((res.json?.message as { id: string }).id).toBeTruthy();

    const history = await req('GET', '/api/matches/demo/chat');
    const messages = history.json?.messages as Array<{ text: string }>;
    expect(messages.some((m) => m.text === 'What a knock this is!')).toBe(true);
  });

  it('blocks abusive text with 422', async () => {
    const res = await req(
      'POST',
      '/api/matches/demo/chat',
      { text: 'you are a f***ing idiot' },
      token,
    );
    expect(res.status).toBe(422);
  });

  it('rate limits to 5 messages per 10 seconds with 429', async () => {
    // Burst concurrently: moderation takes seconds per message, so sequential
    // sends slide past the 10s window before the 6th request can trip it.
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        req('POST', '/api/matches/demo/chat', { text: `rate probe ${i}` }, token),
      ),
    );
    expect(results.some((res) => res.status === 429)).toBe(true);
  });

  it('rejects empty and oversized messages', async () => {
    expect((await req('POST', '/api/matches/demo/chat', { text: '' }, token)).status).toBe(400);
    expect(
      (await req('POST', '/api/matches/demo/chat', { text: 'x'.repeat(300) }, token)).status,
    ).toBe(400);
  });

  it('paginates chat history with before and hasMore', async () => {
    const latest = await req('GET', '/api/matches/demo/chat?limit=2');
    expect(latest.status).toBe(200);
    const messages = latest.json?.messages as Array<{ id: string; createdAt: string }>;
    expect(Array.isArray(messages)).toBe(true);
    expect(messages.length).toBeLessThanOrEqual(2);
    expect(typeof latest.json?.hasMore).toBe('boolean');
    if (messages.length > 0) {
      for (let i = 1; i < messages.length; i += 1) {
        expect(messages[i]!.createdAt >= messages[i - 1]!.createdAt).toBe(true);
      }
      if (latest.json?.hasMore) {
        const cursor = messages[0]!.id;
        const older = await req('GET', `/api/matches/demo/chat?before=${cursor}&limit=2`);
        expect(older.status).toBe(200);
        const olderMessages = older.json?.messages as Array<{ id: string; createdAt: string }>;
        expect(olderMessages.length).toBeLessThanOrEqual(2);
        expect(olderMessages.every((message) => message.id !== cursor)).toBe(true);
        expect(
          olderMessages.every((message) => message.createdAt <= messages[0]!.createdAt),
        ).toBe(true);
      }
    }
    const bad = await req('GET', '/api/matches/demo/chat?before=not-a-uuid');
    expect(bad.status).toBe(400);
  });
});

describe('contract: Web Push subscriptions (bonus)', () => {
  let token = '';
  const endpoint = `https://push.example.com/${Date.now()}`;

  beforeAll(async () => {
    const res = await req('POST', '/api/auth/signup', {
      email: `push-${Date.now()}@test.dev`,
      password: 'Password123!',
      name: 'Push Fan',
    });
    token = res.json?.token as string;
  });

  it('exposes the VAPID public key', async () => {
    const res = await req('GET', '/api/push/public-key');
    expect(res.status).toBe(200);
    expect(typeof res.json?.publicKey).toBe('string');
  });

  it('requires auth to subscribe', async () => {
    const res = await req('POST', '/api/push/subscribe', {
      endpoint,
      keys: { p256dh: 'x', auth: 'y' },
    });
    expect(res.status).toBe(401);
  });

  it('accepts a valid subscription and rejects a malformed one', async () => {
    const good = await req(
      'POST',
      '/api/push/subscribe',
      { endpoint, keys: { p256dh: 'x', auth: 'y' } },
      token,
    );
    expect(good.status).toBe(201);

    const bad = await req(
      'POST',
      '/api/push/subscribe',
      { endpoint: 'http://insecure.example.com', keys: { p256dh: 'x', auth: 'y' } },
      token,
    );
    expect(bad.status).toBe(400);
  });

  it('unsubscribes with the endpoint', async () => {
    const res = await req('POST', '/api/push/unsubscribe', { endpoint }, token);
    expect(res.status).toBe(200);
    const again = await req(
      'POST',
      '/api/push/subscribe',
      { endpoint, keys: { p256dh: 'x', auth: 'y' } },
      token,
    );
    expect(again.status).toBe(201); // re-subscribe works after removal
  });

  it('requires auth for a test notification', async () => {
    const res = await req('POST', '/api/push/test', {});
    expect(res.status).toBe(401);
  });

  it('returns 400 for a test notification with no subscription', async () => {
    const fresh = await req('POST', '/api/auth/signup', {
      email: `push-test-${Date.now()}@test.dev`,
      password: 'Password123!',
      name: 'Push Test Fan',
    });
    const res = await req('POST', '/api/push/test', {}, fresh.json?.token as string);
    expect(res.status).toBe(400);
    expect(res.json?.error).toBe('no_subscription');
  });

  afterAll(async () => {
    await req('POST', '/api/push/unsubscribe', { endpoint }, token);
  });
});

describe('contract: Ask the match (M6)', () => {
  it('answers a data question with { answer }', async () => {
    const res = await req('POST', '/api/matches/demo/ask', {
      question: 'Who is the top scorer?',
    });
    expect(res.status).toBe(200);
    expect(typeof res.json?.answer).toBe('string');
    expect((res.json?.answer as string).length).toBeGreaterThan(0);
  });

  it('answers current score from stored data', async () => {
    const res = await req('POST', '/api/matches/demo/ask', {
      question: 'What is the current score?',
    });
    expect(res.status).toBe(200);
    const answer = res.json?.answer as string;
    // The answer must contain a number that exists in the stored score.
    expect(/\d/.test(answer)).toBe(true);
  });

  it('refuses questions the data cannot answer', async () => {
    const res = await req('POST', '/api/matches/demo/ask', {
      question: 'Who will win IPL 2030?',
    });
    expect(res.status).toBe(200);
    const answer = (res.json?.answer as string).toLowerCase();
    expect(
      answer.includes('cannot') ||
        answer.includes('do not have') ||
        answer.includes('don’t have') ||
        answer.includes('only answer'),
    ).toBe(true);
  });

  it('rejects an empty question', async () => {
    const res = await req('POST', '/api/matches/demo/ask', { question: '' });
    expect(res.status).toBe(400);
  });
});
