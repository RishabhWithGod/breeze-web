// Applies migrations/*.sql in order, once each. The API runs it on start; `npm run migrate` runs it alone.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool';

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [join(here, '../../migrations'), join(here, '../migrations'), join(process.cwd(), 'migrations')];

export async function migrate(log: (s: string) => void = console.log) {
  const dir = candidates.find((d) => { try { return readdirSync(d).length >= 0; } catch { return false; } });
  if (!dir) throw new Error('migrations folder not found');
  const c = await pool.connect();
  try {
    await c.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    await c.query(`select pg_advisory_lock(424242)`);
    const done = new Set((await c.query('select name from schema_migrations')).rows.map((r) => r.name as string));
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      log(`applying ${f}`);
      await c.query('begin');
      try {
        await c.query(readFileSync(join(dir, f), 'utf8'));
        await c.query('insert into schema_migrations (name) values ($1)', [f]);
        await c.query('commit');
      } catch (e) {
        await c.query('rollback');
        throw new Error(`${f}: ${(e as Error).message}`);
      }
    }
    await c.query(`select pg_advisory_unlock(424242)`);
  } finally {
    c.release();
  }
}
