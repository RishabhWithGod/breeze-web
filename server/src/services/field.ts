// Purchasing (POs, supplier bills), field records (daily reports, T&M tickets, permits), tools, activity and the snapshot.
import type { Activity, ChangeOrder, Commodity, DailyReport, Database, Estimate, Inspection, Job, Permit, PurchaseOrder, SavedCalc, SupplierBill, TMTicket } from '@shared/types';
import { coTotals, type FieldPermission } from '@shared/calc';
import { today } from '@/lib/format';
import * as repo from '../db/repo';
import { bad, forbidden, notFound } from '../lib/errors';
import { queueSync } from '../integrations/quickbooks';
import { ALL_COLLS, type Ctx, fmtMoney, hist, loadDb, log, may, next, RECENT_CLOCK_INS, RECENT_CREW_ALERTS, requireOffice } from './ctx';
import { canSee, presentDb, presentList, presentOne } from './present';
import { putDataUrl, storePhotos, type StoredPhoto } from './files';
import { buildAccount } from './account';

/* ------------------------------------------------------------------ purchasing */
function checkPOLines(lines: unknown) {
  if (!Array.isArray(lines) || lines.some((l) => typeof l?.id !== 'string' || typeof l?.description !== 'string' || typeof l?.qty !== 'number' || typeof l?.unitCost !== 'number')) {
    throw bad('Each line needs a description, quantity and unit cost');
  }
}
const poOut = (ctx: Ctx, x: PurchaseOrder) => presentOne(ctx, 'purchaseOrders', x);
const loadPo = (ctx: Ctx, id: string) => { requireOffice(ctx); return repo.get<PurchaseOrder>(ctx.c, 'purchaseOrders', id, { lock: true }); };

export const purchaseOrders = {
  list: async (ctx: Ctx) => presentList(ctx, 'purchaseOrders', await repo.list<PurchaseOrder>(ctx.c, 'purchaseOrders')),
  get: async (ctx: Ctx, id: string) => poOut(ctx, await loadPo(ctx, id)),
  async create(ctx: Ctx, data: unknown, send: boolean) {
    requireOffice(ctx);
    const d = repo.clean<PurchaseOrder>('purchaseOrders', data, { require: ['jobId', 'costCode', 'orderDate', 'needBy'] });
    if (!d.supplier?.trim()) throw bad('Enter a supplier', 'supplier');
    if (!Array.isArray(d.lines) || !d.lines.length) throw bad('Add at least one line');
    checkPOLines(d.lines);
    await repo.get<Job>(ctx.c, 'jobs', d.jobId!);
    const n = await next(ctx, 'po');
    const po = await repo.insert(ctx.c, 'purchaseOrders', {
      notes: '', ...d, lines: d.lines.map((l) => ({ ...l, received: 0 })), number: `PO-${n}`, status: send ? 'Sent' : 'Draft',
      history: [hist(ctx, send ? `Sent to ${d.supplier}` : 'Draft created')],
    } as PurchaseOrder);
    await log(ctx, `${send ? 'Sent' : 'Drafted'} ${po.number} to ${po.supplier}`, { type: 'po', id: po.id });
    return poOut(ctx, po);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    const po = await loadPo(ctx, id);
    const p = repo.clean<PurchaseOrder>('purchaseOrders', patch);
    if (po.status !== 'Draft' && p.lines) throw bad('Sent purchase orders are locked. Issue a new PO for more material.');
    if (p.lines) { checkPOLines(p.lines); p.lines = p.lines.map((l) => ({ ...l, received: 0 })); }
    Object.assign(po, p);
    return poOut(ctx, await repo.save(ctx.c, 'purchaseOrders', po));
  },
  async send(ctx: Ctx, id: string) {
    const po = await loadPo(ctx, id);
    if (po.status !== 'Draft') throw bad('This purchase order was already sent');
    po.status = 'Sent';
    po.orderDate = today();
    po.history.unshift(hist(ctx, `Sent to ${po.supplier}`));
    await repo.save(ctx.c, 'purchaseOrders', po);
    await log(ctx, `Sent ${po.number} to ${po.supplier}`, { type: 'po', id });
    return poOut(ctx, po);
  },
  /** Record a delivery. qty is keyed by PO line id and adds to what was already received. */
  async receive(ctx: Ctx, id: string, qty: Record<string, number>) {
    if (!may(ctx, 'receiveMaterial')) throw forbidden('Ask your foreman to receive material');
    const po = await repo.get<PurchaseOrder>(ctx.c, 'purchaseOrders', id, { lock: true });
    if (po.status === 'Draft') throw bad('Send the purchase order before receiving against it');
    if (!qty || typeof qty !== 'object') throw bad('Enter a quantity received');
    let any = false;
    for (const l of po.lines) {
      const q = Number(qty[l.id] ?? 0);
      if (!Number.isFinite(q) || q < 0 || l.received + q > l.qty) throw bad(`${l.description}: can't receive more than ordered`);
      if (q) { l.received += q; any = true; }
    }
    if (!any) throw bad('Enter a quantity received');
    po.status = po.lines.every((l) => l.received >= l.qty) ? 'Received' : 'Partially received';
    po.history.unshift(hist(ctx, po.status === 'Received' ? 'Delivery received, PO complete' : 'Partial delivery received'));
    await repo.save(ctx.c, 'purchaseOrders', po);
    await log(ctx, `Received material on ${po.number}`, { type: 'po', id });
    return presentOne(ctx, 'purchaseOrders', po);
  },
  async remove(ctx: Ctx, id: string) {
    const po = await loadPo(ctx, id);
    if (po.status !== 'Draft') throw bad('Only draft purchase orders can be deleted');
    await repo.remove(ctx.c, 'purchaseOrders', id);
    return true;
  },
};

