// Estimates, jobs, tasks, change orders and time. Business rules are ported line for line from src/api/index.ts.
import type { ChangeOrder, ClockIn, ClockSource, CrewAlert, Client, Estimate, Job, LostReason, Member, PayApp, Project, SOVLine, Task, TimeEntry } from '@shared/types';
import { distanceFt, phoneTime, round2, sovFromEstimates } from '@shared/calc';
import { today } from '@/lib/format';
import * as repo from '../db/repo';
import { bad, forbidden, notFound } from '../lib/errors';
import { type Ctx, hist, isAdmin, log, may, next, RECENT_CLOCK_INS, RECENT_CREW_ALERTS, requireOffice } from './ctx';
import { alertOnEnd, alertOnStart, type AlertDraft } from '@shared/crew';
import { pushCrewAlert } from './push';
import { notifyTimeDecision } from './timeNotices';
import { presentList, presentOne } from './present';
import { adjustmentNotes, applyLineOverrides, cleanAdjustments, EstimateInputError, versionOf } from '@shared/estimating';
import { randomUUID } from 'node:crypto';
import { addMinutes, approversFor, assertNoOverlap, checkEntry, checkInHours, cleanChangeRequest, localClock, overlapping, payroll, payrollCsv, SIGNED_OUT_REASON, span, TimeRuleError } from '@shared/timeRules';
import { cleanPrefs, isOn } from '@shared/notifications';
import { scheduleChanges } from '@shared/schedule';
import { config } from '../config';
import { htmlEmail, sendMail } from '../lib/mail';

const co = async (ctx: Ctx) => (await ctx.c.query('select default_labor_rate, default_markup_pct, default_tax_pct from companies where id = my_company()')).rows[0] as
  { default_labor_rate: number; default_markup_pct: number; default_tax_pct: number };

/* ------------------------------------------------------------------ estimates */
const ESTIMATE_STATUSES = ['Draft', 'Sent', 'Approved', 'Declined'] as const;
const LOST: LostReason[] = ['Price', 'Scope', 'Schedule', 'Relationship', 'No decision', 'Other'];
const estOut = (ctx: Ctx, e: Estimate) => presentOne(ctx, 'estimates', e);
const loadEst = (ctx: Ctx, id: string) => { requireOffice(ctx); return repo.get<Estimate>(ctx.c, 'estimates', id, { lock: true }); };

function checkLines(lines: unknown) {
  if (!Array.isArray(lines)) throw bad('lines must be a list');
  for (const l of lines as Record<string, unknown>[]) {
    if (typeof l?.id !== 'string' || typeof l.description !== 'string' || typeof l.qty !== 'number' || typeof l.unitCost !== 'number' || typeof l.laborHours !== 'number') {
      throw bad('Each estimate line needs a description, quantity, unit cost and labor hours');
    }
  }
}

export const estimates = {
  list: async (ctx: Ctx) => presentList(ctx, 'estimates', await repo.list<Estimate>(ctx.c, 'estimates')),
  get: async (ctx: Ctx, id: string) => { requireOffice(ctx); return estOut(ctx, await repo.get<Estimate>(ctx.c, 'estimates', id)); },
  async create(ctx: Ctx, data: unknown) {
    requireOffice(ctx);
    const d = repo.clean<Estimate>('estimates', data, { require: ['projectId'] });
    const p = await repo.get<Project>(ctx.c, 'projects', d.projectId!);
    const client = await repo.find<Client>(ctx.c, 'clients', p.clientId);
    const defaults = await co(ctx);
    const n = await next(ctx, 'estimate');
    const e = await repo.insert(ctx.c, 'estimates', {
      takeoffId: null, lines: [], ...d, number: `EST-${n}`, status: 'Draft', createdAt: today(), title: d.title ?? '',
      laborRate: client?.laborRate ?? defaults.default_labor_rate, markupPct: defaults.default_markup_pct, taxPct: defaults.default_tax_pct,
    } as Estimate);
    if (d.lines) checkLines(d.lines);
    await log(ctx, `Created ${e.number}`, { type: 'estimate', id: e.id });
    return estOut(ctx, e);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    const e = await loadEst(ctx, id);
    const p = repo.clean<Estimate>('estimates', patch);
    if (e.jobId && (p.lines || p.adjustments !== undefined)) throw bad('This estimate is on a job. Use a change order for new scope.');
    const notes: string[] = [];
    try {
      if (p.lines) { checkLines(p.lines); const r = applyLineOverrides(e.lines, p.lines, ctx.actor); p.lines = r.lines; notes.push(...r.notes); }
      if (p.adjustments !== undefined) { const a = cleanAdjustments(p.adjustments); notes.push(...adjustmentNotes(e.adjustments, a)); p.adjustments = a; }
    } catch (err) { if (err instanceof EstimateInputError) throw bad(err.message); throw err; }
    Object.assign(e, p);
    if (notes.length) e.history = [...(e.history ?? []), ...notes.map((n) => hist(ctx, n))].slice(-500);
    return estOut(ctx, await repo.save(ctx.c, 'estimates', e));
  },
  /** Save a copy of the estimate as it stands, to compare or go back to later. */
  async saveVersion(ctx: Ctx, id: string, label: string) {
    const e = await loadEst(ctx, id);
    if ((e.versions?.length ?? 0) >= 100) throw bad('This estimate already has 100 saved versions');
    e.versions = [...(e.versions ?? []), versionOf(e, String(label ?? ''), ctx.actor, randomUUID())];
    e.history = [...(e.history ?? []), hist(ctx, `Saved version ${e.versions.length}: ${e.versions[e.versions.length - 1].label}`)];
    return estOut(ctx, await repo.save(ctx.c, 'estimates', e));
  },
  /** Go back to a saved version. What's there now is saved as a version first, so nothing is lost. */
  async restoreVersion(ctx: Ctx, id: string, versionId: string) {
    const e = await loadEst(ctx, id);
    if (e.jobId) throw bad('This estimate is on a job. Use a change order for new scope.');
    const v = e.versions?.find((x) => x.id === versionId);
    if (!v) throw notFound('Version');
    e.versions = [...(e.versions ?? []), versionOf(e, `Before going back to version ${v.no}`, ctx.actor, randomUUID())];
    Object.assign(e, { lines: v.lines, laborRate: v.laborRate, markupPct: v.markupPct, taxPct: v.taxPct, adjustments: v.adjustments ?? {} });
    e.history = [...(e.history ?? []), hist(ctx, `Went back to version ${v.no} (${v.label})`)];
    return estOut(ctx, await repo.save(ctx.c, 'estimates', e));
  },
  async setStatus(ctx: Ctx, id: string, status: Estimate['status']) {
    const e = await loadEst(ctx, id);
    if (!ESTIMATE_STATUSES.includes(status)) throw bad('Unknown status');
    if (status === 'Sent' && e.status !== 'Sent') e.versions = [...(e.versions ?? []), versionOf(e, 'Sent to the client', ctx.actor, randomUUID())];
    e.status = status;
    if (status === 'Sent') e.sentAt = today();
    if (status === 'Draft') e.outcome = undefined;
    await repo.save(ctx.c, 'estimates', e);
    await log(ctx, `${e.number} marked ${status.toLowerCase()}`, { type: 'estimate', id });
    return estOut(ctx, e);
  },
  /** Record the bid result. Won approves the estimate; lost keeps the reason for win/loss reporting. */
  async setOutcome(ctx: Ctx, id: string, won: boolean, reason?: LostReason, note?: string) {
    const e = await loadEst(ctx, id);
    if (!won && !reason) throw bad('Pick a reason so win/loss reports stay useful', 'reason');
    if (reason && !LOST.includes(reason)) throw bad('Unknown reason', 'reason');
    if (won) e.versions = [...(e.versions ?? []), versionOf(e, 'Approved by the client', ctx.actor, randomUUID())];
    e.status = won ? 'Approved' : 'Declined';
    e.outcome = { at: today(), ...(won ? {} : { reason }), ...(note ? { note: String(note).slice(0, 2000) } : {}) };
    await repo.save(ctx.c, 'estimates', e);
    await log(ctx, won ? `Won ${e.number}` : `Lost ${e.number} (${reason})`, { type: 'estimate', id });
    return estOut(ctx, e);
  },
  async duplicate(ctx: Ctx, id: string) {
    const src = await loadEst(ctx, id);
    const n = await next(ctx, 'estimate');
    const { id: _id, jobId: _j, sentAt: _s, outcome: _o, ...rest } = src;
    const e = await repo.insert(ctx.c, 'estimates', { ...rest, versions: [] as Estimate['versions'], history: [] as Estimate['history'], number: `EST-${n}`, status: 'Draft', createdAt: today(), title: src.title + ' (copy)' } as Estimate);
    await log(ctx, `Duplicated ${src.number} as ${e.number}`, { type: 'estimate', id: e.id });
    return estOut(ctx, e);
  },
  async remove(ctx: Ctx, id: string) {
    const e = await loadEst(ctx, id);
    if (e.jobId) throw bad('This estimate is on a job and cannot be deleted');
    await ctx.c.query('update takeoffs set estimate_id = null where estimate_id = $1', [id]);
    await repo.remove(ctx.c, 'estimates', id);
    await log(ctx, `Deleted ${e.number}`);
    return true;
  },
};

