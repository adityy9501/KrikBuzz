import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createRedis, createSubscriber } from './redis.js';
import { createLlmClient } from './ai/llm.js';
import { buildApp } from './app.js';

async function main() {
  const config = loadConfig();
  const pool = createPool(config);
  const redis = createRedis(config);
  const subscriber = createSubscriber(config);
  const llm = createLlmClient(config);

  const app = await buildApp({ config, pool, redis, subscriber, llm });

  const shutdown = async (signal: string) => {
    console.log(JSON.stringify({ level: 'info', msg: 'shutting down', signal }));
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
