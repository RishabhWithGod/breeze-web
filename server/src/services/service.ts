// Service calls: customer sites, repeat-call templates and the calls themselves. Same rules as the browser mock in
// src/api/index.ts, from src/api/service.ts. Techs see and work the calls they're on; the office (or a foreman)
// reviews finished work, and only approved work goes on an invoice.
import type { Client, COMaterial, Commodity, Invoice, Member, ServiceCall, ServiceSite, ServiceStatus, ServiceTemplate } from '@shared/types';
import { assertCanMove, assertUniqueStore, cleanServiceMaterials, cleanSite, cleanTemplate, cleanVisit, fromTemplate, SERVICE_PRIORITIES, serviceInvoiceLines, serviceTotals, ServiceRuleError } from '@shared/service';
import { addDays, today } from '@/lib/format';
import * as repo from '../db/repo';
import { bad, forbidden, notFound } from '../lib/errors';
import { type Ctx, fmtMoney, hist, log, next, requireOffice } from './ctx';
import { presentList, presentOne } from './present';
import { storePhotos, type StoredPhoto } from './files';
import { invoices } from './billing';

const rule = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e) { if (e instanceof ServiceRuleError) throw bad(e.message); throw e; }
};
const supervisor = (ctx: Ctx) => !ctx.field || ctx.role === 'Foreman';
const onCall = (ctx: Ctx, c: ServiceCall) => !ctx.field || ctx.role === 'Foreman' || c.techIds.includes(ctx.member.id);
const out = (ctx: Ctx, c: ServiceCall) => presentOne(ctx, 'serviceCalls', c);
async function getCall(ctx: Ctx, id: string, lock = false) {
  const c = await repo.get<ServiceCall>(ctx.c, 'serviceCalls', id, { lock });
  if (!onCall(ctx, c)) throw notFound('Service call');
  return c;
}
async function laborRate(ctx: Ctx, clientId: string) {
  const cl = await repo.get<Client>(ctx.c, 'clients', clientId);
  if (cl.laborRate > 0) return cl.laborRate;
  return Number((await ctx.c.query('select default_labor_rate r from companies where id = my_company()')).rows[0].r) || 0;
}
/** Field roles don't see costs, so material they add is priced from the price list, and lines they kept keep their cost. */
async function priceMaterials(ctx: Ctx, materials: COMaterial[], existing: COMaterial[] = []) {
  if (!ctx.field) return materials;
  const list = await repo.list<Commodity>(ctx.c, 'commodities');
  return materials.map((m) => {
    const before = existing.find((e) => e.id === m.id);
    if (before && before.description === m.description) return { ...m, unitCost: before.unitCost };
    return { ...m, unitCost: list.find((x) => x.name.toLowerCase() === m.description.toLowerCase())?.unitCost ?? 0 };
  });
}
async function checkTechs(ctx: Ctx, ids: unknown) {
  if (!Array.isArray(ids)) return [];
  const members = await repo.list<Member>(ctx.c, 'members');
  for (const id of ids) if (!members.some((m) => m.id === id && m.status === 'Active')) throw bad('Pick active team members as techs', 'techIds');
  return [...new Set(ids as string[])];
}