export const bills = {
  list: async (ctx: Ctx) => presentList(ctx, 'bills', await repo.list<SupplierBill>(ctx.c, 'bills')),
  async create(ctx: Ctx, data: unknown) {
    requireOffice(ctx);
    const d = repo.clean<SupplierBill>('bills', data, { require: ['jobId', 'supplier', 'costCode', 'date', 'dueDate'] });
    if (!d.invoiceNo?.trim()) throw bad('Enter the supplier invoice number', 'invoiceNo');
    if (!(Number(d.amount) > 0)) throw bad('Enter the bill amount', 'amount');
    await repo.get<Job>(ctx.c, 'jobs', d.jobId!);
    if (d.poId) await repo.get<PurchaseOrder>(ctx.c, 'purchaseOrders', d.poId);
    if ((await ctx.c.query('select 1 from bills where company_id = my_company() and supplier = $1 and invoice_no = $2', [d.supplier, d.invoiceNo])).rowCount) {
      throw bad(`${d.supplier} invoice ${d.invoiceNo} is already entered`, 'invoiceNo');
    }
    const b = await repo.insert(ctx.c, 'bills', { poId: null, ...d, status: 'Open' } as SupplierBill);
    await queueSync(ctx, 'bill', b.id, 'upsert');
    await log(ctx, `Entered ${b.supplier} bill ${b.invoiceNo} (${fmtMoney(b.amount)})`, b.poId ? { type: 'po', id: b.poId } : { type: 'job', id: b.jobId });
    return presentOne(ctx, 'bills', b);
  },
  async setStatus(ctx: Ctx, id: string, status: SupplierBill['status']) {
    requireOffice(ctx);
    if (status !== 'Open' && status !== 'Paid') throw bad('Unknown status');
    const b = await repo.get<SupplierBill>(ctx.c, 'bills', id, { lock: true });
    if (b.status === status) return presentOne(ctx, 'bills', b); // paying a paid bill again would record a second payment
    b.status = status;
    b.paidAt = status === 'Paid' ? today() : undefined;
    if (status === 'Paid') await ctx.c.query(`insert into payments (company_id, entity_type, entity_id, amount) values (my_company(), 'bill', $1, $2)`, [id, b.amount]);
    else await ctx.c.query(`delete from payments where entity_type = 'bill' and entity_id = $1`, [id]);
    await repo.save(ctx.c, 'bills', b);
    await queueSync(ctx, 'bill', id, status === 'Paid' ? 'payment' : 'upsert');
    return presentOne(ctx, 'bills', b);
  },
  async remove(ctx: Ctx, id: string) {
    requireOffice(ctx);
    await repo.get<SupplierBill>(ctx.c, 'bills', id, { lock: true });
    await ctx.c.query(`delete from payments where entity_type = 'bill' and entity_id = $1`, [id]);
    await repo.remove(ctx.c, 'bills', id);
    return true;
  },
};

