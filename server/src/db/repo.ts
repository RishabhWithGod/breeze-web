// Generic table access driven by tables.ts: rows in and out in the app's shapes, plus patch validation.
// Services load an object, change it like the browser mock did, and save it back inside one transaction.
import type { Db } from './pool';
import { TABLES, LABELS, type Coll, type FieldSpec } from './tables';
import { ApiError, bad, isUuid, notFound } from '../lib/errors';

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const toApp = (fs: FieldSpec, v: unknown): unknown => {
  if (v === null || v === undefined) return v;
  switch (fs.kind) {
    case 'ts': return v instanceof Date ? v.toISOString() : String(v);
    case 'time': return String(v).slice(0, 5);
    default: return v;
  }
};
const toDb = (fs: FieldSpec, v: unknown): unknown => {
  if (v === undefined || v === null) return null;
  if (fs.kind === 'json') return JSON.stringify(v);
  if ((fs.kind === 'date' || fs.kind === 'ts' || fs.kind === 'uuid' || fs.kind === 'time') && v === '') return null;
  return v;
};

export function fromRow<T>(coll: Coll, row: Row): T {
  const out: Row = {};
  for (const fs of TABLES[coll].fields) {
    const v = toApp(fs, row[fs.col]);
    if (v === null || v === undefined) { if (fs.nullAs !== 'omit') out[fs.key] = fs.nullAs === 'null' ? null : v ?? null; continue; }
    out[fs.key] = v;
  }
  return out as T;
}

const cols = (coll: Coll) => TABLES[coll].fields.map((f) => `"${f.col}"`).join(', ');

export async function list<T>(c: Db, coll: Coll, where = '', params: unknown[] = [], limit?: number): Promise<T[]> {
  const t = TABLES[coll];
  const sql = `select ${cols(coll)} from ${t.table} where company_id = my_company() ${where ? `and (${where})` : ''} order by ${t.order}${limit ? ` limit ${Number(limit)}` : ''}`;
  const r = await c.query(sql, params);
  return r.rows.map((row) => fromRow<T>(coll, row));
}

export async function find<T>(c: Db, coll: Coll, id: string, opts: { lock?: boolean } = {}): Promise<T | null> {
  if (!isUuid(id)) return null;
  const r = await c.query(`select ${cols(coll)} from ${TABLES[coll].table} where id = $1 and company_id = my_company()${opts.lock ? ' for update' : ''}`, [id]);
  return r.rows[0] ? fromRow<T>(coll, r.rows[0]) : null;
}

export async function get<T>(c: Db, coll: Coll, id: string, opts: { lock?: boolean; label?: string } = {}): Promise<T> {
  const x = await find<T>(c, coll, id, opts);
  if (!x) throw notFound(opts.label ?? LABELS[coll]);
  return x;
}

export async function insert<T extends { id?: string }>(c: Db, coll: Coll, obj: T): Promise<T & { id: string }> {
  const t = TABLES[coll];
  const o = obj as Row;
  if (!o.id) o.id = crypto.randomUUID();
  const fields = t.fields.filter((fs) => o[fs.key] !== undefined);
  const sql = `insert into ${t.table} (company_id, ${fields.map((fs) => `"${fs.col}"`).join(', ')}) values (my_company(), ${fields.map((_, i) => `$${i + 1}`).join(', ')}) returning ${cols(coll)}`;
  const r = await c.query(sql, fields.map((fs) => toDb(fs, o[fs.key])));
  return fromRow(coll, r.rows[0]);
}

/** Writes every column of an object loaded with get(). Keys left undefined are stored as null. */
export async function save<T extends { id: string }>(c: Db, coll: Coll, obj: T): Promise<T> {
  const t = TABLES[coll];
  const o = obj as unknown as Row;
  const fields = t.fields.filter((fs) => fs.key !== 'id');
  const sql = `update ${t.table} set ${fields.map((fs, i) => `"${fs.col}" = $${i + 2}`).join(', ')} where id = $1 and company_id = my_company() returning ${cols(coll)}`;
  const r = await c.query(sql, [o.id, ...fields.map((fs) => toDb(fs, o[fs.key]))]);
  if (!r.rows[0]) throw notFound(LABELS[coll]);
  return fromRow(coll, r.rows[0]);
}

