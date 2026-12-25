import https from 'node:https';
import pg from 'pg';
import type { AppConfig } from './config.js';

// Our sequence and count columns are small integers. Returning bigint as a string
// would leak into JSON responses and break the contract's integer `seq`.
pg.types.setTypeParser(20, (value: string) => Number(value));

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;
/** Anything with a query() — a pool, a transaction client, or a test double. */
export type Queryable = Pick<DbPool, 'query'>;

export function createPool(config: AppConfig): DbPool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.databasePoolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: config.env === 'test',
    ssl: config.databaseSsl ?? undefined,
  });
  pool.on('error', (error) => {
    // Idle client errors must not crash the process. The next query will
    // acquire a healthy connection or fail visibly at the request boundary.
    console.error(JSON.stringify({ level: 'error', msg: 'pg pool error', error: error.message }));
  });
  return pool;
}

export async function withTransaction<T>(
  pool: DbPool,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original error.
    }
    throw error;
  } finally {
    client.release();
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