/** Field App permissions (src/api/calc.ts FIELD_ACCESS): office roles pass, field roles need the grant. */
const need = (ctx: Ctx, p: FieldPermission, msg: string) => { if (!may(ctx, p)) throw forbidden(msg); };

/* ------------------------------------------------------------------ daily reports */
const drOut = (ctx: Ctx, x: DailyReport) => presentOne(ctx, 'dailyReports', x);
export const dailyReports = {
  list: async (ctx: Ctx) => presentList(ctx, 'dailyReports', await repo.list<DailyReport>(ctx.c, 'dailyReports')),
  async create(ctx: Ctx, data: unknown) {
    const raw = (data ?? {}) as Record<string, unknown>;
    const d = repo.clean<DailyReport>('dailyReports', { ...raw, photos: [] }, { require: ['jobId', 'date', 'authorId'] });
    if (!d.workDone?.trim()) throw bad('Describe the work done today', 'workDone');
    need(ctx, 'dailyReport', 'Daily reports are filed by the foreman');
    if (ctx.field && d.authorId !== ctx.member.id) throw forbidden('File the report under your own name');
    const job = await repo.get<Job>(ctx.c, 'jobs', d.jobId!);
    if ((await ctx.c.query('select 1 from daily_reports where job_id = $1 and date = $2 and author_id = $3', [d.jobId, d.date, d.authorId])).rowCount) {
      throw bad('You already filed a report for this job today. Edit that one instead.');
    }
    d.photos = await storePhotos(ctx, raw.photos, []) as never;
    const x = await repo.insert(ctx.c, 'dailyReports', { crewIds: [], weather: '', issues: '', ...d, createdAt: new Date().toISOString() } as DailyReport);
    await log(ctx, `Daily report filed for ${job.name}`, { type: 'daily', id: x.id });
    return drOut(ctx, x);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    const x = await repo.get<DailyReport>(ctx.c, 'dailyReports', id, { lock: true });
    need(ctx, 'dailyReport', 'Daily reports are filed by the foreman');
    if (ctx.field && x.authorId !== ctx.member.id) throw forbidden('Only the author can edit this report');
    const raw = (patch ?? {}) as Record<string, unknown>;
    const p = repo.clean<DailyReport>('dailyReports', { ...raw, photos: undefined });
    delete p.photos;
    if (p.authorId && ctx.field) delete p.authorId;
    Object.assign(x, p);
    if ('photos' in raw) x.photos = await storePhotos(ctx, raw.photos, x.photos as unknown as StoredPhoto[]) as never;
    return drOut(ctx, await repo.save(ctx.c, 'dailyReports', x));
  },
  async remove(ctx: Ctx, id: string) {
    const x = await repo.get<DailyReport>(ctx.c, 'dailyReports', id, { lock: true });
    need(ctx, 'dailyReport', 'Daily reports are filed by the foreman');
    if (ctx.field && x.authorId !== ctx.member.id) throw forbidden('Only the author can delete this report');
    await repo.remove(ctx.c, 'dailyReports', id);
    return true;
  },
};

/* ------------------------------------------------------------------ T&M tickets */
const tmOut = (ctx: Ctx, x: TMTicket) => presentOne(ctx, 'tmTickets', x);
function checkTM(p: Partial<TMTicket>) {
  if (p.labor && (!Array.isArray(p.labor) || p.labor.some((l) => typeof l?.memberId !== 'string' || typeof l?.hours !== 'number' || l.hours < 0))) throw bad('Each labor line needs a person and hours');
  if (p.materials && (!Array.isArray(p.materials) || p.materials.some((m) => typeof m?.id !== 'string' || typeof m?.description !== 'string' || typeof m?.qty !== 'number'))) {
    throw bad('Each material needs a description and quantity');
  }
}
/** Field roles see material costs as 0; price their lines from the price list (or keep the cost already on the ticket). */
async function priceMaterials(ctx: Ctx, materials: TMTicket['materials'] | undefined, existing: TMTicket['materials'] = []) {
  if (!materials) return materials;
  if (!ctx.field) return materials.map((m) => ({ ...m, unitCost: Number(m.unitCost) || 0 }));
  const list = await repo.list<Commodity>(ctx.c, 'commodities');
  return materials.map((m) => {
    const before = existing.find((e) => e.id === m.id);
    if (before && before.description === m.description) return { ...m, unitCost: before.unitCost };
    const c = list.find((x) => x.name.toLowerCase() === m.description.toLowerCase());
    return { ...m, unitCost: c?.unitCost ?? 0 };
  });
}