/* ------------------------------------------------------------------ sites */
export const serviceSites = {
  list: async (ctx: Ctx) => presentList(ctx, 'serviceSites', await repo.list<ServiceSite>(ctx.c, 'serviceSites')),
  async create(ctx: Ctx, data: unknown) {
    requireOffice(ctx);
    const d = await rule(() => cleanSite(data));
    const client = await repo.get<Client>(ctx.c, 'clients', d.clientId);
    await rule(async () => assertUniqueStore(await repo.list<ServiceSite>(ctx.c, 'serviceSites'), d));
    const s = await repo.insert(ctx.c, 'serviceSites', { ...d, createdAt: today() } as ServiceSite);
    await log(ctx, `Added site ${s.name}${s.storeNumber ? ` (store ${s.storeNumber})` : ''} for ${client.name}`);
    return presentOne(ctx, 'serviceSites', s);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    requireOffice(ctx);
    const s = await repo.get<ServiceSite>(ctx.c, 'serviceSites', id, { lock: true });
    const d = await rule(() => cleanSite({ ...s, ...(patch as object), clientId: s.clientId }));
    await rule(async () => assertUniqueStore(await repo.list<ServiceSite>(ctx.c, 'serviceSites'), { ...d, id }));
    Object.assign(s, d);
    return presentOne(ctx, 'serviceSites', await repo.save(ctx.c, 'serviceSites', s));
  },
  async remove(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const s = await repo.get<ServiceSite>(ctx.c, 'serviceSites', id, { lock: true });
    if ((await ctx.c.query('select 1 from service_calls where site_id = $1', [id])).rowCount) throw bad(`${s.name} has service calls. Mark the site inactive instead.`);
    await repo.remove(ctx.c, 'serviceSites', id);
    await log(ctx, `Removed site ${s.name}`);
    return true;
  },
};

/* ------------------------------------------------------------------ templates */
export const serviceTemplates = {
  list: async (ctx: Ctx) => presentList(ctx, 'serviceTemplates', await repo.list<ServiceTemplate>(ctx.c, 'serviceTemplates')),
  async create(ctx: Ctx, data: unknown) {
    requireOffice(ctx);
    const t = await repo.insert(ctx.c, 'serviceTemplates', (await rule(() => cleanTemplate(data))) as ServiceTemplate);
    await log(ctx, `Added service template ${t.name}`);
    return t;
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    requireOffice(ctx);
    const t = await repo.get<ServiceTemplate>(ctx.c, 'serviceTemplates', id, { lock: true });
    Object.assign(t, await rule(() => cleanTemplate({ ...t, ...(patch as object) })));
    return repo.save(ctx.c, 'serviceTemplates', t);
  },
  async remove(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const t = await repo.get<ServiceTemplate>(ctx.c, 'serviceTemplates', id);
    await repo.remove(ctx.c, 'serviceTemplates', id);
    await log(ctx, `Removed service template ${t.name}`);
    return true;
  },
};