export async function remove(c: Db, coll: Coll, id: string) {
  if (!isUuid(id)) throw notFound(LABELS[coll]);
  const r = await c.query(`delete from ${TABLES[coll].table} where id = $1 and company_id = my_company()`, [id]);
  if (!r.rowCount) throw notFound(LABELS[coll]);
}

/* ------------------------------------------------------------------ validation */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_JSON = 2_000_000;

function check(fs: FieldSpec, v: unknown, label: string): unknown {
  const fail = (what: string) => { throw bad(`${label}: ${fs.key} ${what}`, fs.key); };
  if (v === null || v === undefined) {
    if (fs.nullAs) return fs.nullAs === 'null' ? null : undefined;
    if (fs.kind === 'json') return v;
    fail('is required');
  }
  switch (fs.kind) {
    case 'text':
      if (typeof v !== 'string') fail('must be text');
      if ((v as string).length > 20000) fail('is too long');
      if (fs.oneOf && !fs.oneOf.includes(v as string)) fail(`must be one of ${fs.oneOf.join(', ')}`);
      return v;
    case 'num': { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v; if (typeof n !== 'number' || !Number.isFinite(n)) fail('must be a number'); return n; }
    case 'int': { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v; if (typeof n !== 'number' || !Number.isInteger(n)) fail('must be a whole number'); return n; }
    case 'bool': if (typeof v !== 'boolean') fail('must be true or false'); return v;
    case 'date': if (v === '' && fs.nullAs) return fs.nullAs === 'null' ? null : undefined; if (typeof v !== 'string' || !DATE_RE.test(v.slice(0, 10))) fail('must be a date (YYYY-MM-DD)'); return (v as string).slice(0, 10);
    case 'ts': if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) fail('must be a date and time'); return v;
    case 'time': if (typeof v !== 'string' || !TIME_RE.test(v.slice(0, 5))) fail('must be a time (HH:mm)'); return (v as string).slice(0, 5);
    case 'uuid': if (v === '' && fs.nullAs) return fs.nullAs === 'null' ? null : undefined; if (!isUuid(v)) fail('is not a valid id'); return v;
    case 'uuids': if (!Array.isArray(v) || !v.every(isUuid)) fail('must be a list of ids'); return v;
    case 'json': if (typeof v !== 'object') fail('must be an object or list'); if (JSON.stringify(v).length > MAX_JSON) fail('is too large'); return v;
  }
}

/**
 * Cleans a client patch: drops unknown and server-only keys (unless allowed), checks every value's type.
 * `require` lists keys that must be present (for creates).
 */
export function clean<T>(coll: Coll, input: unknown, opts: { allow?: string[]; require?: string[]; partial?: boolean } = {}): Partial<T> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Expected an object');
  const label = LABELS[coll];
  const out: Row = {};
  const src = input as Row;
  for (const fs of TABLES[coll].fields) {
    if (fs.key === 'id') continue;
    if (fs.readonly && !opts.allow?.includes(fs.key)) continue;
    if (!(fs.key in src)) continue;
    const v = check(fs, src[fs.key], label);
    out[fs.key] = v;
  }
  for (const k of opts.require ?? []) {
    if (out[k] === undefined || out[k] === '') {
      const fs = TABLES[coll].fields.find((x) => x.key === k)!;
      throw new ApiError(`${label}: ${fs.key} is required`, 400, k);
    }
  }
  return out as Partial<T>;
}

/** Keys a create must carry: every non-optional, non-server field. */
export const requiredKeys = (coll: Coll, except: string[] = []) =>
  TABLES[coll].fields.filter((fs) => fs.key !== 'id' && !fs.readonly && !fs.nullAs && fs.kind !== 'json' && !except.includes(fs.key)).map((fs) => fs.key);

export type { Any };
