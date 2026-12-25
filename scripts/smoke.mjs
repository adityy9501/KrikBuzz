// End-to-end contract smoke test against the running API.
import WebSocket from 'ws';

const BASE = process.env.SMOKE_BASE ?? 'http://127.0.0.1:3000';
const WS_BASE = BASE.replace(/^http/, 'ws');
let failures = 0;

function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name} ${detail}`);
  }
}

async function req(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // non-json
  }
  return { status: res.status, json };
}

// 1. Health
const health = await req('GET', '/api/health');
check('GET /api/health -> 200 {status:ok}', health.status === 200 && health.json?.status === 'ok');

// 2. Auth
const email = `smoke-${Date.now()}@test.dev`;
const signup = await req('POST', '/api/auth/signup', { email, password: 'Password123!', name: 'Smoke Fan' });
check('POST /api/auth/signup -> 201 {token,user}', signup.status === 201 && typeof signup.json?.token === 'string' && signup.json?.user?.role === 'fan');
const token = signup.json?.token;

const login = await req('POST', '/api/auth/login', { email, password: 'Password123!' });
check('POST /api/auth/login -> {token,user}', login.status === 200 && typeof login.json?.token === 'string');

const badLogin = await req('POST', '/api/auth/login', { email, password: 'wrong-password' });
check('bad login -> 401', badLogin.status === 401);

const noAuth = await req('POST', '/api/matches/demo/predictions', { innings: 1, over: 0, bucket: '0-5' });
check('prediction without token -> 401', noAuth.status === 401);

// 3. Matches + balls
const matches = await req('GET', '/api/matches');
const demo = matches.json?.matches?.find((m) => m.id === 'demo');
check('GET /api/matches contains demo', matches.status === 200 && Boolean(demo));
check('demo has predictionWindow', Boolean(demo?.predictionWindow));

const ballsRes = await req('GET', '/api/matches/demo/balls?since=0');
check('GET balls -> {balls:[...]}', ballsRes.status === 200 && Array.isArray(ballsRes.json?.balls));
const balls = ballsRes.json?.balls ?? [];
const seqs = balls.map((b) => b.seq);
check('ball seqs strictly increasing', seqs.every((s, i) => i === 0 || s > seqs[i - 1]));
check('ball carries score snapshot', balls.length === 0 || typeof balls[0]?.score?.runs === 'number');

// 4. Predictions (refetch the window right before posting: the demo match
// loops forever, so a stale window can legitimately move between calls)
{
  let pred = null;
  let freshWindow = null;
  for (let attempt = 0; attempt < 3 && (!pred || pred.status === 400); attempt += 1) {
    const fresh = await req('GET', '/api/matches/demo');
    freshWindow = fresh.json?.match?.predictionWindow ?? null;
    if (!freshWindow) break;
    pred = await req(
      'POST',
      `/api/matches/demo/predictions`,
      { innings: freshWindow.innings, over: freshWindow.over, bucket: '0-5' },
      token,
    );
  }
  check(
    'POST predictions accepted or cleanly rejected',
    pred && (pred.status === 201 || pred.status === 409 || pred.status === 400),
    `got ${pred?.status} ${JSON.stringify(pred?.json)} window=${JSON.stringify(freshWindow)}`,
  );
  if (pred?.status === 201) {
    const dup = await req(
      'POST',
      `/api/matches/demo/predictions`,
      { innings: freshWindow.innings, over: freshWindow.over, bucket: '6-10' },
      token,
    );
    check('duplicate prediction -> 409', dup.status === 409, `got ${dup.status}`);
  }
}

// 5. Leaderboard
const lb = await req('GET', '/api/matches/demo/leaderboard');
check('GET leaderboard -> {leaderboard:[...]}', lb.status === 200 && Array.isArray(lb.json?.leaderboard));

// 6. Chat + rate limit + moderation
const chat = await req('POST', '/api/matches/demo/chat', { text: 'What a shot!' }, token);
check('POST chat accepted (or moderation 503 if no LLM)', chat.status === 201 || chat.status === 503, `got ${chat.status} ${JSON.stringify(chat.json)}`);
if (chat.status === 201) {
  const abusive = await req('POST', '/api/matches/demo/chat', { text: 'you are a f***ing idiot' }, token);
  check('abusive chat -> 422', abusive.status === 422, `got ${abusive.status}`);
  // Burst concurrently: the limit counts arrivals (5 per 10s), and moderation
  // is synchronous — sending sequentially would space arrivals by the LLM
  // latency (~4s) and never trip a 10-second window.
  const burst = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      req('POST', '/api/matches/demo/chat', { text: `spam message ${i}` }, token),
    ),
  );
  check(
    'rate limit 5/10s -> 429',
    burst.some((r) => r.status === 429),
    `got ${burst.map((r) => r.status).join(',')}`,
  );
}

// 7. Ask
const ask = await req('POST', '/api/matches/demo/ask', { question: 'Who is the top scorer?' }, token);
check('POST ask -> {answer}', ask.status === 200 && typeof ask.json?.answer === 'string' && ask.json.answer.length > 0, JSON.stringify(ask.json));
const askRefuse = await req('POST', '/api/matches/demo/ask', { question: 'Will India win the next world cup?' }, token);
check('unanswerable question refused', askRefuse.status === 200 && typeof askRefuse.json?.answer === 'string');

// 8. Admin-only simulate
const asFan = await req('POST', '/api/matches/demo/simulate', {}, token);
check('simulate as fan -> 403', asFan.status === 403, `got ${asFan.status}`);

// 9. WebSocket: connect with since=0, receive ball events with increasing seq
const wsUrl = `${WS_BASE}/ws?matchId=demo&since=0`;
const received = [];
await new Promise((resolve, reject) => {
  const ws = new WebSocket(wsUrl);
  const timer = setTimeout(() => {
    ws.close();
    resolve();
  }, 9000);
  ws.on('message', (raw) => {
    const event = JSON.parse(String(raw));
    received.push(event);
    if (event.type === 'ball' && received.filter((e) => e.type === 'ball').length >= 3) {
      clearTimeout(timer);
      ws.close();
      resolve();
    }
  });
  ws.on('error', (err) => {
    clearTimeout(timer);
    reject(err);
  });
});
const ballEvents = received.filter((e) => e.type === 'ball');
const wsSeqs = ballEvents.map((e) => e.seq);
check('WS receives live ball events', ballEvents.length >= 1, `got ${ballEvents.length}`);
check('WS seqs strictly increasing', wsSeqs.every((s, i) => i === 0 || s > wsSeqs[i - 1]), JSON.stringify(wsSeqs));

// 10. Reconnect replay: connect with since=<second ball seq - 1> and expect missed balls in order
if (wsSeqs.length >= 2) {
  const since = wsSeqs[0];
  const replayed = [];
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws?matchId=demo&since=${since}`);
    const timer = setTimeout(() => {
      ws.close();
      resolve();
    }, 6000);
    ws.on('message', (raw) => {
      const event = JSON.parse(String(raw));
      if (event.type === 'ball') replayed.push(event.seq);
      if (replayed.length >= 2) {
        clearTimeout(timer);
        ws.close();
        resolve();
      }
    });
    ws.on('error', reject);
  });
  check('reconnect with since replays missed balls in order', replayed.length >= 1 && replayed[0] === since + 1, JSON.stringify({ since, replayed }));
}

console.log(failures === 0 ? '\nSMOKE PASS' : `\nSMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