export const tmTickets = {
  list: async (ctx: Ctx) => presentList(ctx, 'tmTickets', await repo.list<TMTicket>(ctx.c, 'tmTickets')),
  get: async (ctx: Ctx, id: string) => tmOut(ctx, await repo.get<TMTicket>(ctx.c, 'tmTickets', id)),
  async create(ctx: Ctx, data: unknown) {
    const raw = (data ?? {}) as Record<string, unknown>;
    need(ctx, 'writeTM', 'Ask your foreman or journeyman to write the T&M ticket');
    const d = repo.clean<TMTicket>('tmTickets', { ...raw, photos: [] }, { require: ['jobId', 'date'] });
    if (!d.description?.trim()) throw bad('Describe the extra work', 'description');
    checkTM(d);
    const job = await repo.get<Job>(ctx.c, 'jobs', d.jobId!);
    const n = await next(ctx, 'tm');
    const x = await repo.insert(ctx.c, 'tmTickets', {
      labor: [], ...d, materials: (await priceMaterials(ctx, d.materials)) ?? [], photos: await storePhotos(ctx, raw.photos, []),
      number: `TM-${String(n).padStart(3, '0')}`, status: 'Draft', createdBy: ctx.actor,
    } as unknown as TMTicket);
    await log(ctx, `Started ${x.number} on ${job.name}`, { type: 'tm', id: x.id });
    return tmOut(ctx, x);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    const x = await repo.get<TMTicket>(ctx.c, 'tmTickets', id, { lock: true });
    need(ctx, 'writeTM', 'Ask your foreman or journeyman to update the T&M ticket');
    if (x.status !== 'Draft') throw bad('Signed tickets are locked');
    const raw = (patch ?? {}) as Record<string, unknown>;
    const p = repo.clean<TMTicket>('tmTickets', { ...raw, photos: undefined });
    delete p.photos;
    checkTM(p);
    if (p.materials) p.materials = await priceMaterials(ctx, p.materials, x.materials);
    Object.assign(x, p);
    if ('photos' in raw) x.photos = await storePhotos(ctx, raw.photos, x.photos as unknown as StoredPhoto[]) as never;
    return tmOut(ctx, await repo.save(ctx.c, 'tmTickets', x));
  },
  async sign(ctx: Ctx, id: string, signature: { name: string; title: string; dataUrl: string }) {
    const x = await repo.get<TMTicket>(ctx.c, 'tmTickets', id, { lock: true });
    need(ctx, 'signTM', 'The foreman collects the signature');
    if (x.status !== 'Draft') throw bad('This ticket is already signed');
    if (typeof signature?.name !== 'string' || !signature.name.trim()) throw bad('Enter the name of the person signing', 'name');
    if (typeof signature.dataUrl !== 'string' || !signature.dataUrl.startsWith('data:')) throw bad('A signature is required', 'signature');
    if (!x.labor.length && !x.materials.length) throw bad('Add labor or material before getting a signature');
    const key = await putDataUrl(ctx, signature.dataUrl, 'signatures');
    x.signature = { name: signature.name.trim().slice(0, 200), title: String(signature.title ?? '').slice(0, 200), at: new Date().toISOString(), key } as never;
    x.status = 'Signed';
    await repo.save(ctx.c, 'tmTickets', x);
    await log(ctx, `${signature.name} signed ${x.number}`, { type: 'tm', id }, signature.name);
    return tmOut(ctx, x);
  },
  /** Price a signed ticket as a change order: crew hours at the job's labor rate, materials at cost, standard markup. */
  async convert(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const tm = await repo.get<TMTicket>(ctx.c, 'tmTickets', id, { lock: true });
    if (tm.status !== 'Signed') throw bad(tm.status === 'Converted' ? 'Already converted to a change order' : 'Get the ticket signed first');
    const job = await repo.get<Job>(ctx.c, 'jobs', tm.jobId);
    const est = job.estimateIds.length ? (await repo.list<Estimate>(ctx.c, 'estimates', 'id = any($1)', [job.estimateIds]))[0] : undefined;
    const rate = est?.laborRate ?? (await ctx.c.query('select default_labor_rate r from companies where id = my_company()')).rows[0].r;
    const n = await next(ctx, 'co');
    const hours = tm.labor.reduce((a, l) => a + l.hours, 0);
    const sig = tm.signature as unknown as { name: string; title: string } | undefined;
    const co = await repo.insert(ctx.c, 'changeOrders', {
      number: `CO-${String(n).padStart(3, '0')}`, jobId: tm.jobId, title: tm.description.split(/[.\n]/)[0].slice(0, 80),
      reason: `From signed ${tm.number} (${sig?.name}, ${sig?.title}). ${tm.description}`,
      materials: tm.materials.map((m) => ({ ...m, id: crypto.randomUUID() })), laborHours: hours, laborRate: rate,
      markupPct: 15, status: 'Submitted', requestedBy: tm.createdBy, createdAt: today(),
      history: [hist(ctx, 'Submitted for client approval'), hist(ctx, `Created from ${tm.number}`)],
    } as ChangeOrder);
    tm.status = 'Converted';
    tm.coId = co.id;
    await repo.save(ctx.c, 'tmTickets', tm);
    await log(ctx, `Converted ${tm.number} into ${co.number} (${fmtMoney(coTotals(co).sell)})`, { type: 'co', id: co.id });
    return presentOne(ctx, 'changeOrders', co);
  },
  async remove(ctx: Ctx, id: string) {
    const x = await repo.get<TMTicket>(ctx.c, 'tmTickets', id, { lock: true });
    need(ctx, 'writeTM', 'Ask your foreman to delete the ticket');
    if (x.status !== 'Draft') throw bad('Signed tickets cannot be deleted');
    await repo.remove(ctx.c, 'tmTickets', id);
    return true;
  },
};