/* ------------------------------------------------------------------ jobs */
const jobOut = (ctx: Ctx, j: Job) => presentOne(ctx, 'jobs', j);

/** A check-in fence: a real place and a sensible radius. */
function fence(g: unknown): Job['geofence'] {
  const f = (g ?? {}) as Record<string, unknown>;
  const lat = Number(f.lat), lng = Number(f.lng), radiusFt = Math.round(Number(f.radiusFt));
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) throw bad('That location is not valid', 'geofence');
  if (!Number.isFinite(radiusFt) || radiusFt < 50 || radiusFt > 5280) throw bad('The fence radius must be between 50 ft and 1 mile', 'geofence');
  return { lat, lng, radiusFt };
}

export const jobs = {
  /**
   * Job-specific access: a field role without seeCrew (journeyman, apprentice) sees only the jobs they are on —
   * on the crew, on their team, or with a task or time entry of their own. A foreman sees every job.
   */
  list: async (ctx: Ctx) => {
    const all = await repo.list<Job>(ctx.c, 'jobs');
    if (!ctx.field || may(ctx, 'seeCrew')) return presentList(ctx, 'jobs', all);
    const mine = new Set<string>((await ctx.c.query(
      `select job_id from tasks where assignee_id = $1 or foreman_id = $1 union select job_id from time_entries where member_id = $1`,
      [ctx.member.id],
    )).rows.map((r) => r.job_id as string));
    return presentList(ctx, 'jobs', all.filter((j) => j.memberIds.includes(ctx.member.id) || (!!j.teamId && j.teamId === ctx.member.teamId) || mine.has(j.id)));
  },
  get: async (ctx: Ctx, id: string) => {
    const j = await repo.get<Job>(ctx.c, 'jobs', id);
    if (ctx.field && !may(ctx, 'seeCrew') && !j.memberIds.includes(ctx.member.id) && !(j.teamId && j.teamId === ctx.member.teamId)
      && !(await ctx.c.query(`select 1 from tasks where job_id = $1 and (assignee_id = $2 or foreman_id = $2) union select 1 from time_entries where job_id = $1 and member_id = $2 limit 1`, [id, ctx.member.id])).rowCount)
      throw notFound('Job');
    return jobOut(ctx, j);
  },
  async create(ctx: Ctx, data: unknown) {
    requireOffice(ctx);
    const d = repo.clean<Job>('jobs', data, { require: ['name', 'projectId', 'startDate', 'endDate'], allow: ['billing', 'retainagePct', 'sov'] });
    if (d.endDate! < d.startDate!) throw bad('End date must be after the start date', 'endDate');
    const p = await repo.get<Project>(ctx.c, 'projects', d.projectId!);
    const n = await next(ctx, 'job');
    const j = await repo.insert(ctx.c, 'jobs', {
      estimateIds: [], siteAddress: p.address ?? '', teamId: null, memberIds: [], type: 'Commercial', description: '', ...d,
      number: `JOB-${String(n).padStart(3, '0')}`, status: 'Scheduled', createdAt: today(), geofence: d.geofence ? fence(d.geofence) : { lat: 39.96, lng: -82.99, radiusFt: 500 },
    } as Job);
    for (const eid of j.estimateIds) await ctx.c.query(`update estimates set job_id = $2, status = 'Approved' where id = $1`, [eid, j.id]);
    if (p.status === 'Bidding') await ctx.c.query(`update projects set status = 'Active' where id = $1`, [p.id]);
    await log(ctx, `Created job ${j.number} ${j.name}`, { type: 'job', id: j.id });
    return jobOut(ctx, j);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    const j = await repo.get<Job>(ctx.c, 'jobs', id, { lock: true });
    const p = repo.clean<Job>('jobs', patch);
    if (ctx.field) {
      // The crew can move a job along (Scheduled -> In Progress), and a foreman can set the check-in fence. Nothing else.
      const keys = Object.keys(p);
      if (keys.some((k) => k !== 'status' && k !== 'geofence')) throw forbidden('That is handled by the office');
      if (p.geofence && !may(ctx, 'setFence')) throw forbidden('Ask your foreman to set the check-in fence');
    }
    if (p.geofence) p.geofence = fence(p.geofence);
    const before = j.status;
    const prevMemberIds = j.memberIds;
    const addedEstimates = (p.estimateIds ?? []).filter((e) => !j.estimateIds.includes(e));
    Object.assign(j, p);
    if (j.endDate < j.startDate) throw bad('End date must be after the start date', 'endDate');
    const saved = await repo.save(ctx.c, 'jobs', j);
    for (const eid of addedEstimates) await ctx.c.query(`update estimates set job_id = $2, status = 'Approved' where id = $1`, [eid, id]);
    if (p.status && p.status !== before) await log(ctx, `${j.number} moved to ${p.status}`, { type: 'job', id });
    if (p.geofence) await log(ctx, `${j.number} check-in fence set (${p.geofence.radiusFt} ft)`, { type: 'job', id });
    // Someone taken off the crew keeps their history, but open tasks still pointing at them move to
    // whoever's left so the job doesn't quietly keep depending on someone no longer on it.
    if (p.memberIds) {
      const removed = prevMemberIds.filter((m) => !p.memberIds!.includes(m));
      if (removed.length) {
        const crew = p.memberIds.length ? await repo.list<Member>(ctx.c, 'members', 'id = any($1)', [p.memberIds]) : [];
        const newForeman = crew.find((m) => m.role === 'Foreman')?.id ?? null;
        const fallback = newForeman ?? p.memberIds[0] ?? null;
        const openTasks = await repo.list<Task>(ctx.c, 'tasks', `job_id = $1 and status <> 'Done' and (assignee_id = any($2) or foreman_id = any($2))`, [id, removed]);
        for (const t of openTasks) {
          const next = { ...t };
          if (t.assigneeId && removed.includes(t.assigneeId)) next.assigneeId = fallback;
          if (t.foremanId && removed.includes(t.foremanId)) next.foremanId = newForeman;
          await repo.save(ctx.c, 'tasks', next);
        }
        if (openTasks.length) await log(ctx, `${j.number}: moved ${openTasks.length} open task${openTasks.length === 1 ? '' : 's'} off the crew change`, { type: 'job', id });
      }
    }
    return jobOut(ctx, saved);
  },
  /** Switch a job to AIA progress billing. With no lines given, the SOV is built from the job's estimates. */
  async setupSOV(ctx: Ctx, id: string, retainagePct: number, lines?: Omit<SOVLine, 'id'>[]) {
    requireOffice(ctx);
    const j = await repo.get<Job>(ctx.c, 'jobs', id, { lock: true });
    const submitted = (await ctx.c.query(`select 1 from pay_apps where job_id = $1 and status <> 'Draft' limit 1`, [id])).rowCount;
    if (submitted && lines) throw bad('A pay application was already submitted. The schedule of values is locked; use change orders.');
    if (typeof retainagePct !== 'number' || retainagePct < 0 || retainagePct > 20) throw bad('Retainage is usually 0–10%, and no more than 20%', 'retainagePct');
    if (lines !== undefined && (!Array.isArray(lines) || lines.some((l) => typeof l?.description !== 'string' || typeof l?.scheduledValue !== 'number'))) throw bad('Each line needs a description and a scheduled value');
    const ests = j.estimateIds.length ? await repo.list<Estimate>(ctx.c, 'estimates', 'id = any($1)', [j.estimateIds]) : [];
    const rows = lines ?? (j.sov?.length ? j.sov : sovFromEstimates(ests));
    j.billing = 'payapp';
    j.retainagePct = retainagePct;
    j.sov = rows.map((l, i) => ({
      id: 'id' in l && typeof (l as SOVLine).id === 'string' ? (l as SOVLine).id : crypto.randomUUID(),
      item: l.item || String(i + 1), description: l.description, costCode: l.costCode ?? '26-900', scheduledValue: round2(l.scheduledValue),
    }));
    await repo.save(ctx.c, 'jobs', j);
    await log(ctx, `Set up the schedule of values on ${j.number} (${j.sov.length} lines, ${retainagePct}% retainage)`, { type: 'job', id });
    return jobOut(ctx, j);
  },
  /** Not in the browser mock: remove a job that never started (no time, billing or purchasing against it). */
  async remove(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const j = await repo.get<Job>(ctx.c, 'jobs', id, { lock: true });
    for (const [t, what] of [['time_entries', 'time'], ['invoices', 'invoices'], ['pay_apps', 'pay applications'], ['purchase_orders', 'purchase orders'], ['change_orders', 'change orders'], ['bills', 'bills']]) {
      if ((await ctx.c.query(`select 1 from ${t} where job_id = $1 limit 1`, [id])).rowCount) throw bad(`${j.number} has ${what}. Put it on hold or complete it instead.`);
    }
    await ctx.c.query('update estimates set job_id = null where job_id = $1', [id]);
    await ctx.c.query('delete from tm_tickets where job_id = $1', [id]);
    await repo.remove(ctx.c, 'jobs', id);
    await log(ctx, `Deleted job ${j.number} ${j.name}`);
    return true;
  },
};

