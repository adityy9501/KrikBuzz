import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { loadConfig } from './config.js';

const MIGRATION_LOCK_ID = 827346195;

export async function runMigrations(connectionString: string, ssl?: object): Promise<string[]> {
  const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url));
  const files = (await readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort();
  const client = new pg.Client({
    connectionString,
    ssl: (ssl as pg.ClientConfig['ssl']) ?? undefined,
  });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const appliedRows = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(appliedRows.rows.map((row) => row.name));
    const newlyApplied: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        newlyApplied.push(file);
        console.log(`[migrate] applied ${file}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    return newlyApplied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    await client.end();
  }
}

async function main() {
  const config = loadConfig();
  const applied = await runMigrations(config.databaseUrl, config.databaseSsl ?? undefined);
  console.log(
    applied.length === 0
      ? '[migrate] database is already up to date'
      : `[migrate] applied ${applied.length} migration(s)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('[migrate] failed:', error);
    process.exitCode = 1;
  });
}