/* ------------------------------------------------------------------ permits & inspections */
const KINDS: Inspection['kind'][] = ['Underground', 'Rough-in', 'Above ceiling', 'Service', 'Final'];
const RESULTS: Inspection['result'][] = ['Not scheduled', 'Scheduled', 'Passed', 'Failed'];
const newInspection = (kind: Inspection['kind']): Inspection => ({ id: crypto.randomUUID(), kind, date: null, result: 'Not scheduled', inspector: '', notes: '' });
const permitsWrite = (ctx: Ctx) => need(ctx, 'inspections', 'Ask your foreman to update permits and inspections');

export const permits = {
  list: async (ctx: Ctx) => presentList(ctx, 'permits', await repo.list<Permit>(ctx.c, 'permits')),
  async create(ctx: Ctx, data: unknown) {
    permitsWrite(ctx);
    const raw = (data ?? {}) as Record<string, unknown>;
    const d = repo.clean<Permit>('permits', data, { require: ['jobId', 'number', 'appliedAt'] });
    const kinds = Array.isArray(raw.kinds) ? (raw.kinds as Inspection['kind'][]) : [];
    if (kinds.some((k) => !KINDS.includes(k))) throw bad('Unknown inspection type');
    const job = await repo.get<Job>(ctx.c, 'jobs', d.jobId!);
    const p = await repo.insert(ctx.c, 'permits', { authority: '', type: '', issuedAt: null, expiresAt: null, ...d, inspections: kinds.map(newInspection) } as Permit);
    await log(ctx, `Added permit ${p.number} on ${job.name}`, { type: 'permit', id: p.id });
    return presentOne(ctx, 'permits', p);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    permitsWrite(ctx);
    const p = await repo.get<Permit>(ctx.c, 'permits', id, { lock: true });
    Object.assign(p, repo.clean<Permit>('permits', patch));
    return presentOne(ctx, 'permits', await repo.save(ctx.c, 'permits', p));
  },
  async updateInspection(ctx: Ctx, id: string, inspectionId: string, patch: Partial<Inspection>) {
    permitsWrite(ctx);
    const p = await repo.get<Permit>(ctx.c, 'permits', id, { lock: true });
    const i = p.inspections.find((x) => x.id === inspectionId);
    if (!i) throw notFound('Inspection');
    const x = (patch ?? {}) as Record<string, unknown>;
    if ('result' in x && !RESULTS.includes(x.result as Inspection['result'])) throw bad('Unknown result', 'result');
    if ('date' in x && x.date !== null && (typeof x.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x.date))) throw bad('Pick a date', 'date');
    if (patch.result === 'Scheduled' && !(patch.date ?? i.date)) throw bad('Pick the inspection date', 'date');
    const before = i.result;
    for (const k of ['date', 'result', 'inspector', 'notes'] as const) if (k in x) (i as unknown as Record<string, unknown>)[k] = k === 'date' ? x[k] : (k === 'result' ? x[k] : String(x[k] ?? '').slice(0, 2000));
    await repo.save(ctx.c, 'permits', p);
    if (patch.result && patch.result !== before) {
      const job = await repo.get<Job>(ctx.c, 'jobs', p.jobId);
      await log(ctx, `${i.kind} inspection ${patch.result.toLowerCase()} on ${job.name}`, { type: 'permit', id });
    }
    return presentOne(ctx, 'permits', p);
  },
  async addInspection(ctx: Ctx, id: string, kind: Inspection['kind']) {
    permitsWrite(ctx);
    if (!KINDS.includes(kind)) throw bad('Unknown inspection type');
    const p = await repo.get<Permit>(ctx.c, 'permits', id, { lock: true });
    p.inspections.push(newInspection(kind));
    return presentOne(ctx, 'permits', await repo.save(ctx.c, 'permits', p));
  },
  async remove(ctx: Ctx, id: string) {
    permitsWrite(ctx);
    await repo.get<Permit>(ctx.c, 'permits', id);
    await repo.remove(ctx.c, 'permits', id);
    return true;
  },
};

