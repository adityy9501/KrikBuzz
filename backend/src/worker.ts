import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createRedis, createSubscriber } from './redis.js';
import { createLlmClient } from './ai/llm.js';
import { runOutboxRelay } from './services/outbox-relay.js';
import { JobWorker } from './services/jobs.js';
import { DemoSimulator } from './services/simulator.js';
import { PushService } from './services/push.js';

/**
 * Worker process: outbox relay, AI jobs, demo simulator.
 * Runs alongside (or separately from) the API. Multiple replicas are safe:
 * the relay elects one leader via an advisory lock, jobs use SKIP LOCKED, and
 * the simulator uses a Redis lock.
 */
async function main() {
  const config = loadConfig();
  const pool = createPool(config);
  const redis = createRedis(config);
  const subscriber = createSubscriber(config);
  const llm = createLlmClient(config);

  const controller = new AbortController();
  const shutdown = async (signal: string) => {
    console.log(JSON.stringify({ level: 'info', msg: 'worker shutting down', signal }));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      await redis.quit();
      await subscriber.quit();
      await pool.end();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  const jobs = new JobWorker(pool, redis, config.redisKeyPrefix, llm, config.jobPollMs);
  const simulator = new DemoSimulator(pool, redis, config.redisKeyPrefix, config.demoIntervalMs);
  const push = new PushService(pool, config);

  console.log(
    JSON.stringify({
      level: 'info',
      msg: 'krikbuzz worker started',
      env: config.env,
      demoIntervalMs: config.demoIntervalMs,
      llm: llm.enabled ? llm.model : 'disabled',
    }),
  );

  await Promise.all([
    runOutboxRelay(pool, redis, config.redisKeyPrefix, config.outboxPollMs, controller.signal),
    jobs.start(controller.signal),
    simulator.start(controller.signal),
    push.start(controller.signal),
  ]);
}

main().catch((error) => {
  console.error(JSON.stringify({ level: 'error', msg: 'fatal', error: String(error) }));
  process.exit(1);
});
