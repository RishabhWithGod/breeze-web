// Everything leaving the API passes through here: storage keys become signed links, and field roles
// (Foreman, Journeyman, Apprentice) never receive prices, costs or billing records.
import type { Activity, Database, Job, Member } from '@shared/types';
import { can } from '@shared/calc';
import type { Coll } from '../db/tables';
import type { Ctx } from './ctx';
import { presentPhotos, presentSignature } from './files';

type Row = Record<string, unknown>;
/** Collections a field role can't see at all. */
const OFFICE_ONLY: Coll[] = ['estimates', 'changeOrders', 'invoices', 'payApps', 'purchaseOrders', 'bills', 'takeoffs', 'crewAlerts'];
const FIELD_ACTIVITY = new Set(['job', 'task', 'time', 'daily', 'tm', 'permit', 'service', 'rfi']);

export const canSee = (ctx: Pick<Ctx, 'field'>, coll: Coll) => !(ctx.field && OFFICE_ONLY.includes(coll));

export function presentOne<T>(ctx: Pick<Ctx, 'field' | 'role' | 'member' | 'perms'>, coll: Coll, x: T): T {
  const r = { ...(x as Row) };
  if (coll === 'dailyReports' || coll === 'tmTickets' || coll === 'serviceCalls' || coll === 'fieldQuestions') r.photos = presentPhotos(r.photos);
  if (coll === 'fieldPlans' && Array.isArray(r.notes)) r.notes = (r.notes as Row[]).map((n) => ({ ...n, photos: presentPhotos(n.photos) }));
  if (coll === 'tmTickets' && r.signature) r.signature = presentSignature(r.signature);
  if (coll === 'takeoffs' && r.building && typeof r.building === 'object') {
    const b = r.building as { notes?: Row[] };
    r.building = { ...b, notes: (b.notes ?? []).map((n) => ({ ...n, photos: presentPhotos(n.photos) })) };
  }
  if (ctx.field) {
    if (coll === 'members') r.hourlyCost = 0;
    if (coll === 'commodities') r.unitCost = 0;
    if (coll === 'clients') { r.laborRate = 0; r.notes = ''; }
    if (coll === 'jobs') { delete r.sov; delete r.retainagePct; delete r.billing; }
    // A foreman receiving material sees what came, not what it cost.
    if (coll === 'purchaseOrders' && Array.isArray(r.lines)) r.lines = (r.lines as Row[]).map((l) => ({ ...l, unitCost: 0 }));
    if ((coll === 'tmTickets' || coll === 'serviceCalls' || coll === 'serviceTemplates') && Array.isArray(r.materials)) r.materials = (r.materials as Row[]).map((m) => ({ ...m, unitCost: 0 }));
  }
  return r as T;
}

export function presentList<T>(ctx: Pick<Ctx, 'field' | 'role' | 'member' | 'perms'>, coll: Coll, rows: T[]): T[] {
  if (!canSee(ctx, coll)) return [];
  let list = rows;
  if (ctx.field && (coll === 'timeEntries' || coll === 'clockIns') && !can(ctx.role, 'seeCrew', ctx.perms)) list = rows.filter((t) => (t as Row).memberId === ctx.member.id);
  // Techs see the service calls they're on; a foreman sees them all.
  if (ctx.field && coll === 'serviceCalls' && !can(ctx.role, 'seeCrew', ctx.perms)) list = rows.filter((t) => ((t as Row).techIds as string[] ?? []).includes(ctx.member.id));
  if (ctx.field && coll === 'activity') {
    const crew = can(ctx.role, 'seeCrew', ctx.perms);
    list = rows.filter((a) => {
      const x = a as unknown as Activity;
      return x.entity && FIELD_ACTIVITY.has(x.entity.type) && !x.text.includes('$') && (!x.memberId || x.memberId === ctx.member.id || crew);
    });
  }
  return list.map((x) => presentOne(ctx, coll, x));
}

export function presentDb(ctx: Pick<Ctx, 'field' | 'role' | 'member' | 'perms'>, db: Database): Database {
  const out = { ...db } as unknown as Record<string, unknown>;
  for (const k of Object.keys(db) as (keyof Database)[]) {
    if (k === 'version' || k === 'account' || k === 'counters') continue;
    out[k] = presentList(ctx, k as Coll, db[k] as unknown[]);
  }
  if (ctx.field) {
    out.counters = {};
    // Drawings go to the crew on the jobs they can see.
    const jobs = new Set((out.jobs as Job[] | undefined ?? []).map((j) => j.id));
    if (Array.isArray(out.fieldPlans)) out.fieldPlans = (out.fieldPlans as Row[]).filter((p) => jobs.has(p.jobId as string));
  }
  return out as unknown as Database;
}

export type { Job, Member };