/* ------------------------------------------------------------------ tools, activity, snapshot */
export const calcs = {
  list: async (ctx: Ctx) => presentList(ctx, 'calcs', await repo.list<SavedCalc>(ctx.c, 'calcs')),
  async save(ctx: Ctx, data: unknown) {
    const d = repo.clean<SavedCalc>('calcs', data, { require: ['tool', 'label', 'result'] });
    const x = await repo.insert(ctx.c, 'calcs', { projectId: null, inputs: {}, ...d, createdAt: new Date().toISOString() } as SavedCalc);
    return presentOne(ctx, 'calcs', x);
  },
  async remove(ctx: Ctx, id: string) {
    await repo.get<SavedCalc>(ctx.c, 'calcs', id);
    await repo.remove(ctx.c, 'calcs', id);
    return true;
  },
};

const activityRow = (a: Record<string, unknown>): Activity => ({
  id: a.id as string, at: a.at as string, by: a.by as string, text: a.text as string,
  ...(a.entityType && a.entityId ? { entity: { type: a.entityType as NonNullable<Activity['entity']>['type'], id: a.entityId as string } } : {}),
  ...(a.memberId ? { memberId: a.memberId as string } : {}),
});
export async function activityList(ctx: Pick<Ctx, 'c'>, limit = 200) {
  return (await repo.list<Record<string, unknown>>(ctx.c, 'activity', '', [], limit)).map(activityRow);
}
export const activity = { list: async (ctx: Ctx) => presentList(ctx, 'activity', await activityList(ctx)) };

/** Everything the dashboard, job overview and crew screens combine, in the browser's Database shape. */
export async function snapshot(ctx: Ctx): Promise<Database> {
  const keys = ALL_COLLS.filter((k) => k !== 'activity' && k !== 'clockIns' && k !== 'crewAlerts' && canSee(ctx, k));
  const db = await loadDb(ctx, keys);
  db.activity = await activityList(ctx);
  db.clockIns = await repo.list(ctx.c, 'clockIns', RECENT_CLOCK_INS);
  db.crewAlerts = canSee(ctx, 'crewAlerts') ? await repo.list(ctx.c, 'crewAlerts', RECENT_CREW_ALERTS) : [];
  db.account = ctx.userId ? await buildAccount(ctx.c, ctx.userId) : null;
  if (!ctx.field) {
    const r = await ctx.c.query('select key, value from counters where company_id = my_company()');
    db.counters = Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
  }
  return presentDb(ctx, db);
}