/* ------------------------------------------------------------------ tasks */
const taskOut = (ctx: Ctx, t: Task) => presentOne(ctx, 'tasks', t);
function checkChecklist(list: unknown) {
  if (list === undefined) return;
  if (!Array.isArray(list) || list.some((c) => typeof c?.id !== 'string' || typeof c?.label !== 'string' || typeof c?.done !== 'boolean')) throw bad('Checklist items need a label');
}

export const tasks = {
  /** Field roles without seeCrew (journeymen, apprentices) see only the tasks assigned to them. */
  list: async (ctx: Ctx) => {
    const all = await repo.list<Task>(ctx.c, 'tasks');
    return presentList(ctx, 'tasks', may(ctx, 'seeCrew') ? all : all.filter((t) => t.assigneeId === ctx.member.id));
  },
  async create(ctx: Ctx, data: unknown) {
    if (!may(ctx, 'manageTasks')) throw forbidden('Ask your foreman to add tasks');
    const d = repo.clean<Task>('tasks', data, { require: ['jobId', 'title', 'startDate', 'dueDate'] });
    checkChecklist(d.checklist);
    const job = await repo.get<Job>(ctx.c, 'jobs', d.jobId!);
    if (d.dueDate! < d.startDate!) throw bad('Due date must be after the start date', 'dueDate');
    const t = await repo.insert(ctx.c, 'tasks', { description: '', assigneeId: null, foremanId: null, plannedHours: 0, status: 'To do', checklist: [], ...d, createdAt: today() } as Task);
    const who = t.assigneeId ? await repo.find<Member>(ctx.c, 'members', t.assigneeId) : null;
    await log(ctx, `Assigned "${t.title}" to ${who?.name ?? 'nobody'} on ${job.name}`, { type: 'task', id: t.id });
    return taskOut(ctx, t);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    const t = await repo.get<Task>(ctx.c, 'tasks', id, { lock: true });
    const p = repo.clean<Task>('tasks', patch);
    checkChecklist(p.checklist);
    if (!may(ctx, 'manageTasks')) {
      if (Object.keys(p).some((k) => k !== 'status' && k !== 'checklist')) throw forbidden('You can update progress and the checklist. Ask your foreman for other changes.');
      if (t.assigneeId && t.assigneeId !== ctx.member.id) throw forbidden('This task is assigned to someone else');
    }
    if (p.status === 'Done' && t.status !== 'Done' && !may(ctx, 'completeTask')) throw forbidden('Ask your foreman or journeyman to mark the task complete');
    const before = t.status;
    const was = { startDate: t.startDate, dueDate: t.dueDate, assigneeId: t.assigneeId, foremanId: t.foremanId };
    Object.assign(t, p);
    if (t.dueDate < t.startDate) throw bad('Due date must be after the start date', 'dueDate');
    const saved = await repo.save(ctx.c, 'tasks', t);
    // Schedule history: every date and crew change on a task is recorded, and the person it now belongs to is told.
    const moves = scheduleChanges(was, t, await repo.list<Member>(ctx.c, 'members'));
    if (moves.length) {
      await log(ctx, `"${t.title}" ${moves.join('; ')}`, { type: 'task', id }, ctx.actor, t.assigneeId ?? null);
      if (was.assigneeId && t.assigneeId && was.assigneeId !== t.assigneeId)
        await log(ctx, `"${t.title}" was taken off ${(await repo.find<Member>(ctx.c, 'members', was.assigneeId))?.name ?? 'someone'}`, { type: 'task', id }, ctx.actor, was.assigneeId);
    }
    if (p.status && p.status !== before) {
      await log(ctx, `"${t.title}" moved to ${p.status}`, { type: 'task', id });
      if (p.status !== 'To do') await ctx.c.query(`update jobs set status = 'In Progress' where id = $1 and status = 'Scheduled'`, [t.jobId]);
    }
    return taskOut(ctx, saved);
  },
  async remove(ctx: Ctx, id: string) {
    if (!may(ctx, 'manageTasks')) throw forbidden('Ask your foreman to remove tasks');
    const t = await repo.get<Task>(ctx.c, 'tasks', id, { lock: true });
    if ((await ctx.c.query('select 1 from time_entries where task_id = $1 limit 1', [id])).rowCount) throw bad('This task has logged time and cannot be deleted');
    await repo.remove(ctx.c, 'tasks', id);
    await log(ctx, `Deleted task "${t.title}"`);
    return true;
  },
};

