// The request context every service function gets: an open transaction scoped to one company, plus who is acting.
import type { FastifyBaseLogger } from 'fastify';
import type { Activity, Database, HistoryEntry, Member, PermissionOverrides, Role } from '@shared/types';
import { can, isFieldRole, type FieldPermission } from '@shared/calc';
import type { Db } from '../db/pool';
import * as repo from '../db/repo';
import type { Coll } from '../db/tables';
import { forbidden } from '../lib/errors';

export interface Ctx {
  c: Db;
  companyId: string;
  userId: string | null;
  member: Member;
  role: Role;
  /** Foreman, Journeyman, Apprentice: no prices, costs or billing. */
  field: boolean;
  actor: string;
  log: FastifyBaseLogger;
  /** The company's field permission changes (Team > Roles & permissions). Missing means the built-in defaults. */
  perms?: PermissionOverrides;
}

export const isAdmin = (ctx: Ctx) => ctx.role === 'Owner' || ctx.role === 'Admin';
export const requireAdmin = (ctx: Ctx) => { if (!isAdmin(ctx)) throw forbidden('Only an owner or admin can do that'); };
export const requireOffice = (ctx: Ctx) => { if (ctx.field) throw forbidden('That is handled by the office'); };
export const fieldRole = isFieldRole;
/** May the person acting do this Field App action? Office roles always may; field roles follow the company's permission table. */
export const may = (ctx: Pick<Ctx, 'role' | 'perms'>, p: FieldPermission) => can(ctx.role, p, ctx.perms);

export async function log(ctx: Ctx, text: string, entity?: Activity['entity'], by = ctx.actor, memberId: string | null = null) {
  await ctx.c.query('insert into activity (company_id, by, text, entity_type, entity_id, member_id) values (my_company(), $1, $2, $3, $4, $5)', [by, text, entity?.type ?? null, entity?.id ?? null, memberId]);
}
export const hist = (ctx: Ctx, text: string, by = ctx.actor): HistoryEntry => ({ at: new Date().toISOString(), by, text });

/** Starting values match the browser mock, so numbering looks the same (EST-1001, INV-1001, PO-2001...). */
export const COUNTER_START: Record<string, number> = { estimate: 1000, job: 0, co: 0, time: 0, invoice: 1000, receipt: 20000, payapp: 0, po: 2000, tm: 0, service: 0, rfi: 0 };
export async function next(ctx: Pick<Ctx, 'c'>, key: string): Promise<number> {
  const r = await ctx.c.query(
    `insert into counters (company_id, key, value) values (my_company(), $1, $2)
     on conflict (company_id, key) do update set value = counters.value + 1 returning value`,
    [key, (COUNTER_START[key] ?? 0) + 1],
  );
  return r.rows[0].value as number;
}

/** Check-ins the board and snapshot carry: the last two weeks, plus any still open. */
export const RECENT_CLOCK_INS = `at > now() - interval '14 days' or ended_at is null`;
/** Crew alerts the snapshot carries: the last three days. */
export const RECENT_CREW_ALERTS = `at > now() - interval '3 days'`;

/** Load the collections a calculation needs, shaped like the browser's Database. */
export async function loadDb(ctx: Pick<Ctx, 'c'>, keys: Coll[]): Promise<Database> {
  const db = { version: 5, account: null, counters: {} } as unknown as Database;
  for (const k of keys) (db as unknown as Record<string, unknown>)[k] = await repo.list(ctx.c, k);
  for (const k of ALL_COLLS) if (!(k in db)) (db as unknown as Record<string, unknown>)[k] = [];
  return db;
}
export const ALL_COLLS: Coll[] = ['members', 'teams', 'commodities', 'assemblies', 'clients', 'projects', 'takeoffs', 'estimates', 'jobs', 'tasks',
  'changeOrders', 'timeEntries', 'clockIns', 'crewAlerts', 'invoices', 'payApps', 'purchaseOrders', 'bills', 'dailyReports', 'tmTickets', 'permits', 'calcs', 'activity', 'serviceSites', 'serviceTemplates', 'serviceCalls', 'fieldQuestions', 'fieldPlans'];

export const fmtMoney = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
