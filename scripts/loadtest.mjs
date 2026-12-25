/**
 * WebSocket fan-out load test.
 *
 *   node scripts/loadtest.mjs [clients] [baseWsUrl]
 *   node scripts/loadtest.mjs 100 ws://127.0.0.1:3000
 *
 * Connects N clients at the live edge, then for every subsequent ball records
 * per-client arrival time and reports p50/p95/max fan-out latency. Exits
 * non-zero if the p95 exceeds 1000ms (the evaluation threshold).
 */
import WebSocket from 'ws';

const CLIENT_COUNT = Number(process.argv[2] ?? 50);
const WS_BASE = (process.argv[3] ?? 'ws://127.0.0.1:3000').replace(/\/$/, '');
const HTTP_BASE = WS_BASE.replace(/^ws/, 'http');
const SAMPLE_BALLS = 5;
const THRESHOLD_MS = 1000;

async function main() {
  const matchRes = await fetch(`${HTTP_BASE}/api/matches/demo`);
  if (!matchRes.ok) throw new Error(`API not reachable: ${matchRes.status}`);
  const edge = (await matchRes.json()).match.lastSeq;
  console.log(`[loadtest] ${CLIENT_COUNT} clients at live edge (seq ${edge})`);

  const clients = await Promise.all(
    Array.from(
      { length: CLIENT_COUNT },
      (_, i) =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`${WS_BASE}/ws?matchId=demo&since=${edge}`);
          const arrivals = new Map(); // seq -> Date.now() for first sighting
          const timer = setTimeout(() => reject(new Error(`client ${i} connect timeout`)), 20_000);
          ws.on('open', () => {
            clearTimeout(timer);
            resolve({ ws, arrivals, close: () => ws.close() });
          });
          ws.on('message', (raw) => {
            try {
              const event = JSON.parse(String(raw));
              if (event.type === 'ball' && event.seq > edge && !arrivals.has(event.seq)) {
                arrivals.set(event.seq, Date.now());
              }
            } catch {
              // ignore malformed
            }
          });
          ws.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
        }),
    ),
  );

  console.log(`[loadtest] all ${CLIENT_COUNT} connected; sampling ${SAMPLE_BALLS} balls…`);

  // Clients connect one by one, so balls that occur during the handshake are
  // replayed at connect time and arrive at different times. Wait for the
  // connect-time replay to settle, then only measure balls after the newest
  // seq anyone has seen: those are live fan-out to every connected client.
  await new Promise((resolve) => setTimeout(resolve, 600));
  const afterConnect = await fetch(`${HTTP_BASE}/api/matches/demo`).then((r) => r.json());
  const baseline = Math.max(
    edge,
    afterConnect.match.lastSeq,
    ...clients.flatMap((c) => [...c.arrivals.keys()]),
  );

  const observedAfter = () => {
    const seqs = new Set();
    for (const client of clients) {
      for (const seq of client.arrivals.keys()) if (seq > baseline) seqs.add(seq);
    }
    return [...seqs].sort((a, b) => a - b);
  };

  // Wait until every client has observed SAMPLE_BALLS live balls after baseline.
  const deadline = Date.now() + 120_000;
  let sampled = 0;
  while (Date.now() < deadline) {
    const complete = observedAfter().filter((seq) => clients.every((c) => c.arrivals.has(seq)));
    sampled = complete.length;
    if (sampled >= SAMPLE_BALLS) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (sampled < SAMPLE_BALLS) {
    console.error(`[loadtest] only ${sampled}/${SAMPLE_BALLS} balls fully sampled`);
    for (const client of clients) client.close();
    process.exit(1);
  }

  const allSeqs = observedAfter().slice(-SAMPLE_BALLS);

  const spreads = allSeqs.map((seq) => {
    const times = clients.map((c) => c.arrivals.get(seq));
    return Math.max(...times) - Math.min(...times);
  });
  spreads.sort((a, b) => a - b);
  const p = (q) => spreads[Math.min(spreads.length - 1, Math.floor(q * spreads.length))];

  console.log(`[loadtest] per-ball fan-out spread across ${CLIENT_COUNT} clients:`);
  console.log(`  p50=${p(0.5)}ms  p95=${p(0.95)}ms  max=${spreads[spreads.length - 1]}ms`);
  console.log(`  balls sampled: ${allSeqs.join(', ')}`);

  for (const client of clients) client.close();

  const p95 = p(0.95);
  if (p95 > THRESHOLD_MS) {
    console.error(`[loadtest] FAIL: p95 ${p95}ms exceeds ${THRESHOLD_MS}ms`);
    process.exit(1);
  }
  console.log(`[loadtest] PASS: p95 ${p95}ms within ${THRESHOLD_MS}ms`);
  process.exit(0);
}

main().catch((error) => {
  console.error('[loadtest] error:', error);
  process.exit(1);
});