/* ------------------------------------------------------------------ change orders */
const coOut = (ctx: Ctx, x: ChangeOrder) => presentOne(ctx, 'changeOrders', x);
function checkMaterials(m: unknown) {
  if (m === undefined) return;
  if (!Array.isArray(m) || m.some((x) => typeof x?.id !== 'string' || typeof x?.description !== 'string' || typeof x?.qty !== 'number' || typeof x?.unitCost !== 'number')) {
    throw bad('Each material needs a description, quantity and unit cost');
  }
}
const CO_VERB: Record<ChangeOrder['status'], string> = { Draft: 'Returned to draft', Submitted: 'Submitted for client approval', Approved: 'Approved', Rejected: 'Rejected' };

export const changeOrders = {
  list: async (ctx: Ctx) => presentList(ctx, 'changeOrders', await repo.list<ChangeOrder>(ctx.c, 'changeOrders')),
  get: async (ctx: Ctx, id: string) => { requireOffice(ctx); return coOut(ctx, await repo.get<ChangeOrder>(ctx.c, 'changeOrders', id)); },
  async create(ctx: Ctx, data: unknown, submit: boolean) {
    requireOffice(ctx);
    const d = repo.clean<ChangeOrder>('changeOrders', data, { require: ['jobId', 'title', 'laborRate', 'markupPct'] });
    checkMaterials(d.materials);
    await repo.get<Job>(ctx.c, 'jobs', d.jobId!);
    const n = await next(ctx, 'co');
    const history = [hist(ctx, 'Change order created')];
    if (submit) history.unshift(hist(ctx, 'Submitted for client approval'));
    const x = await repo.insert(ctx.c, 'changeOrders', {
      reason: '', materials: [], laborHours: 0, requestedBy: ctx.actor, ...d,
      number: `CO-${String(n).padStart(3, '0')}`, status: submit ? 'Submitted' : 'Draft', createdAt: today(), history,
    } as ChangeOrder);
    await log(ctx, `${submit ? 'Submitted' : 'Drafted'} ${x.number}: ${x.title}`, { type: 'co', id: x.id });
    return coOut(ctx, x);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    requireOffice(ctx);
    const x = await repo.get<ChangeOrder>(ctx.c, 'changeOrders', id, { lock: true });
    if (x.status === 'Approved') throw bad('Approved change orders are locked');
    const p = repo.clean<ChangeOrder>('changeOrders', patch);
    checkMaterials(p.materials);
    Object.assign(x, p);
    x.history.unshift(hist(ctx, 'Change order edited'));
    return coOut(ctx, await repo.save(ctx.c, 'changeOrders', x));
  },
  async setStatus(ctx: Ctx, id: string, status: ChangeOrder['status'], note?: string) {
    requireOffice(ctx);
    const x = await repo.get<ChangeOrder>(ctx.c, 'changeOrders', id, { lock: true });
    const verb = CO_VERB[status];
    if (!verb) throw bad('Unknown status');
    if (x.invoiceId && status !== 'Approved') throw bad('This change order is billed on an invoice and stays approved');
    if (status !== 'Approved' && x.status === 'Approved') {
      const billed = (await ctx.c.query(`select 1 from pay_apps where job_id = $1 and status <> 'Draft' and lines @> $2::jsonb limit 1`, [x.jobId, JSON.stringify([{ sovId: `co:${id}` }])])).rowCount;
      if (billed) throw bad('This change order is billed on a pay application and stays approved');
    }
    x.status = status;
    x.history.unshift(hist(ctx, note ? `${verb}: ${String(note).slice(0, 1000)}` : verb));
    await repo.save(ctx.c, 'changeOrders', x);
    await log(ctx, `${verb} ${x.number}`, { type: 'co', id });
    return coOut(ctx, x);
  },
  async remove(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const x = await repo.get<ChangeOrder>(ctx.c, 'changeOrders', id, { lock: true });
    if (x.status !== 'Draft') throw bad('Only draft change orders can be deleted');
    await ctx.c.query(`update tm_tickets set co_id = null, status = 'Signed' where co_id = $1`, [id]);
    await repo.remove(ctx.c, 'changeOrders', id);
    return true;
  },
};

/* ------------------------------------------------------------------ time */
const timeOut = (ctx: Ctx, t: TimeEntry) => presentOne(ctx, 'timeEntries', t);
const TIME_STATUSES = ['Draft', 'Submitted', 'Approved', 'Rejected'] as const;
/** Journeymen and apprentices only touch their own time; a foreman can log for the crew. */
const ownOnly = (ctx: Ctx, memberId: string) => {
  if (!may(ctx, 'seeCrew') && memberId !== ctx.member.id) throw forbidden('You can only log your own time');
};

