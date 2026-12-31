import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { PostgresStore } from './postgres-store.js';
export async function migrate(pool: pg.Pool) {
  let folder = new URL('../migrations/', import.meta.url);
  let files: string[];
  try { files = await readdir(folder); }
  catch { folder = new URL('../../migrations/', import.meta.url); files = await readdir(folder); }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(73819242)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of files.filter(f => /^\d+.*\.sql$/.test(f)).sort()) {
      const sql = await readFile(new URL(name, folder), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query('SELECT checksum FROM schema_migrations WHERE name=$1', [name]);
      if (existing.rows[0]) {
        if (existing.rows[0].checksum !== checksum) throw new Error(`Applied migration changed: ${name}`);
        continue;
      }
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)', [name, checksum]);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}
export function localDatabaseUrl(value: string | undefined) {
  if (!value) throw new Error('DATABASE_URL is required. Start the local PostgreSQL service; no memory fallback is enabled.');
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]', 'postgres', 'db'].includes(url.hostname)) throw new Error('DATABASE_URL must point to loopback or the local Docker postgres/db service.');
  return value;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const store = new PostgresStore(localDatabaseUrl(process.env.DATABASE_URL));
  try { await migrate(store.pool); console.log('Local database migrations applied.'); }
  finally { await store.close(); }
}