/* ------------------------------------------------------------------ calls */
export const serviceCalls = {
  list: async (ctx: Ctx) => presentList(ctx, 'serviceCalls', await repo.list<ServiceCall>(ctx.c, 'serviceCalls')),
  get: async (ctx: Ctx, id: string) => out(ctx, await getCall(ctx, id)),
  /** A new call at a site, from a template or written out; a return visit links to the call it follows up. */
  async create(ctx: Ctx, data: unknown) {
    requireOffice(ctx);
    const raw = (data ?? {}) as Record<string, unknown>;
    const site = await repo.get<ServiceSite>(ctx.c, 'serviceSites', String(raw.siteId ?? ''));
    if (!site.active) throw bad(`${site.name} is marked inactive`);
    const tpl = raw.templateId ? await repo.get<ServiceTemplate>(ctx.c, 'serviceTemplates', String(raw.templateId)) : null;
    const prev = raw.callbackOf ? await repo.get<ServiceCall>(ctx.c, 'serviceCalls', String(raw.callbackOf)) : null;
    if (prev && prev.siteId !== site.id) throw bad('A return visit is at the same site as the call it follows up');
    const base = tpl ? fromTemplate(tpl) : { title: '', description: '', priority: 'Routine' as const, checklist: [], materials: [] };
    const title = String(raw.title ?? '').trim().slice(0, 200) || base.title || (prev ? `Return visit: ${prev.title}` : '');
    if (!title) throw bad('Say what the call is for', 'title');
    const priority = SERVICE_PRIORITIES.includes(raw.priority as never) ? raw.priority as ServiceCall['priority'] : prev ? 'Urgent' : base.priority;
    const techIds = await checkTechs(ctx, raw.techIds);
    const scheduledFor = typeof raw.scheduledFor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.scheduledFor) ? raw.scheduledFor : null;
    const n = await next(ctx, 'service');
    const status: ServiceStatus = techIds.length && scheduledFor ? 'Scheduled' : 'Open';
    const c = await repo.insert(ctx.c, 'serviceCalls', {
      number: `SC-${String(n).padStart(4, '0')}`, clientId: site.clientId, siteId: site.id, templateId: tpl?.id ?? null, callbackOf: prev?.id ?? null,
      title, description: String(raw.description ?? '').trim().slice(0, 4000) || base.description, priority, status, techIds, scheduledFor,
      checklist: base.checklist, visits: [], materials: base.materials, notes: '', photos: [], review: null, invoiceId: null,
      customerRef: String(raw.customerRef ?? '').trim().slice(0, 60), createdAt: new Date().toISOString(),
      history: [hist(ctx, `Call opened${tpl ? ` from template ${tpl.name}` : ''}${prev ? `, a return visit for ${prev.number}` : ''}`)],
    } as unknown as ServiceCall);
    if (prev) {
      prev.history.unshift(hist(ctx, `Return visit opened: ${c.number}`));
      await repo.save(ctx.c, 'serviceCalls', prev);
    }
    await log(ctx, `Opened ${c.number} at ${site.name}${site.storeNumber ? ` (store ${site.storeNumber})` : ''}: ${title}`, { type: 'service', id: c.id });
    return out(ctx, c);
  },
  /** The office edits the call itself; techs on the call fill in the work: checklist, notes, materials and photos. */
  async update(ctx: Ctx, id: string, patch: unknown) {
    const c = await getCall(ctx, id, true);
    if (c.status === 'Approved' || c.status === 'Invoiced') throw bad('Approved work is locked. Open a return visit for anything more.');
    const raw = (patch ?? {}) as Record<string, unknown>;
    const office = !ctx.field;
    const work = ['checklist', 'notes', 'materials', 'photos'];
    if (!office && Object.keys(raw).some((k) => !work.includes(k))) throw forbidden('The office changes the call details');
    if (office) {
      if ('siteId' in raw && raw.siteId !== c.siteId) {
        const s = await repo.get<ServiceSite>(ctx.c, 'serviceSites', String(raw.siteId));
        if (s.clientId !== c.clientId) throw bad('Move the call to a site of the same customer');
        c.siteId = s.id;
      }
      if (typeof raw.title === 'string') { if (!raw.title.trim()) throw bad('Say what the call is for', 'title'); c.title = raw.title.trim().slice(0, 200); }
      if (typeof raw.description === 'string') c.description = raw.description.slice(0, 4000);
      if (typeof raw.customerRef === 'string') c.customerRef = raw.customerRef.trim().slice(0, 60);
      if (SERVICE_PRIORITIES.includes(raw.priority as never)) c.priority = raw.priority as ServiceCall['priority'];
      if ('techIds' in raw) c.techIds = await checkTechs(ctx, raw.techIds);
      if ('scheduledFor' in raw) c.scheduledFor = typeof raw.scheduledFor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.scheduledFor) ? raw.scheduledFor : null;
      if (c.status === 'Scheduled' && (!c.techIds.length || !c.scheduledFor)) c.status = 'Open';
      else if (c.status === 'Open' && c.techIds.length && c.scheduledFor) c.status = 'Scheduled';
    }
    if (Array.isArray(raw.checklist)) {
      const items = (raw.checklist as { text?: unknown; done?: unknown }[]).slice(0, 50).map((i) => ({ text: String(i?.text ?? '').trim().slice(0, 200), done: !!i?.done })).filter((i) => i.text);
      if (!office && (items.length !== c.checklist.length || items.some((i, k) => i.text !== c.checklist[k].text))) throw forbidden('Techs tick the checklist; the office changes it');
      c.checklist = items;
    }
    if (typeof raw.notes === 'string') c.notes = raw.notes.slice(0, 8000);
    if ('materials' in raw) c.materials = await priceMaterials(ctx, await rule(() => cleanServiceMaterials(raw.materials)), c.materials);
    if ('photos' in raw) c.photos = await storePhotos(ctx, raw.photos, c.photos as unknown as StoredPhoto[], 'service') as never;
    if (c.status === 'Done') { c.status = 'In Progress'; c.history.unshift(hist(ctx, 'Changed after it was marked done, so it needs marking done again')); }
    return out(ctx, await repo.save(ctx.c, 'serviceCalls', c));
  },
  /** A tech's trip to the site, with real times. Techs record their own; the office or a foreman can record anyone's. */
  async addVisit(ctx: Ctx, id: string, data: unknown) {
    const c = await getCall(ctx, id, true);
    if (!['Open', 'Scheduled', 'In Progress', 'Done'].includes(c.status)) throw bad(`A ${c.status.toLowerCase()} call can't take more visits`);
    const v = await rule(() => cleanVisit(data, c.techIds));
    if (!supervisor(ctx) && v.techId !== ctx.member.id) throw forbidden('Record your own visits');
    const clash = c.visits.find((x) => x.techId === v.techId && x.date === v.date && x.start < (v.end > v.start ? v.end : '24:00') && v.start < (x.end > x.start ? x.end : '24:00'));
    if (clash) throw bad(`This overlaps another visit by the same tech on ${clash.date} (${clash.start}–${clash.end})`);
    c.visits.push({ id: crypto.randomUUID(), ...v });
    if (c.status === 'Open' || c.status === 'Scheduled') c.status = 'In Progress';
    if (c.status === 'Done') c.status = 'In Progress';
    const name = (await repo.get<Member>(ctx.c, 'members', v.techId)).name;
    c.history.unshift(hist(ctx, `Visit recorded: ${name}, ${v.date} ${v.start}–${v.end}${v.breakMin ? `, ${v.breakMin} min break` : ''}`));
    return out(ctx, await repo.save(ctx.c, 'serviceCalls', c));
  },
  async removeVisit(ctx: Ctx, id: string, visitId: string) {
    const c = await getCall(ctx, id, true);
    if (c.status === 'Approved' || c.status === 'Invoiced') throw bad('Approved work is locked');
    const v = c.visits.find((x) => x.id === visitId);
    if (!v) throw notFound('Visit');
    if (!supervisor(ctx) && v.techId !== ctx.member.id) throw forbidden('Remove your own visits only');
    c.visits = c.visits.filter((x) => x.id !== visitId);
    c.history.unshift(hist(ctx, `Visit removed: ${v.date} ${v.start}–${v.end}`));
    return out(ctx, await repo.save(ctx.c, 'serviceCalls', c));
  },
  /** Plain status changes. Techs on the call start it and mark it done; the office does the rest. */
  async setStatus(ctx: Ctx, id: string, to: ServiceStatus, note?: string) {
    const c = await getCall(ctx, id, true);
    if (to === 'Approved' || to === 'Invoiced') throw bad(to === 'Approved' ? 'Approve finished work with a review' : 'Invoice approved work from the billing step');
    if (ctx.field && !(c.status === 'Scheduled' && to === 'In Progress') && !(c.status === 'Open' && to === 'In Progress') && !(c.status === 'In Progress' && to === 'Done') && !supervisor(ctx)) throw forbidden('The office changes this');
    await rule(() => assertCanMove(c, to));
    if ((to === 'Cancelled' || (c.status === 'Done' && to === 'In Progress')) && !String(note ?? '').trim()) throw bad('Say why');
    c.status = to;
    const n = note ? `: ${String(note).slice(0, 500)}` : '';
    c.history.unshift(hist(ctx, `${to === 'Done' ? 'Marked done, waiting for review' : `Marked ${to.toLowerCase()}`}${n}`));
    await repo.save(ctx.c, 'serviceCalls', c);
    await log(ctx, `${c.number} ${to === 'Done' ? 'finished, waiting for review' : `marked ${to.toLowerCase()}`}${n}`, { type: 'service', id: c.id });
    return out(ctx, c);
  },
  /** A supervisor checks finished work: approve it for billing, or send it back with a reason. */
  async review(ctx: Ctx, id: string, approve: boolean, note?: string) {
    if (!supervisor(ctx)) throw forbidden('Finished work is reviewed by a foreman or the office');
    const c = await getCall(ctx, id, true);
    if (c.status !== 'Done') throw bad('Only finished calls are reviewed');
    const n = String(note ?? '').trim().slice(0, 1000);
    if (!approve && n.length < 3) throw bad('Say what needs doing');
    if (ctx.field && c.techIds.includes(ctx.member.id)) throw forbidden('Someone else reviews work you did');
    c.review = { by: ctx.actor, at: new Date().toISOString(), approved: approve, note: n };
    c.status = approve ? 'Approved' : 'In Progress';
    c.history.unshift(hist(ctx, approve ? `Work approved for billing${n ? `: ${n}` : ''}` : `Sent back: ${n}`));
    await repo.save(ctx.c, 'serviceCalls', c);
    await log(ctx, `${approve ? 'Approved the work on' : 'Sent back'} ${c.number}${n ? `: ${n}` : ''}`, { type: 'service', id: c.id });
    return out(ctx, c);
  },
  /** Approved calls of one customer onto one draft invoice: labor at the customer's rate, materials at cost. */
  async invoice(ctx: Ctx, ids: unknown) {
    requireOffice(ctx);
    if (!Array.isArray(ids) || !ids.length) throw bad('Pick approved calls');
    const calls: ServiceCall[] = [];
    for (const id of new Set(ids as string[])) calls.push(await repo.get<ServiceCall>(ctx.c, 'serviceCalls', id, { lock: true }));
    const notReady = calls.filter((c) => c.status !== 'Approved');
    if (notReady.length) throw bad(`Only approved work is billed: ${notReady.map((c) => `${c.number} is ${c.status.toLowerCase()}`).join(', ')}`);
    if (new Set(calls.map((c) => c.clientId)).size > 1) throw bad('Pick calls for one customer at a time');
    const rate = await laborRate(ctx, calls[0].clientId);
    const sites = await repo.list<ServiceSite>(ctx.c, 'serviceSites');
    const lines = serviceInvoiceLines(calls, sites, rate);
    if (!lines.length) throw bad('These calls have no labor or material to bill');
    const inv = await invoices.create(ctx, {
      clientId: calls[0].clientId, jobId: null, lines, taxPct: 0, issueDate: today(), dueDate: addDays(today(), 30), status: 'Draft',
      notes: `Service work: ${calls.map((c) => c.number).join(', ')}`,
    }) as Invoice;
    for (const c of calls) {
      c.status = 'Invoiced';
      c.invoiceId = inv.id;
      c.history.unshift(hist(ctx, `Billed on ${inv.number} (${fmtMoney(serviceTotals(c, rate).total)})`));
      await repo.save(ctx.c, 'serviceCalls', c);
    }
    return inv;
  },
};

/** When a service invoice is voided, its calls go back to approved so they can be billed again. */
export async function releaseServiceCalls(ctx: Ctx, invoiceId: string, number: string) {
  const calls = await repo.list<ServiceCall>(ctx.c, 'serviceCalls', 'invoice_id = $1', [invoiceId]);
  for (const c of calls) {
    c.status = 'Approved';
    c.invoiceId = null;
    c.history.unshift(hist(ctx, `${number} was voided, so this can be billed again`));
    await repo.save(ctx.c, 'serviceCalls', c);
  }
}
