import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createRedis, createSubscriber } from './redis.js';
import { createLlmClient } from './ai/llm.js';
import { buildApp } from './app.js';
import { runOutboxRelay } from './services/outbox-relay.js';
import { JobWorker } from './services/jobs.js';
import { DemoSimulator } from './services/simulator.js';
import { PushService } from './services/push.js';

async function main() {
  const config = loadConfig();
  const pool = createPool(config);
  const redis = createRedis(config);
  const subscriber = createSubscriber(config);
  const llm = createLlmClient(config);
  const push = new PushService(pool, config);

  const app = await buildApp({ config, pool, redis, subscriber, llm, push });
  const controller = new AbortController();

  // Embedded workers (default): the API process also relays outbox events,
  // runs AI jobs and drives the demo simulator. Every worker loop is
  // leader-elected/lock-protected, so multiple embedded instances are safe.
  const background =
    config.workersMode === 'embedded'
      ? Promise.all([
          runOutboxRelay(pool, redis, config.redisKeyPrefix, config.outboxPollMs, controller.signal),
          new JobWorker(pool, redis, config.redisKeyPrefix, llm, config.jobPollMs).start(
            controller.signal,
          ),
          new DemoSimulator(pool, redis, config.redisKeyPrefix, config.demoIntervalMs).start(
            controller.signal,
          ),
          push.start(controller.signal),
        ])
      : null;
  if (background) {
    background.catch((error) => {
      console.error(
        JSON.stringify({ level: 'error', msg: 'embedded workers crashed', error: String(error) }),
      );
    });
    console.log(JSON.stringify({ level: 'info', msg: 'embedded workers started' }));
  }

  const shutdown = async (signal: string) => {
    console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
    controller.abort();
    try {
      await app.close();
      await redis.quit();
      await subscriber.quit();
      await pool.end();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  console.log(
    JSON.stringify({
      level: 'info',
      msg: 'krikbuzz api listening',
      port: config.port,
      env: config.env,
      llm: llm.enabled ? llm.model : 'disabled',
    }),
  );
}

main().catch((error) => {
  console.error(JSON.stringify({ level: 'error', msg: 'fatal', error: String(error) }));
  process.exit(1);
});
