import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

// Load the repo-root .env regardless of which directory the process starts
// in (npm workspace scripts run with cwd=backend/). In production the
// platform injects env vars directly and a missing file is harmless.
const here = path.dirname(fileURLToPath(import.meta.url));
loadDotenv({
  path: [path.resolve(here, '../../.env'), path.resolve(process.cwd(), '.env')],
  quiet: true,
});

const boolFromEnv = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DATABASE_SSL_CA: z.string().optional(),
  DATABASE_SSL_REJECT_UNAUTHORIZED: boolFromEnv,
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).optional(),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required').default('redis://localhost:6379'),
  REDIS_SSL_CA: z.string().optional(),
  REDIS_KEY_PREFIX: z.string().default('krikbuzz'),
  REDIS_SSL_REJECT_UNAUTHORIZED: boolFromEnv,
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://127.0.0.1:5173'),
  TRUST_PROXY: boolFromEnv,
  WEB_DIST: z.string().optional(),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  DEMO_INTERVAL_MS: z.coerce.number().int().min(500).max(3000).default(2500),
  OUTBOX_POLL_MS: z.coerce.number().int().min(20).max(5000).default(100),
  JOB_POLL_MS: z.coerce.number().int().min(100).max(5000).default(350),
  // 'embedded' (default, claapo-style): relay + AI jobs + simulator run
  // inside the API process — one container, simplest deploy. Safe to run on
  // every instance: the relay elects a leader (pg advisory lock), jobs claim
  // with SKIP LOCKED, and the simulator takes a Redis lock.
  // 'separate': run them via `npm run start:worker` (or a second container)
  // when you want to scale background work independently of API traffic.
  // 'off': API only (another process owns the workers).
  WORKERS_MODE: z.enum(['embedded', 'separate', 'off']).default('embedded'),
  LLM_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
  LLM_API_KEY: z.string().optional().default(''),
  LLM_MODEL: z.string().default('llama-3.1-8b-instant'),
  LLM_MODERATION_MODEL: z.string().optional(),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(8000),
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  ADMIN_NAME: z.string().default('Krikbuzz Admin'),
  VAPID_PUBLIC_KEY: z.string().optional().default(''),
  VAPID_PRIVATE_KEY: z.string().optional().default(''),
  VAPID_SUBJECT: z.string().optional().default('mailto:admin@krikbuzz.live'),
});

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  port: number;
  host: string;
  databaseUrl: string;
  databaseSsl: { ca?: string; rejectUnauthorized: boolean } | null;
  databasePoolMax: number;
  redisUrl: string;
  redisSsl: { ca?: string; rejectUnauthorized: boolean } | null;
  redisKeyPrefix: string;
  corsOrigins: string[];
  trustProxy: boolean;
  webDist: string;
  sessionTtlDays: number;
  demoIntervalMs: number;
  outboxPollMs: number;
  jobPollMs: number;
  workersMode: 'embedded' | 'separate' | 'off';
  llm: {
    baseUrl: string;
    apiKey: string;
    model: string;
    moderationModel: string;
    timeoutMs: number;
    enabled: boolean;
  };
  admin: { email?: string; password?: string; name: string };
  vapid: { publicKey: string; privateKey: string; subject: string; enabled: boolean };
}

/**
 * A CA value may be the PEM itself or a path to a PEM file (paths keep .env
 * readable and work with secrets mounted as files).
 */
function resolveCa(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.includes('-----BEGIN')) return value.replace(/\\n/g, '\n');
  // Relative paths are anchored at the repo root, not the process cwd.
  const candidates = [
    path.resolve(here, '../../', value),
    path.resolve(process.cwd(), value),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return fs.readFileSync(candidate, 'utf8');
  }
  throw new Error(`CA file not found: ${value} (looked in ${candidates.join(', ')})`);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  const databaseCa = resolveCa(parsed.DATABASE_SSL_CA);
  const databaseSsl =
    databaseCa || parsed.DATABASE_SSL_REJECT_UNAUTHORIZED
      ? {
          ca: databaseCa,
          rejectUnauthorized: parsed.DATABASE_SSL_REJECT_UNAUTHORIZED,
        }
      : null;
  const redisCa = resolveCa(parsed.REDIS_SSL_CA);
  const redisIsTls = parsed.REDIS_URL.startsWith('rediss://');
  const redisSsl =
    redisCa || parsed.REDIS_SSL_REJECT_UNAUTHORIZED || redisIsTls
      ? {
          ca: redisCa,
          rejectUnauthorized: parsed.REDIS_SSL_REJECT_UNAUTHORIZED,
        }
      : null;
  // Anchor the built frontend at the repo root (npm workspace scripts run
  // with cwd=backend/), with cwd as a fallback for containerised deploys.
  const webDist = parsed.WEB_DIST
    ? path.resolve(parsed.WEB_DIST)
    : fs.existsSync(path.resolve(here, '../../frontend/dist'))
      ? path.resolve(here, '../../frontend/dist')
      : path.resolve(process.cwd(), 'frontend/dist');

  return {
    env: parsed.NODE_ENV,
    port: parsed.PORT,
    host: parsed.HOST,
    databaseUrl: parsed.DATABASE_URL,
    databaseSsl,
    // Aiven's plan caps concurrent connections (20 here); API + worker pools
    // must stay well under it. Override with DATABASE_POOL_MAX.
    databasePoolMax: parsed.DATABASE_POOL_MAX ?? (parsed.NODE_ENV === 'test' ? 4 : 6),
    redisUrl: parsed.REDIS_URL,
    redisSsl,
    redisKeyPrefix: parsed.REDIS_KEY_PREFIX,
    corsOrigins: parsed.CORS_ORIGINS.split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    trustProxy: parsed.TRUST_PROXY,
    webDist,
    sessionTtlDays: parsed.SESSION_TTL_DAYS,
    demoIntervalMs: parsed.DEMO_INTERVAL_MS,
    outboxPollMs: parsed.OUTBOX_POLL_MS,
    jobPollMs: parsed.JOB_POLL_MS,
    workersMode: parsed.WORKERS_MODE,
    llm: {
      baseUrl: parsed.LLM_BASE_URL.replace(/\/$/, ''),
      apiKey: parsed.LLM_API_KEY,
      model: parsed.LLM_MODEL,
      moderationModel: parsed.LLM_MODERATION_MODEL || parsed.LLM_MODEL,
      timeoutMs: parsed.LLM_TIMEOUT_MS,
      enabled: Boolean(parsed.LLM_API_KEY),
    },
    admin: {
      email: parsed.ADMIN_EMAIL,
      password: parsed.ADMIN_PASSWORD,
      name: parsed.ADMIN_NAME,
    },
    vapid: {
      publicKey: parsed.VAPID_PUBLIC_KEY,
      privateKey: parsed.VAPID_PRIVATE_KEY,
      subject: parsed.VAPID_SUBJECT,
      enabled: Boolean(parsed.VAPID_PUBLIC_KEY && parsed.VAPID_PRIVATE_KEY),
    },
  };
}
