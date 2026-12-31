// Failures and what they touched (rules in src/api/failures.ts). Phones report refused changes here; drawing-reading
// failures come from ai_jobs and accounting-sync failures from sync_outbox. The office sees them grouped by cause, with
// every record each group touched, and marks them dealt with.
import { cleanPhoneReport, FailureRuleError, groupFailures, type Failure, type FailureRecord, type RecordType } from '@shared/failures';
import { bad } from '../lib/errors';
import { type Ctx, requireOffice } from './ctx';

const DAYS = 90;

/** How each kind of record is named, for the records a failure touched. */
const NAMES: Partial<Record<RecordType, string>> = {
  job: `select id::text, number || ' ' || name as label from jobs where id::text = any($1)`,
  task: `select id::text, title as label from tasks where id::text = any($1)`,
  member: `select id::text, name as label from members where id::text = any($1)`,
  takeoff: `select id::text, file_name as label from takeoffs where id::text = any($1)`,
  invoice: `select id::text, number as label from invoices where id::text = any($1)`,
  payapp: `select id::text, number as label from pay_apps where id::text = any($1)`,
  tm: `select id::text, number as label from tm_tickets where id::text = any($1)`,
  permit: `select id::text, number as label from permits where id::text = any($1)`,
  plan: `select id::text, title || case when revision <> '' then ' rev ' || revision else '' end as label from field_plans where id::text = any($1)`,
  time: `select id::text, 'Time #' || number || ' on ' || to_char(date, 'YYYY-MM-DD') as label from time_entries where id::text = any($1)`,
  bill: `select id::text, supplier as label from bills where id::text = any($1)`,
  service: `select id::text, number as label from service_calls where id::text = any($1)`,
};

async function nameRecords(ctx: Ctx, list: Failure[]) {
  const byType = new Map<RecordType, Set<string>>();
  for (const f of list) for (const r of f.records) (byType.get(r.type) ?? byType.set(r.type, new Set()).get(r.type)!).add(r.id);
  const names = new Map<string, string>();
  for (const [type, ids] of byType) {
    const sql = NAMES[type];
    if (!sql) continue;
    const rows = (await ctx.c.query(sql, [[...ids]])).rows as { id: string; label: string }[];
    for (const r of rows) names.set(`${type}:${r.id}`, r.label);
  }
  // A record that no longer exists says so, which is often the reason the change failed.
  const label = (r: FailureRecord): FailureRecord => ({ ...r, label: names.get(`${r.type}:${r.id}`) ?? (NAMES[r.type] ? 'No longer exists' : undefined) });
  return list.map((f) => ({ ...f, records: f.records.map(label) }));
}

export const failures = {
  /** A phone reports the changes the server refused. Any signed-in member may report their own. */
  async report(ctx: Ctx, raw: unknown) {
    let list;
    try { list = cleanPhoneReport(raw); } catch (e) { if (e instanceof FailureRuleError) throw bad(e.message); throw e; }
    for (const f of list) {
      await ctx.c.query('insert into failure_log (company_id, member_id, by, kind, title, error, records, at) values (my_company(), $1, $2, $3, $4, $5, $6, $7)',
        [ctx.member.id, ctx.actor, f.kind, f.label, f.error, JSON.stringify(f.records), f.at]);
    }
    return { ok: true, saved: list.length };
  },

  /** Office only: every failure in the last 90 days, grouped by cause, with the records each group touched. */
  async list(ctx: Ctx) {
    requireOffice(ctx);
    const out: Failure[] = [];
    const phone = await ctx.c.query(`select id::text, by, title, error, records, at from failure_log where at > now() - interval '${DAYS} days' order by at desc limit 2000`);
    for (const r of phone.rows) out.push({ id: `phone:${r.id}`, source: 'phone', title: r.title, error: r.error, at: new Date(r.at).toISOString(), by: r.by, records: r.records ?? [] });
    // A drawing that failed and was never read since (a later reading that worked means it recovered).
    const ai = await ctx.c.query(`select j.id::text, j.takeoff_id::text, j.kind, j.error, j.updated_at from ai_jobs j
      where j.company_id = my_company() and j.status = 'failed' and j.updated_at > now() - interval '${DAYS} days'
        and not exists (select 1 from ai_jobs k where k.takeoff_id = j.takeoff_id and k.kind = j.kind and k.status = 'done' and k.created_at > j.created_at)
      order by j.updated_at desc limit 500`);
    for (const r of ai.rows) {
      const e = (r.error ?? {}) as { code?: string; message?: string };
      out.push({ id: `drawing:${r.id}`, source: 'drawing', title: r.kind === 'find_similar' ? 'Find similar symbols' : 'Read the drawing', error: e.code && e.code !== 'error' ? `${e.code}${e.message ? `: ${e.message}` : ''}` : 'The drawing could not be read', at: new Date(r.updated_at).toISOString(), by: 'System', records: [{ type: 'takeoff', id: r.takeoff_id }] });
    }
    const sync = await ctx.c.query(`select id::text, provider, entity_type, entity_id::text, action, status, last_error, attempts, coalesce(processed_at, created_at) as at from sync_outbox
      where (status = 'failed' or (status = 'pending' and last_error is not null)) and created_at > now() - interval '${DAYS} days' order by id desc limit 1000`);
    for (const r of sync.rows) {
      const type = (['invoice', 'payapp', 'bill'].includes(r.entity_type) ? r.entity_type : null) as RecordType | null;
      out.push({ id: `sync:${r.id}`, source: 'sync', title: `Send ${r.entity_type} (${r.action})${r.status === 'pending' ? `, still retrying after ${r.attempts} tries` : ''}`, error: r.last_error ?? 'Failed', at: new Date(r.at).toISOString(), by: 'System', records: type ? [{ type, id: r.entity_id }] : [] });
    }
    const done = await ctx.c.query('select ref, by, at from failure_resolved');
    const res = new Map(done.rows.map((r) => [r.ref as string, r]));
    const named = (await nameRecords(ctx, out)).map((f) => { const d = res.get(f.id); return d ? { ...f, resolvedAt: new Date(d.at).toISOString(), resolvedBy: d.by } : f; });
    return { failures: named, groups: groupFailures(named.filter((f) => !f.resolvedAt)) };
  },

  /** Office only: mark failures dealt with (or open them again). */
  async resolve(ctx: Ctx, raw: unknown) {
    requireOffice(ctx);
    const b = (raw ?? {}) as { ids?: unknown; done?: unknown };
    if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 500 || !b.ids.every((x) => typeof x === 'string' && /^(phone|drawing|sync):[\w-]{1,64}$/.test(x))) throw bad('Pick the failures to mark');
    if (b.done === false) await ctx.c.query('delete from failure_resolved where ref = any($1)', [b.ids]);
    else for (const id of b.ids as string[]) {
      await ctx.c.query('insert into failure_resolved (company_id, ref, by) values (my_company(), $1, $2) on conflict (company_id, ref) do update set by = excluded.by, at = now()', [id, ctx.actor]);
    }
    return { ok: true };
  },
};