export { distanceFt };
/** Phones report fence crossings reliably only beyond about 100 m, so a smaller fence counts as this big (as on the phone). */
export const MIN_FENCE_FT = 330;
/** The calendar day of a moment in the company's time zone (COMPANY_TZ, default US Eastern, where Breeze's crews work). */
const companyTz = () => process.env.COMPANY_TZ || 'America/New_York';
export const localDate = (iso: string, tz = companyTz()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

/** The same person's time from the day before to the day after, to check a new or changed entry for overlaps. */
async function around(ctx: Ctx, memberId: string, date: string) {
  const r = await ctx.c.query(
    `select id, member_id, to_char(date, 'YYYY-MM-DD') as date, to_char(start_time, 'HH24:MI') as start, to_char(end_time, 'HH24:MI') as "end", status, number
       from time_entries where member_id = $1 and date between $2::date - 1 and $2::date + 1`, [memberId, date]);
  return r.rows.map((x) => ({ id: x.id as string, memberId: x.member_id as string, date: x.date as string, start: x.start as string, end: x.end as string, status: x.status as TimeEntry['status'], number: x.number as number }));
}
async function checkTime(ctx: Ctx, e: Pick<TimeEntry, 'memberId' | 'date' | 'start' | 'end' | 'breakMin'> & { id?: string }) {
  try {
    checkEntry(e);
    assertNoOverlap(await around(ctx, e.memberId, e.date), e);
  } catch (err) { if (err instanceof TimeRuleError) throw bad(err.message); throw err; }
}
/** On submit, tell whoever approves: the job's foremen, or the office when the job has no foreman. */
async function notifySubmitted(ctx: Ctx, entries: TimeEntry[]) {
  const members = await repo.list<Member>(ctx.c, 'members');
  const byJob = new Map<string, TimeEntry[]>();
  for (const e of entries) byJob.set(e.jobId, [...(byJob.get(e.jobId) ?? []), e]);
  for (const [jobId, list] of byJob) {
    const job = await repo.find<Job>(ctx.c, 'jobs', jobId);
    if (!job) continue;
    const who = approversFor(job, members, list[0].memberId);
    const names = who.members.map((m) => m.name).join(', ') || 'the office';
    await log(ctx, `${list.length === 1 ? `Time entry #${list[0].number}` : `${list.length} time entries`} on ${job.name} submitted, waiting on ${names}${who.office ? ' (no foreman on this job)' : ''}`, { type: 'time', id: list[0].id });
    for (const m of who.members) {
      if (!m.email || m.id === ctx.member.id) continue;
      const prefs = (await ctx.c.query('select prefs from notification_state where member_id = $1', [m.id])).rows[0]?.prefs;
      if (!isOn(cleanPrefs(prefs ?? {}), 'time')) continue;
      const text = `Hi ${m.name.split(' ')[0] || m.name},\n\n${ctx.actor} submitted ${list.length === 1 ? 'a time entry' : `${list.length} time entries`} on ${job.name} for your approval.`;
      try { await sendMail({ to: m.email, subject: 'Time waiting for your approval', text, html: htmlEmail(text, { label: 'Review time', url: `${config.appUrl}/time` }) }, ctx.log); }
      catch (err) { ctx.log.warn({ err }, 'time approval email failed'); }
    }
  }
}

/**
 * Hours for a check-in the phone will not send hours for: the office closed it, or the worker signed out of the Field
 * App while checked in. Submitted for approval like any other, or kept as a draft when it ran past 16 hours.
 */
async function timeFromCheckIn(ctx: Ctx, member: Member, c: ClockIn, by: string) {
  const h = checkInHours(c.at, c.endedAt!, companyTz());
  if (!h) return;
  // Already recorded (for example typed in by hand): nothing to add.
  if (overlapping(await around(ctx, member.id, h.date), { memberId: member.id, ...h }).length) return;
  const task = c.taskId ? await repo.find<Task>(ctx.c, 'tasks', c.taskId) : null;
  const job = await repo.get<Job>(ctx.c, 'jobs', c.jobId);
  const status: TimeEntry['status'] = h.draft ? 'Draft' : 'Submitted';
  const history = [hist(ctx, `Time entry made from the check-in: ${by}`)];
  if (status === 'Submitted') history.unshift(hist(ctx, 'Submitted for approval'));
  const t = await repo.insert(ctx.c, 'timeEntries', {
    memberId: member.id, jobId: c.jobId, taskId: c.taskId ?? null, date: h.date, start: h.start, end: h.end, breakMin: 0, billable: true,
    description: [task?.title ?? job.name, by, h.note].filter(Boolean).join(' · '), source: c.source === 'Auto' ? 'Mobile app (auto)' : 'Mobile app (geofenced)',
    status, number: await next(ctx, 'time'), history,
  } as unknown as TimeEntry);
  await ctx.c.query('update time_entries set clock_in_id = $2, location = (select location from clock_ins where id = $2) where id = $1', [t.id, c.id]);
  await log(ctx, `Time logged for ${member.name} on ${job.name}`, { type: 'time', id: t.id }, ctx.actor, member.id);
  if (status === 'Submitted') await notifySubmitted(ctx, [t]);
}

/**
 * The phone's own hours for a check-in that already became a time entry above: a phone that did not know the office had
 * checked its owner out. The two are one shift, so they are joined: the earlier of the two end times counts (the office
 * closed it, or the worker had already left with no signal), with the phone's break and notes. Null when it is not that.
 */
async function joinCheckInTime(ctx: Ctx, d: Partial<TimeEntry>): Promise<TimeEntry | null> {
  if (!d.source?.startsWith('Mobile app')) return null;
  const r = await ctx.c.query(
    `select t.id, c.id as clock_in, c.at, c.ended_at from time_entries t join clock_ins c on c.id = t.clock_in_id
      where t.member_id = $1 and t.job_id = $2 and t.date between $3::date - 1 and $3::date + 1`, [d.memberId, d.jobId, d.date]);
  if (!r.rows.length) return null;
  const start = Date.parse(`${d.date}T${d.start}:00Z`) / 60_000;
  const minutesOff = (at: unknown) => start - Math.floor(new Date(at as string).getTime() / 60_000);
  const sameClock = (at: unknown) => { const h = localClock(new Date(at as string).toISOString(), companyTz()); return h.date === d.date && h.time === d.start; };
  // The same check-in began at the same minute. A phone in another US time zone is whole hours off, so that is accepted
  // only when no check-in of theirs began at this time in the company's own zone.
  const began = await ctx.c.query(`select at from clock_ins where member_id = $1 and at between $2::date - 1 and $2::date + 2`, [d.memberId, d.date]);
  const exact = began.rows.some((x) => sameClock(x.at));
  for (const row of r.rows) {
    const diff = minutesOff(row.at);
    if (exact ? !sameClock(row.at) : diff % 60 !== 0 || diff < -11 * 60 || diff > 0) continue;
    const t = await repo.get<TimeEntry>(ctx.c, 'timeEntries', row.id as string, { lock: true });
    const [a, b] = span(d as TimeEntry);
    const phoneMin = b - a;
    const officeMin = Math.round((new Date(row.ended_at as string).getTime() - new Date(row.at as string).getTime()) / 60_000);
    const said = `The phone reported ${d.start}–${d.end}${d.breakMin ? `, ${d.breakMin} min break` : ''}`;
    // Approved, turned down or corrected since: that decision stands, and what the phone said is kept in the history.
    const made = checkInHours(new Date(row.at as string).toISOString(), new Date(row.ended_at as string).toISOString(), companyTz());
    if (t.status === 'Approved' || t.status === 'Rejected' || made?.start !== t.start || made.end !== t.end) {
      t.history.unshift(hist(ctx, `${said}. This entry was already ${t.status === 'Approved' ? 'approved' : t.status === 'Rejected' ? 'rejected' : 'corrected'}, so it was not changed`));
      return repo.save(ctx.c, 'timeEntries', t);
    }
    const min = Math.min(phoneMin, officeMin, 16 * 60);
    const end = addMinutes(d.start!, min);
    const breakMin = Math.max(0, Math.min(d.breakMin ?? 0, min - 1));
    if (d.start === end || min <= 0) return null;
    Object.assign(t, { date: d.date, start: d.start, end, breakMin, taskId: d.taskId ?? t.taskId, description: [d.description, t.description.split(' · ').slice(1).join(' · ')].filter(Boolean).join(' · ') });
    if (t.status === 'Draft' && phoneMin < 16 * 60) t.status = 'Submitted';
    t.history.unshift(hist(ctx, `${said}. Joined with the office's check-out: ${t.start}–${t.end}`));
    if (phoneMin < officeMin) await ctx.c.query(`update clock_ins set ended_at = at + make_interval(mins => $2::int) where id = $1`, [row.clock_in, phoneMin]);
    return repo.save(ctx.c, 'timeEntries', t);
  }
  return null;
}

export const time = {
  list: async (ctx: Ctx) => presentList(ctx, 'timeEntries', await repo.list<TimeEntry>(ctx.c, 'timeEntries')),
  async get(ctx: Ctx, id: string) {
    const t = await repo.get<TimeEntry>(ctx.c, 'timeEntries', id);
    if (!may(ctx, 'seeCrew') && t.memberId !== ctx.member.id) throw notFound('Time entry');
    return timeOut(ctx, t);
  },
  async create(ctx: Ctx, data: unknown) {
    const raw = (data ?? {}) as Record<string, unknown>;
    const d = repo.clean<TimeEntry>('timeEntries', data, { require: ['memberId', 'jobId', 'date', 'start', 'end'] });
    ownOnly(ctx, d.memberId!);
    const status = (raw.status ?? 'Draft') as TimeEntry['status'];
    if (status !== 'Draft' && status !== 'Submitted' && !may(ctx, 'approveTime')) throw forbidden('Time is approved by the office');
    if (!TIME_STATUSES.includes(status)) throw bad('Unknown status');
    const job = await repo.get<Job>(ctx.c, 'jobs', d.jobId!);
    const m = await repo.get<Member>(ctx.c, 'members', d.memberId!);
    const joined = await joinCheckInTime(ctx, d);
    if (joined) return timeOut(ctx, joined);
    await checkTime(ctx, { memberId: d.memberId!, date: d.date!, start: d.start!, end: d.end!, breakMin: d.breakMin ?? 0 });
    const source = d.source ?? 'Web';
    // Geofenced punches from the Field App may carry the phone's location; keep it with the entry for the office.
    let location: Record<string, unknown> | null = null;
    const loc = raw.location as { lat?: number; lng?: number; accuracyFt?: number } | undefined;
    if (loc && typeof loc.lat === 'number' && typeof loc.lng === 'number') {
      const dist = distanceFt(loc as { lat: number; lng: number }, job.geofence);
      location = { lat: loc.lat, lng: loc.lng, accuracyFt: loc.accuracyFt ?? null, distanceFt: dist, inside: dist <= job.geofence.radiusFt };
    }
    const n = await next(ctx, 'time');
    const history = [hist(ctx, source === 'Web' ? 'Time entry logged' : 'Time entry logged from the Field App')];
    if (status === 'Submitted') history.unshift(hist(ctx, 'Submitted for approval'));
    const t = await repo.insert(ctx.c, 'timeEntries', { taskId: null, breakMin: 0, billable: true, description: '', ...d, source, status, number: n, history } as TimeEntry);
    if (location) await ctx.c.query('update time_entries set location = $2 where id = $1', [t.id, JSON.stringify(location)]);
    await log(ctx, `Time logged for ${m.name} on ${job.name}`, { type: 'time', id: t.id }, ctx.actor, m.id);
    if (status === 'Submitted') await notifySubmitted(ctx, [t]);
    return timeOut(ctx, t);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    const t = await repo.get<TimeEntry>(ctx.c, 'timeEntries', id, { lock: true });
    ownOnly(ctx, t.memberId);
    if (t.status === 'Approved') throw bad('Approved time is locked');
    const p = repo.clean<TimeEntry>('timeEntries', patch);
    if (p.memberId) ownOnly(ctx, p.memberId);
    const status = (patch as Record<string, unknown>)?.status as TimeEntry['status'] | undefined;
    const was = `${t.date} ${t.start}–${t.end}, ${t.breakMin} min break`;
    Object.assign(t, p);
    await checkTime(ctx, t);
    const wasStatus = t.status;
    if (status === 'Draft' || status === 'Submitted') t.status = status;
    const now = `${t.date} ${t.start}–${t.end}, ${t.breakMin} min break`;
    t.history.unshift(hist(ctx, now !== was ? `Time entry edited: was ${was}, now ${now}` : 'Time entry edited'));
    const saved = await repo.save(ctx.c, 'timeEntries', t);
    if (t.status === 'Submitted' && wasStatus !== 'Submitted') await notifySubmitted(ctx, [t]);
    return timeOut(ctx, saved);
  },
  async setStatus(ctx: Ctx, ids: string[], status: TimeEntry['status'], note?: string) {
    if (!Array.isArray(ids) || !ids.length) throw bad('Pick time entries');
    if (!TIME_STATUSES.includes(status)) throw bad('Unknown status');
    if ((status === 'Approved' || status === 'Rejected') && !may(ctx, 'approveTime')) throw forbidden('Time is approved by your foreman or the office');
    const changed: TimeEntry[] = [];
    for (const id of ids) {
      const t = await repo.get<TimeEntry>(ctx.c, 'timeEntries', id, { lock: true });
      ownOnly(ctx, t.memberId);
      if (t.status === 'Approved' && status !== 'Approved' && ctx.field) throw bad('Approved time is locked');
      if ((status === 'Approved' || status === 'Rejected') && t.memberId === ctx.member.id && !isAdmin(ctx)) throw forbidden('Your own time is approved by someone else: your foreman or the office');
      const was = t.status;
      t.status = status;
      t.history.unshift(hist(ctx, `${status === 'Submitted' ? 'Submitted for approval' : status}${note ? `: ${String(note).slice(0, 1000)}` : ''}`));
      await repo.save(ctx.c, 'timeEntries', t);
      if (was !== status) changed.push(t);
    }
    // Approvals and rejections tell each person once, however many of their entries were in the batch.
    if ((status === 'Approved' || status === 'Rejected') && changed.length) await notifyTimeDecision(ctx, changed, status, note ? String(note).slice(0, 1000) : '');
    else if (status === 'Submitted' && changed.length) await notifySubmitted(ctx, changed);
    else await log(ctx, `${status} ${ids.length} time entr${ids.length === 1 ? 'y' : 'ies'}`);
    return true;
  },
  /** A worker asks to change time that's already submitted or approved. The original stays until someone decides. */
  async requestChange(ctx: Ctx, id: string, body: unknown) {
    const t = await repo.get<TimeEntry>(ctx.c, 'timeEntries', id, { lock: true });
    ownOnly(ctx, t.memberId);
    if (t.status === 'Draft' || t.status === 'Rejected') throw bad('This time can still be edited directly');
    let req;
    try { req = cleanChangeRequest(body, t, ctx.actor); } catch (err) { if (err instanceof TimeRuleError) throw bad(err.message); throw err; }
    if (req.jobId !== t.jobId) await repo.get<Job>(ctx.c, 'jobs', req.jobId);
    await checkTime(ctx, { id: t.id, memberId: t.memberId, date: t.date, start: req.start, end: req.end, breakMin: req.breakMin });
    t.changeRequest = req;
    t.history.unshift(hist(ctx, `Asked to change to ${req.start}–${req.end}, ${req.breakMin} min break: ${req.reason}`));
    const saved = await repo.save(ctx.c, 'timeEntries', t);
    const job = await repo.get<Job>(ctx.c, 'jobs', t.jobId);
    const who = approversFor(job, await repo.list<Member>(ctx.c, 'members'), t.memberId);
    await log(ctx, `${ctx.actor} asked to change time entry #${t.number}: ${req.reason}. Waiting on ${who.members.map((m) => m.name).join(', ') || 'the office'}`, { type: 'time', id: t.id });
    return timeOut(ctx, saved);
  },
  /** Approve or turn down a change request. Approving applies it and keeps the old times in the history. */
  async decideChange(ctx: Ctx, id: string, approve: boolean, note?: string) {
    if (!may(ctx, 'approveTime')) throw forbidden('Time changes are approved by your foreman or the office');
    const t = await repo.get<TimeEntry>(ctx.c, 'timeEntries', id, { lock: true });
    const req = t.changeRequest;
    if (!req) throw bad('There is no change request on this entry');
    if (t.memberId === ctx.member.id && !isAdmin(ctx)) throw forbidden('A change to your own time is decided by someone else: your foreman or the office');
    const n = note ? `: ${String(note).slice(0, 500)}` : '';
    if (approve) {
      await checkTime(ctx, { id: t.id, memberId: t.memberId, date: t.date, start: req.start, end: req.end, breakMin: req.breakMin });
      t.history.unshift(hist(ctx, `Change approved (asked by ${req.by}: ${req.reason}). Was ${t.start}–${t.end}, ${t.breakMin} min break${req.jobId !== t.jobId ? ', on another job' : ''}; now ${req.start}–${req.end}, ${req.breakMin} min break${n}`));
      Object.assign(t, { start: req.start, end: req.end, breakMin: req.breakMin, jobId: req.jobId });
    } else t.history.unshift(hist(ctx, `Change turned down${n}`));
    t.changeRequest = null;
    const saved = await repo.save(ctx.c, 'timeEntries', t);
    await log(ctx, `${approve ? 'Approved' : 'Turned down'} the change to time entry #${t.number}${n}`, { type: 'time', id: t.id }, ctx.actor, t.memberId);
    return timeOut(ctx, saved);
  },
  /** Approved time for payroll: regular and overtime hours per person per week, by job, with a CSV. */
  async payroll(ctx: Ctx, from: string, to: string) {
    requireOffice(ctx);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(to ?? '') || from > to) throw bad('Pick a date range');
    const [entries, members, jobs] = await Promise.all([repo.list<TimeEntry>(ctx.c, 'timeEntries'), repo.list<Member>(ctx.c, 'members'), repo.list<Job>(ctx.c, 'jobs')]);
    const r = payroll(entries, members, from, to);
    return { rows: r.rows, notReady: r.notReady.map((e) => ({ id: e.id, number: e.number, memberId: e.memberId, date: e.date, status: e.status })), overlaps: r.overlaps.map((e) => e.id), csv: payrollCsv(r.rows, jobs) };
  },
  async remove(ctx: Ctx, id: string) {
    const t = await repo.get<TimeEntry>(ctx.c, 'timeEntries', id, { lock: true });
    ownOnly(ctx, t.memberId);
    if (t.status === 'Approved') throw bad('Approved time cannot be deleted');
    await repo.remove(ctx.c, 'timeEntries', id);
    return true;
  },
  /** Field App check-in: is this phone inside the job's geofence? */
  async checkGeofence(ctx: Ctx, jobId: string, lat: number, lng: number) {
    if (typeof lat !== 'number' || typeof lng !== 'number') throw bad('Location is required');
    const job = await repo.get<Job>(ctx.c, 'jobs', jobId);
    const distance = distanceFt({ lat, lng }, job.geofence);
    return { inside: distance <= job.geofence.radiusFt, distanceFt: distance, radiusFt: job.geofence.radiusFt };
  },
};

/* ------------------------------------------------------------------ clock-ins: who is on site right now */
const ciOut = (ctx: Ctx, c: ClockIn) => presentOne(ctx, 'clockIns', c);
const reasonOf = (r: unknown) => (typeof r === 'string' && r.trim() ? r.trim().slice(0, 200) : null);
const sourceOf = (s: unknown): ClockSource => (s === 'Auto' ? 'Auto' : 'Manual');

/** Records an alert for managers and sends it to their phones. */
async function raise(ctx: Ctx, memberId: string, d: AlertDraft | null, at: string) {
  if (!d) return;
  const a = await repo.insert(ctx.c, 'crewAlerts', { ...d, memberId, at } as unknown as CrewAlert);
  await pushCrewAlert(ctx, a);
}

/** Closes whatever this person has open. Returns the rows closed (normally one). */
async function closeOpen(ctx: Ctx, member: Member, at: string, how: { source: ClockSource; reason: string | null; nextJobId: string | null }, alert = true) {
  // Only check-ins that started before this moment: one sent late from a phone's queue must not close a later one.
  const r = await ctx.c.query(
    `update clock_ins set ended_at = $2::timestamptz, end_source = $3, end_reason = $4,
       next_job_id = case when $5::uuid is not null and $5::uuid <> job_id then $5::uuid else null end
     where member_id = $1 and ended_at is null and at <= $2::timestamptz returning id`,
    [member.id, at, how.source, how.reason, how.nextJobId],
  );
  const closed: ClockIn[] = [];
  for (const row of r.rows) closed.push(await repo.get<ClockIn>(ctx.c, 'clockIns', row.id as string));
  if (alert) {
    const jobs = await repo.list<Job>(ctx.c, 'jobs', 'id = any($1)', [closed.flatMap((c) => [c.jobId, c.nextJobId].filter(Boolean))]);
    for (const c of closed) await raise(ctx, member.id, alertOnEnd({ jobs }, member, c), c.endedAt!);
  }
  return closed;
}

export const clockIns = {
  list: async (ctx: Ctx) => presentList(ctx, 'clockIns', await repo.list<ClockIn>(ctx.c, 'clockIns', RECENT_CLOCK_INS)),
  /**
   * The Field App checked someone in (sent the moment it happens, or when signal returns), by hand or automatically on
   * arriving inside the fence. A check-in they left open somewhere else is closed: that's a switch between jobs.
   */
  async start(ctx: Ctx, data: unknown) {
    const d = (data ?? {}) as { memberId?: string; jobId?: string; taskId?: string | null; at?: string; location?: { lat?: unknown; lng?: unknown; accuracyFt?: unknown } | null; source?: unknown; reason?: unknown };
    const memberId = d.memberId ?? ctx.member.id;
    if (ctx.field && memberId !== ctx.member.id) throw forbidden('You can only check yourself in');
    const member = await repo.get<Member>(ctx.c, 'members', memberId);
    const job = await repo.get<Job>(ctx.c, 'jobs', String(d.jobId ?? ''));
    const taskId = d.taskId ? (await repo.get<Task>(ctx.c, 'tasks', d.taskId)).id : null;
    const at = phoneTime(d.at);
    const source = sourceOf(d.source);
    const reason = reasonOf(d.reason);
    let location: ClockIn['location'] = null;
    const loc = d.location;
    if (loc && typeof loc.lat === 'number' && typeof loc.lng === 'number' && Math.abs(loc.lat) <= 90 && Math.abs(loc.lng) <= 180) {
      const dist = distanceFt({ lat: loc.lat, lng: loc.lng }, job.geofence);
      const acc = typeof loc.accuracyFt === 'number' && loc.accuracyFt >= 0 ? Math.round(loc.accuracyFt) : null;
      // The same rule as the phone: small fences get the room phones need to report a crossing, plus the fix's accuracy.
      location = { lat: loc.lat, lng: loc.lng, accuracyFt: acc, distanceFt: dist, inside: dist <= Math.max(job.geofence.radiusFt, MIN_FENCE_FT) + Math.min(acc ?? 0, 150) };
    }
    // The job they last worked earlier in this shift, before this check-in (for the "arrived from" alert).
    const prior = await ctx.c.query(
      `select job_id from clock_ins where member_id = $1 and at <= $2::timestamptz and coalesce(ended_at, $2::timestamptz) > $2::timestamptz - interval '16 hours'
       order by at desc limit 1`, [member.id, at]);
    // The arrival alert below covers the move, so closing the old check-in doesn't raise its own.
    await closeOpen(ctx, member, at, { source, reason, nextJobId: job.id }, false);
    // Sent late (from a phone's queue) after a later check-in already reached us: it ended when that one began.
    const later = await ctx.c.query(`select min(at) as at from clock_ins where member_id = $1 and at > $2::timestamptz`, [member.id, at]);
    const endedAt = later.rows[0]?.at ? new Date(later.rows[0].at).toISOString() : null;
    const c = await repo.insert(ctx.c, 'clockIns', { memberId: member.id, jobId: job.id, taskId, at, endedAt, location: null, source, reason } as unknown as ClockIn);
    if (location) await ctx.c.query('update clock_ins set location = $2 where id = $1', [c.id, JSON.stringify(location)]);
    const tasks = await repo.list<Task>(ctx.c, 'tasks', 'assignee_id = $1', [member.id]);
    // Checked against the schedule of the day the check-in happened (in the company's time zone), not the server's today.
    if (!endedAt) await raise(ctx, member.id, alertOnStart({ jobs: [job, ...(await repo.list<Job>(ctx.c, 'jobs', 'id = $1', [prior.rows[0]?.job_id ?? job.id]))], tasks }, member, { jobId: job.id, source, reason }, prior.rows[0]?.job_id ?? null, localDate(at)), at);
    await log(ctx, `${member.name} checked in at ${job.name}${source === 'Auto' ? ' (automatic)' : ''}${location && !location.inside ? ' (outside the fence)' : ''}`, { type: 'job', id: job.id });
    return ciOut(ctx, { ...c, location });
  },
  /**
   * Checked out from the Field App (by hand, or automatically on leaving the fence), or closed by the office for
   * someone who forgot. nextJobId and reason record a switch to another job. Returns how many were open.
   */
  async end(ctx: Ctx, data: unknown) {
    const d = (data ?? {}) as { memberId?: string; at?: string; source?: unknown; reason?: unknown; nextJobId?: unknown };
    const memberId = d.memberId ?? ctx.member.id;
    const office = memberId !== ctx.member.id;
    if (office) requireOffice(ctx);
    const member = await repo.get<Member>(ctx.c, 'members', memberId);
    const nextJobId = typeof d.nextJobId === 'string' && d.nextJobId ? (await repo.get<Job>(ctx.c, 'jobs', d.nextJobId)).id : null;
    const closed = await closeOpen(ctx, member, phoneTime(d.at), { source: office ? 'Office' : sourceOf(d.source), reason: reasonOf(d.reason), nextJobId });
    const reason = reasonOf(d.reason);
    if (office || reason === SIGNED_OUT_REASON) for (const c of closed) await timeFromCheckIn(ctx, member, c, office ? `Checked out by ${ctx.actor}` : 'Signed out of the Field App');
    if (closed.length) await log(ctx, office ? `${member.name} checked out by ${ctx.actor}` : `${member.name} checked out${sourceOf(d.source) === 'Auto' ? ' (left the site)' : ''}`, { type: 'job', id: closed[0].jobId });
    return closed.length;
  },
};

/** What managers are told about the crew. The office only. */
export const crewAlerts = {
  list: async (ctx: Ctx) => presentList(ctx, 'crewAlerts', await repo.list<CrewAlert>(ctx.c, 'crewAlerts', RECENT_CREW_ALERTS)),
};

export type { PayApp };
