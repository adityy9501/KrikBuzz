import type { ConnectionOptions } from 'node:tls';
import type { AppConfig } from './config.js';
import Redis, { type RedisOptions } from 'ioredis';

function redisTlsOptions(config: AppConfig): { tls?: ConnectionOptions } {
  if (!config.redisSsl) return {};
  const { ca, rejectUnauthorized } = config.redisSsl;
  return { tls: ca ? { ca, rejectUnauthorized } : { rejectUnauthorized } };
}

export function createRedis(config: AppConfig, extra: RedisOptions = {}): Redis {
  const redis = new Redis(config.redisUrl, {
    ...redisTlsOptions(config),
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    ...extra,
  });
  redis.on('error', (error) => {
    console.error(JSON.stringify({ level: 'error', msg: 'redis error', error: error.message }));
  });
  return redis;
}

/** Dedicated subscriber connection — a subscribe-mode connection cannot run other commands. */
export function createSubscriber(config: AppConfig): Redis {
  return createRedis(config, { maxRetriesPerRequest: null });
}

export function channelFor(prefix: string, name: string): string {
  return `${prefix}:channel:${name}`;
}
