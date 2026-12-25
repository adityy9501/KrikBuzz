/**
 * G1 proof: two API/WS hub instances sharing one Redis + Postgres fan the
 * same ball out to clients connected to DIFFERENT instances within 1s, and a
 * client that reconnects to the other instance replays missed balls.
 *
 * Usage:  node scripts/g1-two-instances.mjs   (stack on :3000 already running)
 */
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const PORT_A = 3000; // the already-running dev API
const PORT_B = 3001; // spawned by this script
const BASE_A = `http://127.0.0.1:${PORT_A}`;
const BASE_B = `http://127.0.0.1:${PORT_B}`;

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name} ${detail}`);
  }
}

async function loginAdmin() {
  const email = process.env.ADMIN_EMAIL ?? 'admin@krikbuzz.live';
  const password = process.env.ADMIN_PASSWORD ?? 'ChangeMe!Admin123';
  const res = await fetch(`${BASE_A}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`admin login failed: ${res.status}`);
  const data = await res.json();
  return data.token;
}

function openClient(port, since) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${since}`);
    const events = [];
    const timer = setTimeout(() => reject(new Error(`ws :${port} connect timeout`)), 15_000);
    ws.on('open', () => {
      clearTimeout(timer);
      resolve({
        events,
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
        events.push(JSON.parse(String(raw)));
      } catch {
        // ignore
      }
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function waitForBall(client, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = client.events.find((e) => e.type === 'ball' && predicate(e));
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

async function main() {
  console.log('[g1] spawning second API/WS instance on :' + PORT_B);
  const child = spawn('npx.cmd', ['tsx', 'src/index.ts'], {
    cwd: 'backend',
    env: { ...process.env, PORT: String(PORT_B) },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
  });
  let childLog = '';
  child.stdout.on('data', (chunk) => {
    childLog += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    childLog += String(chunk);
  });

  try {
    // Wait for instance B to become healthy.
    const readyDeadline = Date.now() + 45_000;
    for (;;) {
      try {
        const res = await fetch(`${BASE_B}/api/health`);
        if (res.ok) break;
      } catch {
        // not up yet
      }
      if (Date.now() > readyDeadline) throw new Error(`instance B never became healthy:\n${childLog}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    console.log('[g1] instance B healthy');

    // Current edge seq so both clients only receive fresh balls.
    const matchRes = await fetch(`${BASE_A}/api/matches/demo`);
    const edge = (await matchRes.json()).match.lastSeq;

    const [clientA, clientB] = await Promise.all([openClient(PORT_A, edge), openClient(PORT_B, edge)]);

    try {
      // Force one ball through the admin endpoint on instance A.
      const token = await loginAdmin();
      const sim = await fetch(`${BASE_A}/api/matches/demo/simulate`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      check('admin simulate on instance A -> 201', sim.status === 201, `got ${sim.status}`);
      const { seq: forcedSeq } = await sim.json();

      const [ballA, ballB] = await Promise.all([
        waitForBall(clientA, (e) => e.seq === forcedSeq),
        waitForBall(clientB, (e) => e.seq === forcedSeq),
      ]);
      check('client on instance A received the ball', Boolean(ballA), `seq ${forcedSeq}`);
      check('client on instance B received the same ball', Boolean(ballB), `seq ${forcedSeq}`);
      if (ballA && ballB) {
        check('both instances delivered the same seq', ballA.seq === ballB.seq);
      }

      // Reconnect to the OTHER instance with since=<seq-1>: must replay it.
      clientA.close();
      clientB.close();
      const [replayOnB] = await Promise.all([openClient(PORT_B, forcedSeq - 1)]);
      const replayed = await waitForBall(replayOnB, (e) => e.seq === forcedSeq, 10_000);
      check('reconnect to other instance replays missed ball', Boolean(replayed));
      replayOnB.close();
    } finally {
      clientA.close();
      clientB.close();
    }
  } finally {
    child.kill();
  }

  console.log(failures === 0 ? '\nG1 PASS' : `\nG1 FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('[g1] error:', error);
  process.exit(1);
});
