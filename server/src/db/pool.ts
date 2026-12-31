// Postgres access. Every request that touches company data runs inside `withCompany`, which opens a transaction
// and sets app.company_id so row-level security only shows that company's rows.
import pg from 'pg';
import { config } from '../config';

// Return DATE columns as 'YYYY-MM-DD' strings (the app's ISODate), not JS Dates shifted by the server timezone.
pg.types.setTypeParser(1082, (v) => v);
// numeric -> number. Money is numeric(12,2) so this is exact for the amounts the app handles.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

/** The company's time zone (COMPANY_TZ, default US Eastern, where Breeze's crews work). "Today" on the server and
 * Postgres's current_date follow it, so a date stamped in the evening matches the day the office sees. */
export const COMPANY_TZ = process.env.COMPANY_TZ || 'America/New_York';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl, max: Number(process.env.PG_POOL_MAX ?? 10),
  options: `-c timezone=${COMPANY_TZ}`,
});
export type Db = pg.PoolClient;

export async function tx<T>(fn: (c: Db) => Promise<T>, companyId?: string): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    if (companyId) await c.query(`select set_config('app.company_id', $1, true)`, [companyId]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export const withCompany = <T>(companyId: string, fn: (c: Db) => Promise<T>) => tx(fn, companyId);

/** Switch the company inside an open transaction (sign-up creates the company first). */
export const setCompany = (c: Db, companyId: string) => c.query(`select set_config('app.company_id', $1, true)`, [companyId]);

/** Cross-company work for background jobs only (see is_system() in the schema). */
export const systemTx = <T>(fn: (c: Db) => Promise<T>) => tx(async (c) => { await c.query(`select set_config('app.system', 'on', true)`); return fn(c); });
