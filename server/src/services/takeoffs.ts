// Drawing takeoffs: upload, AI analysis, review, manual measuring, sign-off into an estimate.
import type { Readable } from 'node:stream';
import type { RefModel, RefTrade } from '@shared/types';
import type { BuildingData, BuildingDim, BuildingView3D, BuildingNote, Detection, DrawingMark, DrawingRun, DrawingSheet, Estimate, Measure, Project, Takeoff, TakeoffEvent, TakeoffMarks, Client, Commodity } from '@shared/types';
import { cleanElectrical, electricalChangeNotes, ElecInputError, isAiLength, isCircuitDevice, linesFromCalc, takeoffExceptions, type PanelScheduleIn } from '@shared/electrical';
import { cleanRedlines, RedlineError } from '@shared/redlines';
import { applyReviewMarks, cleanReviewMarks, isReviewMeasure, ReviewMarkError } from '@shared/reviewMarks';
import { storePhotos, type StoredPhoto } from './files';
import { linesFromDetections } from '@shared/seed';
import { today } from '@/lib/format';
import * as repo from '../db/repo';
import { bad, forbidden, isUuid, notFound } from '../lib/errors';
import { storage, fileUrl } from '../lib/storage';
import { hmacHex } from '../lib/crypto';
import { config } from '../config';
import { aiKey, cancelJobs, enqueue, pdfKey, releaseWaiting } from '../ai/jobs';
import { type Ctx, log, next, requireOffice } from './ctx';
import { presentList, presentOne } from './present';

const out = (ctx: Ctx, t: Takeoff) => presentOne(ctx, 'takeoffs', t);
const load = async (ctx: Ctx, id: string, lock = true) => { requireOffice(ctx); return repo.get<Takeoff>(ctx.c, 'takeoffs', id, { lock }); };
const locked = (t: Takeoff, msg = 'This takeoff is already signed off') => { if (t.status === 'Approved') throw bad(msg); };
/** Adds a line to the takeoff's change history (kept to the last 5,000). */
export const record = (ctx: Pick<Ctx, 'actor'>, t: Takeoff, e: Omit<TakeoffEvent, 'at' | 'by'>) => {
  t.history = [...(t.history ?? []), { at: new Date().toISOString(), by: ctx.actor, ...e }].slice(-5000);
};
/**
 * The approved wire and conduit were worked out from the devices, floors, scales and marks as they were. When any of
 * those change, the approval no longer describes the takeoff, so it is cleared (and said so in the history) and the
 * runs must be approved again before they can go into an estimate.
 */
export const clearStaleApproval = (ctx: Pick<Ctx, 'actor'>, t: Takeoff, why: string) => {
  if (!t.electrical?.approved) return false;
  t.electrical = { ...t.electrical, approved: null };
  record(ctx, t, { kind: 'electrical', text: `Wire and conduit approval cleared: ${why}. Check the circuits and approve the runs again.` });
  return true;
};
const deviceLine = (d: Pick<Detection, 'unit' | 'kind'>) => d.unit === 'EA' && !!d.kind && isCircuitDevice(d.kind);
const reasonOf = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : undefined);

const categoryFor = (cat?: string): Detection['category'] =>
  (({ Conductors: 'Wire', Conduit: 'Conduit & Fittings', Fittings: 'Conduit & Fittings', Grounding: 'Grounding', Devices: 'Devices', Lighting: 'Devices', Breakers: 'Equipment', Panels: 'Equipment', Equipment: 'Equipment' } as Record<string, Detection['category']>)[cat ?? ''] ?? 'Other');

/** Quantity of a manual measurement: marks for a count, feet plus waste for a length (null if a page has no scale). Same as src/api/index.ts. */
export function measureQty(m: Measure, scales: Record<number, number>): number | null {
  if (m.kind === 'count') return m.marks.reduce((a, k) => a + k.points.length, 0);
  let ft = 0;
  for (const k of m.marks) {
    // Building view runs carry their true 3D length; sheet runs need the page's scale.
    if (typeof k.lenFt === 'number') { ft += k.lenFt; continue; }
    const s = scales[k.page];
    if (!s) return null;
    for (let i = 1; i < k.points.length; i++) ft += Math.hypot(k.points[i][0] - k.points[i - 1][0], k.points[i][1] - k.points[i - 1][1]) / s;
  }
  ft += (m.dropFt ?? 0) * m.marks.length;
  return Math.ceil(ft * (1 + m.wastePct / 100));
}

/** Which takeoff AI runs a job: 'prebuilt' (AI-assisted, services/ai) or 'custom' (services/custom-ai). */
export type AiEngine = 'prebuilt' | 'custom';
const ENGINE_LABEL: Record<AiEngine, string> = { prebuilt: 'prebuilt AI', custom: 'custom AI' };
export function cleanEngine(v: unknown): AiEngine {
  const e = v === undefined || v === null || v === '' ? (config.ai.engines[0] ?? 'prebuilt') : v;
  if (e !== 'prebuilt' && e !== 'custom') throw bad('Unknown AI engine', 'aiEngine');
  if (!config.ai.engines.includes(e)) throw bad(`The ${ENGINE_LABEL[e]} isn't available on this server`, 'aiEngine');
  return e;
}
/** The engine the takeoff's latest analysis used, so follow-up jobs (find similar) go to the same AI. */
async function lastEngine(ctx: Ctx, id: string): Promise<AiEngine> {
  const r = await ctx.c.query(`select input->>'engine' as engine from ai_jobs where takeoff_id = $1 and kind = 'analyze' order by created_at desc limit 1`, [id]);
  return r.rows[0]?.engine === 'custom' ? 'custom' : 'prebuilt';
}

const DETECTION_STATUS = ['pending', 'approved', 'rejected'];
function cleanDetectionPatch(p: unknown): Partial<Detection> {
  if (!p || typeof p !== 'object') throw bad('Expected an object');
  const x = p as Record<string, unknown>;
  const o: Partial<Detection> = {};
  if ('name' in x) { if (typeof x.name !== 'string' || !x.name.trim()) throw bad('Enter a name', 'name'); o.name = x.name.slice(0, 300); }
  if ('qty' in x) { if (typeof x.qty !== 'number' || !(x.qty >= 0)) throw bad('Quantity must be zero or more', 'qty'); o.qty = x.qty; }
  if ('unit' in x) { if (typeof x.unit !== 'string') throw bad('Unit must be text', 'unit'); o.unit = x.unit.slice(0, 20); }
  if ('status' in x) { if (!DETECTION_STATUS.includes(x.status as string)) throw bad('Unknown status', 'status'); o.status = x.status as Detection['status']; }
  if ('commodityId' in x) { if (x.commodityId !== null && typeof x.commodityId !== 'string') throw bad('Bad item', 'commodityId'); o.commodityId = x.commodityId as string | null; }
  if ('category' in x) o.category = x.category as Detection['category'];
  if ('color' in x && typeof x.color === 'string') o.color = x.color.slice(0, 20);
  return o;
}

export const takeoffs = {
  list: async (ctx: Ctx) => presentList(ctx, 'takeoffs', await repo.list<Takeoff>(ctx.c, 'takeoffs')),
  get: async (ctx: Ctx, id: string) => out(ctx, await load(ctx, id, false)),

  /** Create the takeoff and queue AI analysis. The PDF follows with putFile; the job waits for it. */
  async upload(ctx: Ctx, data: unknown) {
    requireOffice(ctx);
    const { aiEngine, revisionOf, revision, ...rest } = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    const engine = cleanEngine(aiEngine);
    const d = repo.clean<Takeoff>('takeoffs', rest, { require: ['projectId', 'fileName'] });
    await repo.get<Project>(ctx.c, 'projects', d.projectId!);
    // A revised drawing: linked to the takeoff it replaces, on the same project, and labeled Rev 1, Rev 2...
    let base: Takeoff | null = null, label: string | null = null;
    if (revisionOf !== undefined && revisionOf !== null && revisionOf !== '') {
      if (!isUuid(revisionOf)) throw bad('Unknown takeoff to revise', 'revisionOf');
      base = await repo.get<Takeoff>(ctx.c, 'takeoffs', revisionOf);
      if (base.projectId !== d.projectId) throw bad('A revised drawing must be on the same project as the one it replaces', 'revisionOf');
      let n = 1;
      for (let cur: Takeoff | null = base; cur?.revisionOf && n < 50; n++) cur = await repo.find<Takeoff>(ctx.c, 'takeoffs', cur.revisionOf);
      label = typeof revision === 'string' && revision.trim() ? revision.trim().slice(0, 40) : `Rev ${n}`;
    }
    const t = await repo.insert(ctx.c, 'takeoffs', {
      projectId: d.projectId!, fileName: d.fileName!, fileSizeMb: d.fileSizeMb ?? 0, pages: Math.max(1, d.pages ?? 1),
      status: 'Analyzing', progress: 0, detections: [], uploadedAt: new Date().toISOString(), hasFile: false,
      ...(base ? { revisionOf: base.id, revision: label, history: [{ at: new Date().toISOString(), by: ctx.actor, kind: 'revision', text: `${label} of ${base.fileName}` }] } : {}),
    } as unknown as Takeoff);
    await enqueue(ctx.c, t.id, 'analyze', { pdfKey: pdfKey(ctx.companyId, t.id), engine }, 'waiting_file');
    await log(ctx, `Started AI takeoff on ${t.fileName} (${t.pages} pages, ${ENGINE_LABEL[engine]})`, { type: 'takeoff', id: t.id });
    return out(ctx, t);
  },

  /** Store the drawing in MinIO and release the AI job that was waiting for it. */
  async putFile(ctx: Ctx, id: string, body: Readable | Buffer, contentType: string, sizeBytes?: number) {
    const t = await load(ctx, id);
    if (contentType !== 'application/pdf' && contentType !== 'application/octet-stream') throw bad('Drawings must be PDF files');
    const key = pdfKey(ctx.companyId, id);
    await storage.put('drawings', key, body, 'application/pdf');
    await ctx.c.query('update takeoffs set storage_key = $2, has_file = true, file_size_mb = coalesce($3, file_size_mb) where id = $1',
      [id, key, sizeBytes ? Math.round((sizeBytes / 1048576) * 100) / 100 : null]);
    await releaseWaiting(ctx.c, id);
    return out(ctx, { ...t, hasFile: true });
  },

  /** A signed link to the PDF (the viewer fetches it directly). */
  async fileLink(ctx: Ctx, id: string) {
    const r = (await ctx.c.query('select storage_key, file_name from takeoffs where id = $1', [id])).rows[0];
    if (!r) throw notFound('Takeoff');
    if (!r.storage_key) throw notFound('Drawing file');
    return { url: fileUrl('drawings', r.storage_key, 3600), fileName: r.file_name as string };
  },

  async setHasFile(ctx: Ctx, id: string, hasFile: boolean) {
    await load(ctx, id);
    if (!hasFile) {
      const r = (await ctx.c.query('select storage_key from takeoffs where id = $1', [id])).rows[0];
      if (r?.storage_key) await storage.remove('drawings', r.storage_key).catch(() => {});
      await ctx.c.query('update takeoffs set has_file = false, storage_key = null where id = $1', [id]);
    }
    return true;
  },

  async updateDetection(ctx: Ctx, id: string, detId: string, patch: unknown) {
    const t = await load(ctx, id);
    locked(t);
    const d = t.detections.find((x) => x.id === detId);
    if (!d) throw notFound('Item');
    const clean = cleanDetectionPatch(patch);
    const before = Object.fromEntries(Object.keys(clean).map((k) => [k, (d as unknown as Record<string, unknown>)[k]]));
    Object.assign(d, clean);
    const changed = Object.keys(clean).filter((k) => JSON.stringify(before[k]) !== JSON.stringify((clean as Record<string, unknown>)[k]));
    if (changed.length) record(ctx, t, { kind: changed.length === 1 && changed[0] === 'status' ? 'review' : 'edit', detId: d.id, text: `${d.name}: ${changed.map((k) => k === 'status' ? `${before.status} → ${d.status}` : k === 'qty' ? `quantity ${before.qty} → ${d.qty}` : k === 'commodityId' ? 'price-list item changed' : `${k} changed`).join(', ')}`,
      before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, (clean as Record<string, unknown>)[k]])), reason: reasonOf((patch as Record<string, unknown>)?.reason) });
    // The estimator's pick wins over automatic matching on later AI runs.
    if ('commodityId' in clean) (d as Detection & { matchedBy?: string }).matchedBy = 'manual';
    // Removing or restoring a device line, or changing its count, changes the devices the runs were worked out for.
    if (deviceLine(d) && (changed.includes('qty') || (changed.includes('status') && (before.status === 'rejected' || d.status === 'rejected')))) clearStaleApproval(ctx, t, `${d.name} changed`);
    return out(ctx, await repo.save(ctx.c, 'takeoffs', t));
  },
  async bulkStatus(ctx: Ctx, id: string, detIds: string[], status: Detection['status']) {
    const t = await load(ctx, id);
    locked(t);
    if (!DETECTION_STATUS.includes(status) || !Array.isArray(detIds)) throw bad('Pick items and a status');
    const hit = t.detections.filter((d) => detIds.includes(d.id) && d.status !== status);
    if (hit.some((d) => deviceLine(d) && (status === 'rejected' || d.status === 'rejected'))) clearStaleApproval(ctx, t, 'devices were removed or put back');
    hit.forEach((d) => { d.status = status; });
    if (hit.length) record(ctx, t, { kind: 'review', text: `${status === 'approved' ? 'Approved' : status === 'rejected' ? 'Rejected' : 'Reopened'} ${hit.length} item${hit.length === 1 ? '' : 's'}: ${hit.slice(0, 8).map((d) => d.name).join(', ')}${hit.length > 8 ? '…' : ''}`, after: { status, ids: hit.map((d) => d.id) } });
    return out(ctx, await repo.save(ctx.c, 'takeoffs', t));
  },
  async addDetection(ctx: Ctx, id: string, data: unknown) {
    const t = await load(ctx, id);
    locked(t);
    const d = cleanDetectionPatch(data);
    if (!d.name || d.qty === undefined || !d.unit) throw bad('Enter a name, quantity and unit');
    const added = { category: 'Other', status: 'approved', commodityId: null, ...d, id: crypto.randomUUID(), aiQty: 0, confidence: 1, pages: [], color: '#94a3b8' } as Detection;
    t.detections.push(added);
    record(ctx, t, { kind: 'add', detId: added.id, text: `Added ${added.qty} ${added.unit} ${added.name} by hand`, after: { name: added.name, qty: added.qty, unit: added.unit } });
    return out(ctx, await repo.save(ctx.c, 'takeoffs', t));
  },

  /** What still needs a look before sign-off (see takeoffExceptions). */
  async exceptions(ctx: Ctx, id: string) {
    const t = await load(ctx, id, false);
    return takeoffExceptions(t, await repo.list<Commodity>(ctx.c, 'commodities'));
  },

  /**
   * Sign off the review and generate an estimate from the approved items, plus the approved wire and conduit runs.
   * Blocking exceptions stop it unless the reviewer gives a reason, which is kept in the takeoff's history.
   */
  async approve(ctx: Ctx, id: string, body?: unknown) {
    const t = await load(ctx, id);
    locked(t);
    if (t.detections.some((d) => d.status === 'pending')) throw bad('Approve or reject every item before signing off');
    const commodities = await repo.list<Commodity>(ctx.c, 'commodities');
    const reason = reasonOf((body as Record<string, unknown> | undefined)?.reason);
    const blockers = takeoffExceptions(t, commodities).filter((x) => x.level === 'blocking');
    if (blockers.length && !reason) throw bad(`Check these first, or give a reason to sign off anyway: ${blockers.map((b) => b.text).join(' ')}`);
    if (blockers.length) record(ctx, t, { kind: 'override', text: `Signed off with ${blockers.length} open check${blockers.length === 1 ? '' : 's'}`, before: blockers.map((b) => b.text), reason });
    const project = await repo.get<Project>(ctx.c, 'projects', t.projectId);
    const client = await repo.find<Client>(ctx.c, 'clients', project.clientId);
    const co = (await ctx.c.query('select default_labor_rate, default_markup_pct, default_tax_pct from companies where id = my_company()')).rows[0];
    // Approved runs take the place of the AI's own wire and conduit lengths, so nothing is counted twice.
    const calc = t.electrical?.approved;
    const dets = calc?.replaceAiLengths ? t.detections.filter((d) => !isAiLength(d)) : t.detections;
    const lines = [...linesFromDetections(dets, commodities), ...(calc ? linesFromCalc(calc.lines, commodities, () => crypto.randomUUID()) : [])];
    const n = await next(ctx, 'estimate');
    const e = await repo.insert(ctx.c, 'estimates', {
      number: `EST-${n}`, projectId: t.projectId, takeoffId: t.id, title: `Takeoff: ${t.fileName}`, status: 'Draft',
      laborRate: client?.laborRate ?? co.default_labor_rate, markupPct: co.default_markup_pct, taxPct: co.default_tax_pct,
      lines, createdAt: today(), history: [{ at: new Date().toISOString(), by: ctx.actor, text: `Made from takeoff ${t.fileName}${calc ? ` with ${calc.lines.length} calculated wire and conduit lines` : ''}` }],
    } as Estimate);
    t.status = 'Approved';
    t.approvedAt = new Date().toISOString();
    t.estimateId = e.id;
    record(ctx, t, { kind: 'signoff', text: `Signed off into ${e.number} (${lines.length} lines)`, after: { estimateId: e.id } });
    await repo.save(ctx.c, 'takeoffs', t);
    await cancelJobs(ctx.c, id);
    await log(ctx, `Signed off takeoff and generated ${e.number}`, { type: 'estimate', id: e.id });
    return presentOne(ctx, 'estimates', e);
  },

  async remove(ctx: Ctx, id: string) {
    const t = await load(ctx, id);
    const r = (await ctx.c.query('select storage_key from takeoffs where id = $1', [id])).rows[0];
    await ctx.c.query('update estimates set takeoff_id = null where takeoff_id = $1', [id]);
    await repo.remove(ctx.c, 'takeoffs', id);
    if (r?.storage_key) await storage.remove('drawings', r.storage_key).catch(() => {});
    await log(ctx, `Removed takeoff ${t.fileName}`);
    return true;
  },

  async saveMeasures(ctx: Ctx, id: string, measures: unknown, scales: unknown) {
    const t = await load(ctx, id);
    locked(t, 'This takeoff is signed off. Measurements are locked.');
    if (!Array.isArray(measures) || (scales !== undefined && (typeof scales !== 'object' || Array.isArray(scales)))) throw bad('Bad measurements');
    let ms = measures as Measure[];
    for (const m of ms) {
      if (typeof m?.id !== 'string' || !['count', 'length'].includes(m.kind) || !Array.isArray(m.marks)) throw bad('Bad measurement');
      if (m.marks.some((k) => typeof k.page !== 'number' || !Array.isArray(k.points) || k.points.some((p) => !Array.isArray(p) || p.length !== 2 || p.some((n) => typeof n !== 'number')))) throw bad('Bad measurement points');
      // Building view marks: heights per point and the true 3D length.
      if (m.marks.some((k) => (k.z !== undefined && (!Array.isArray(k.z) || k.z.length !== k.points.length || k.z.some((n) => typeof n !== 'number' || !Number.isFinite(n))))
        || (k.lenFt !== undefined && (typeof k.lenFt !== 'number' || !(k.lenFt >= 0) || k.lenFt > 1e6)))) throw bad('Bad measurement points');
      if (m.dropFt !== undefined && (typeof m.dropFt !== 'number' || !(m.dropFt >= 0) || m.dropFt > 1000)) throw bad('Wire allowance must be 0 to 1000 ft');
    }
    // Marks added in the review are kept as they are: they change only through review-marks.
    ms = [...ms.filter((m) => !isReviewMeasure(m)), ...(t.measures ?? []).filter(isReviewMeasure)];
    const nextScales = (scales ?? {}) as Record<number, number>;
    if (JSON.stringify(t.measures ?? []) !== JSON.stringify(ms) || JSON.stringify(t.scales ?? {}) !== JSON.stringify(nextScales)) clearStaleApproval(ctx, t, 'measurements or scales changed');
    t.measures = ms;
    t.scales = nextScales;
    return out(ctx, await repo.save(ctx.c, 'takeoffs', t));
  },

  /** Redlines are notes on the sheets: they never change quantities, so they don't touch approvals and work after sign-off. */
  async saveRedlines(ctx: Ctx, id: string, raw: unknown) {
    const t = await load(ctx, id);
    if (ctx.field) throw forbidden('Redlines are drawn by the office');
    try { t.redlines = cleanRedlines(raw, ctx.actor); } catch (e) { if (e instanceof RedlineError) throw bad(e.message); throw e; }
    await ctx.c.query('update takeoffs set redlines = $2 where id = $1', [t.id, JSON.stringify(t.redlines)]);
    return out(ctx, t);
  },

  /** The electrical chain: panels, circuits, device links, wire settings, run edits, issue reviews and approved runs. */
  async saveElectrical(ctx: Ctx, id: string, raw: unknown) {
    const t = await load(ctx, id);
    locked(t, 'This takeoff is signed off. Its circuits are read-only.');
    let next;
    try { next = cleanElectrical(raw); } catch (e) { if (e instanceof ElecInputError) throw bad(e.message); throw e; }
    // Keep a readable trail of what changed.
    const note = electricalChangeNotes(t.electrical, next);
    // A check handed to someone must go to a person on this team, and they hear about it.
    const handed = Object.entries(next.issues ?? {}).filter(([k, v]) => v.assignee && v.assignee !== t.electrical?.issues?.[k]?.assignee);
    if (handed.length) {
      const ids = [...new Set(handed.map(([, v]) => v.assignee!))];
      const r = await ctx.c.query('select id, name from members where company_id = my_company() and id::text = any($1)', [ids]);
      const names = new Map(r.rows.map((x) => [x.id as string, x.name as string]));
      if (ids.some((x) => !names.has(x))) throw bad('A check can only be assigned to someone on your team');
      for (const id of ids) {
        const n = handed.filter(([, v]) => v.assignee === id).length;
        await log(ctx, `${n} model check${n === 1 ? '' : 's'} on ${t.fileName} assigned to ${names.get(id)}`, { type: 'takeoff', id: t.id }, ctx.actor, id);
      }
    }
    t.electrical = next;
    if (note) record(ctx, t, { kind: 'electrical', text: note.text, reason: note.reason });
    return out(ctx, await repo.save(ctx.c, 'takeoffs', t));
  },

  /** The panel schedules the AI read on the latest analysis (documented panels and circuits). */
  async panelSchedules(ctx: Ctx, id: string): Promise<PanelScheduleIn[]> {
    await load(ctx, id, false);
    const r = await ctx.c.query(`select panel_schedules from takeoff_results where takeoff_id = $1 and kind = 'analyze' order by created_at desc limit 1`, [id]);
    const list = (r.rows[0]?.panel_schedules ?? []) as PanelScheduleIn[];
    return Array.isArray(list) ? list.filter((p) => p && typeof p.panel === 'string' && Array.isArray(p.circuits)) : [];
  },

  /** Building view: which floor each sheet is, ceiling heights, and pinned notes (their photos go to storage). */
  async saveBuilding(ctx: Ctx, id: string, raw: unknown) {
    const t = await load(ctx, id);
    locked(t, 'This takeoff is signed off. The Building view is read-only.');
    const before = t.building;
    t.building = await cleanBuilding(ctx, raw, t.building);
    const shape = (b?: Takeoff['building']) => JSON.stringify({ floors: b?.floors ?? null, ceilings: b?.ceilings ?? null, takenOut: b?.takenOut ?? [] });
    if (shape(before) !== shape(t.building)) clearStaleApproval(ctx, t, 'floors, ceiling heights or the items in the 3D changed');
    return out(ctx, await repo.save(ctx.c, 'takeoffs', t));
  },

  /** A reviewer marks a missed device, a new line, a legend symbol, or where a line or panel stands (src/api/reviewMarks.ts). */
  async reviewMarks(ctx: Ctx, id: string, raw: unknown) {
    const t = await load(ctx, id);
    let r;
    try { r = applyReviewMarks(t, cleanReviewMarks(raw), ctx.actor, new Date().toISOString(), () => crypto.randomUUID()); }
    catch (e) { if (e instanceof ReviewMarkError) throw bad(e.message); throw e; }
    const d = t.detections.find((x) => x.id === r.detId);
    record(ctx, t, { kind: 'edit', detId: r.detId, text: r.text, ...(d ? { after: { name: d.name, qty: d.qty, unit: d.unit } } : {}) });
    if (r.qtyChanged) clearStaleApproval(ctx, t, 'a count was changed on the sheet');
    return { ...out(ctx, await repo.save(ctx.c, 'takeoffs', t)), changedId: r.detId };
  },

  /** Turn manual measurements into review items: counts as EA, lengths as FT with waste. Re-sending updates the same items. */
  async pushMeasures(ctx: Ctx, id: string) {
    const t = await load(ctx, id);
    locked(t);
    const commodities = await repo.list<Commodity>(ctx.c, 'commodities');
    let n = 0;
    for (const m of t.measures ?? []) {
      if (isReviewMeasure(m)) continue;
      const qty = measureQty(m, t.scales ?? {});
      if (qty === null || qty <= 0) continue;
      const c = commodities.find((x) => x.id === m.commodityId);
      const pages = [...new Set(m.marks.map((k) => k.page))].sort((a, b) => a - b);
      const ex = t.detections.find((d) => d.id === m.detectionId);
      if (ex) Object.assign(ex, { qty, name: m.name, commodityId: m.commodityId, pages, unit: m.kind === 'count' ? 'EA' : 'FT' });
      else {
        const d: Detection = { id: crypto.randomUUID(), name: m.name, category: categoryFor(c?.category), qty, aiQty: 0, unit: m.kind === 'count' ? 'EA' : 'FT', confidence: 1, pages, status: 'approved', commodityId: m.commodityId, color: m.color };
        t.detections.push(d);
        m.detectionId = d.id;
      }
      n++;
    }
    if (!n) throw bad('Nothing to send yet. Lengths need a scale on their page.');
    if (t.status === 'Uploaded' || t.status === 'Analyzing') { t.status = 'Ready for review'; t.progress = 100; await cancelJobs(ctx.c, id); }
    await repo.save(ctx.c, 'takeoffs', t);
    await log(ctx, `Added ${n} measured item${n === 1 ? '' : 's'} to the ${t.fileName} takeoff`, { type: 'takeoff', id });
    await ctx.c.query(`update takeoffs set history = coalesce(history, '[]'::jsonb) || $2::jsonb where id = $1`, [id, JSON.stringify([{ at: new Date().toISOString(), by: ctx.actor, kind: 'add', text: `Sent ${n} hand measurement${n === 1 ? '' : 's'} to the review` }])]);
    return n;
  },

  /** Run the AI again (after a failure, or on a new revision of the same file). */
  async reanalyze(ctx: Ctx, id: string, aiEngine?: unknown) {
    const t = await load(ctx, id);
    locked(t);
    const engine = cleanEngine(aiEngine === undefined ? await lastEngine(ctx, id) : aiEngine);
    if (clearStaleApproval(ctx, t, 'the drawing is being read again')) await repo.save(ctx.c, 'takeoffs', t);
    const r = (await ctx.c.query('select storage_key from takeoffs where id = $1', [id])).rows[0];
    await cancelJobs(ctx.c, id);
    await ctx.c.query(`update takeoffs set status = 'Analyzing', progress = 0 where id = $1`, [id]);
    await enqueue(ctx.c, id, 'analyze', { pdfKey: pdfKey(ctx.companyId, id), engine }, r?.storage_key ? 'queued' : 'waiting_file');
    await log(ctx, `Restarted AI takeoff on ${t.fileName} (${ENGINE_LABEL[engine]})`, { type: 'takeoff', id });
    return out(ctx, { ...t, status: 'Analyzing', progress: 0 });
  },

  /** Stop the AI while it reads the drawing. Lines already on the review stay; with none the takeoff waits for a restart. */
  async stopAi(ctx: Ctx, id: string) {
    const t = await load(ctx, id);
    locked(t);
    const r = await cancelJobs(ctx.c, id);
    if (t.status !== 'Analyzing' && !r.rowCount) throw bad('The AI isn\'t running on this takeoff');
    if (t.status === 'Analyzing') {
      Object.assign(t, t.detections.length ? { status: 'Ready for review', progress: 100 } : { status: 'Uploaded', progress: 0 });
      await ctx.c.query('update takeoffs set status = $2, progress = $3 where id = $1', [id, t.status, t.progress]);
    }
    await log(ctx, `Stopped AI takeoff on ${t.fileName}`, { type: 'takeoff', id });
    return out(ctx, t);
  },

  /** Ask the AI to find more symbols like the one boxed on a page. Results merge into the review list. */
  async findSimilar(ctx: Ctx, id: string, page: number, bboxPt: number[], name?: unknown) {
    const t = await load(ctx, id);
    locked(t);
    if (!Number.isInteger(page) || page < 1 || !Array.isArray(bboxPt) || bboxPt.length !== 4 || bboxPt.some((n) => typeof n !== 'number')) throw bad('Box one symbol on the drawing first');
    const r = (await ctx.c.query('select storage_key from takeoffs where id = $1', [id])).rows[0];
    if (!r?.storage_key) throw bad('Upload the drawing file first');
    const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : undefined;
    const jobId = await enqueue(ctx.c, id, 'find_similar', { pdfKey: r.storage_key, page, bboxPt, takeoffId: id, engine: await lastEngine(ctx, id), ...(label ? { name: label } : {}) });
    return { jobId };
  },

  /** Where the AI found each line on the drawing: the latest analysis plus any find-similar runs after it. */
  async marks(ctx: Ctx, id: string): Promise<TakeoffMarks> {
    const t = await load(ctx, id, false);
    const r = await ctx.c.query(`select kind, sheets, items, runs, model_version, created_at from takeoff_results where takeoff_id = $1 order by created_at`, [id]);
    const lastAnalyze = r.rows.map((x) => x.kind).lastIndexOf('analyze');
    const rows = lastAnalyze < 0 ? r.rows : r.rows.slice(lastAnalyze);
    return marksFrom(t.detections, rows.map((x) => ({ sheets: x.sheets, items: x.items, runs: x.runs })), rows.find((x) => x.kind === 'analyze')?.model_version ?? null);
  },

  /** Job status for the screen to poll while the AI works. */
  async jobs(ctx: Ctx, id: string) {
    await load(ctx, id, false);
    const r = await ctx.c.query(`select id, kind, status, progress, stage, error, coalesce(input->>'engine', 'prebuilt') as engine, created_at, updated_at from ai_jobs where takeoff_id = $1 order by created_at desc limit 20`, [id]);
    return r.rows;
  },

  /** Snap-and-measure on the server through the Python service, when it's running. */
  async measure(ctx: Ctx, id: string, body: { page: number; pointsPt: number[][]; ftPerPt: number; snap?: boolean; snapTolPt?: number; extraFt?: number; wastePct?: number }) {
    await load(ctx, id, false);
    if (!config.ai.serviceUrl) throw bad('Server-side measuring is not switched on yet', undefined);
    const r = (await ctx.c.query('select storage_key from takeoffs where id = $1', [id])).rows[0];
    if (!r?.storage_key) throw bad('Upload the drawing file first');
    if (!Number.isInteger(body?.page) || !Array.isArray(body.pointsPt) || typeof body.ftPerPt !== 'number') throw bad('Pick a page, points and a scale');
    const { snap, snapTolPt, extraFt, wastePct } = body;
    const payload = JSON.stringify({ pdfKey: r.storage_key, bucket: config.storage.bucketDrawings, page: body.page, pointsPt: body.pointsPt, ftPerPt: body.ftPerPt, snap, snapTolPt, extraFt, wastePct });
    const res = await fetch(`${config.ai.serviceUrl.replace(/\/$/, '')}/measure`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Breeze-Signature': hmacHex(config.internalSecret, payload) }, body: payload,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw bad('The AI service could not measure that');
    return res.json() as Promise<{ drawnFt: number; lengthFt: number; snappedPt: number[][]; snappedCount: number }>;
  },
};

type Num4 = [number, number, number, number];
interface ResultItem { id?: string; symbolId?: string | null; name?: string; label?: string; kind?: string; page?: number; bboxPt?: number[]; confidence?: number; method?: string; excluded?: string | null }
interface ResultRun { id?: string; name?: string; label?: string; kind?: string; page?: number; pathPt?: number[][]; lengthFt?: number | null; confidence?: number }
interface ResultSheet { page?: number; sheetNumber?: string | null; title?: string | null; type?: string; sizePt?: number[]; normalized?: boolean }
const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** Pair each AI item and run with its review line: by the AI key, then by the name the AI gave it, then by kind for runs. */
export function marksFrom(dets: (Detection & { kind?: string })[], results: { sheets?: ResultSheet[]; items?: ResultItem[]; runs?: ResultRun[] }[], modelVersion: string | null = null): TakeoffMarks {
  const byKey = new Map(dets.filter((d) => d.aiKey).map((d) => [d.aiKey!, d.id]));
  const byName = new Map(dets.map((d) => [d.name.toLowerCase(), d.id]));
  const detFor = (symbolId: string | null | undefined, name: string | undefined) =>
    (name ? byKey.get(aiKey(symbolId, name)) ?? byName.get(name.toLowerCase()) : undefined) ?? (symbolId ? dets.find((d) => d.aiKey?.startsWith(`${symbolId}|`))?.id : undefined) ?? null;
  const sheets = new Map<number, DrawingSheet>();
  const marks: DrawingMark[] = [];
  const runs: DrawingRun[] = [];
  results.forEach((res, ri) => {
    for (const s of res.sheets ?? []) {
      if (!isNum(s.page) || sheets.has(s.page)) continue;
      sheets.set(s.page, { page: s.page, sheetNumber: s.sheetNumber ?? null, title: s.title ?? null, type: s.type, normalized: s.normalized === true, ...(s.sizePt?.length === 2 && s.sizePt.every(isNum) ? { sizePt: [s.sizePt[0], s.sizePt[1]] as [number, number] } : {}) });
    }
    (res.items ?? []).forEach((i, n) => {
      if (!isNum(i.page) || !Array.isArray(i.bboxPt) || i.bboxPt.length !== 4 || !i.bboxPt.every(isNum)) return;
      marks.push({ id: i.id ?? `r${ri}-i${n}`, detId: detFor(i.symbolId, i.name ?? i.label), page: i.page, box: i.bboxPt as Num4, confidence: isNum(i.confidence) ? i.confidence : 0.8, method: i.method, excluded: i.excluded ?? null });
    });
    (res.runs ?? []).forEach((x, n) => {
      if (!isNum(x.page) || !Array.isArray(x.pathPt) || x.pathPt.length < 2 || !x.pathPt.every((p) => Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1]))) return;
      const named = detFor(null, x.name ?? x.label);
      const det = named ?? dets.find((d) => d.unit === 'FT' && x.kind && d.kind === x.kind)?.id ?? null;
      runs.push({ id: x.id ?? `r${ri}-r${n}`, detId: det, page: x.page, path: x.pathPt.map((p) => [p[0], p[1]] as [number, number]), lengthFt: isNum(x.lengthFt) ? x.lengthFt : null, confidence: isNum(x.confidence) ? x.confidence : 0.8 });
    });
  });
  return { sheets: [...sheets.values()].sort((a, b) => a.page - b.page), marks, runs, modelVersion };
}

const NOTE_TYPES: BuildingNote['type'][] = ['issue', 'missing', 'note', 'ok'];
const numMap = (v: unknown, what: string, lo: number, hi: number): Record<number, number> => {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw bad(`Bad ${what}`);
  const o: Record<number, number> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    if (!/^\d{1,4}$/.test(k) || typeof n !== 'number' || !(n >= lo && n <= hi)) throw bad(`Bad ${what}`);
    o[+k] = n;
  }
  return o;
};

/** Checks what the Building view saves. New photos (data: URLs) are stored; ones sent back unchanged keep their file. */
const REF_TRADES: RefTrade[] = ['architectural', 'structural', 'mechanical', 'plumbing', 'other'];
export async function cleanBuilding(ctx: Pick<Ctx, 'companyId' | 'c'>, raw: unknown, prev?: BuildingData): Promise<BuildingData> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Bad building data');
  const x = raw as Record<string, unknown>;
  const notesIn = x.notes ?? [];
  if (!Array.isArray(notesIn) || notesIn.length > 2000) throw bad('Bad notes');
  const old = new Map((prev?.notes ?? []).map((n) => [n.id, n]));
  const notes: BuildingNote[] = [];
  for (const n of notesIn as Partial<BuildingNote>[]) {
    if (!n || typeof n.id !== 'string' || !n.id || n.id.length > 80) throw bad('Bad note');
    if (!NOTE_TYPES.includes(n.type as BuildingNote['type'])) throw bad('Unknown note type');
    if (!Array.isArray(n.pos) || n.pos.length !== 3 || n.pos.some((v) => typeof v !== 'number' || !Number.isFinite(v))) throw bad('Bad note position');
    if (typeof n.floor !== 'number' || !Number.isInteger(n.floor)) throw bad('Bad note floor');
    const photos = n.photos === undefined ? [] : await storePhotos(ctx, n.photos, (old.get(n.id)?.photos ?? []) as unknown as StoredPhoto[], 'takeoff-notes');
    notes.push({
      id: n.id, type: n.type as BuildingNote['type'], text: typeof n.text === 'string' ? n.text.slice(0, 2000) : '', floor: n.floor, pos: n.pos as [number, number, number],
      ...(typeof n.page === 'number' ? { page: n.page } : {}), photos: photos as never,
      ...(typeof n.by === 'string' ? { by: n.by.slice(0, 120) } : {}), at: typeof n.at === 'string' ? n.at.slice(0, 40) : new Date().toISOString(),
    });
  }
  const dimsIn = x.dims ?? [];
  if (!Array.isArray(dimsIn) || dimsIn.length > 2000) throw bad('Bad dimensions');
  const dims: BuildingDim[] = (dimsIn as Partial<BuildingDim>[]).map((m) => {
    if (!m || typeof m.id !== 'string' || !m.id || m.id.length > 80 || typeof m.floor !== 'number' || !Number.isInteger(m.floor)) throw bad('Bad dimension');
    if (!Array.isArray(m.pts) || m.pts.length < 2 || m.pts.length > 500 || m.pts.some((p) => !Array.isArray(p) || p.length !== 3 || p.some((v) => typeof v !== 'number' || !Number.isFinite(v)))) throw bad('Bad dimension points');
    return { id: m.id, floor: m.floor, pts: m.pts, color: typeof m.color === 'string' ? m.color.slice(0, 20) : '#4cc9f0', ...(typeof m.by === 'string' ? { by: m.by.slice(0, 120) } : {}), at: typeof m.at === 'string' ? m.at.slice(0, 40) : new Date().toISOString() };
  });
  const viewsIn = x.views ?? [];
  if (!Array.isArray(viewsIn) || viewsIn.length > 200) throw bad('Bad saved views');
  const v3 = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e6);
  const views: BuildingView3D[] = (viewsIn as Partial<BuildingView3D>[]).map((v) => {
    if (!v || typeof v.id !== 'string' || !v.id || v.id.length > 80 || !v3(v.p) || !v3(v.t)) throw bad('Bad saved view');
    return {
      id: v.id, name: typeof v.name === 'string' && v.name.trim() ? v.name.trim().slice(0, 80) : 'View', p: v.p!, t: v.t!,
      ...(v.floor === 'all' || (typeof v.floor === 'number' && Number.isInteger(v.floor)) ? { floor: v.floor } : {}),
      ...(typeof v.by === 'string' ? { by: v.by.slice(0, 120) } : {}), at: typeof v.at === 'string' ? v.at.slice(0, 40) : new Date().toISOString(),
    };
  });
  const outIn = x.takenOut ?? [];
  if (!Array.isArray(outIn) || outIn.length > 20000 || outIn.some((i) => typeof i !== 'string' || !i || i.length > 160)) throw bad('Bad list of items taken out');
  const takenOut = [...new Set(outIn as string[])];
  const refIn = x.refModels ?? [];
  if (!Array.isArray(refIn) || refIn.length > 50) throw bad('Keep it to 50 models from other trades');
  const refModels: RefModel[] = [];
  for (const m of refIn as Partial<RefModel>[]) {
    if (!m || typeof m.id !== 'string' || !m.id || m.id.length > 80) throw bad('Bad model');
    if (!['ifc', 'gltf', 'glb', 'obj'].includes(m.format as string)) throw bad('Models must be IFC, glTF, GLB or OBJ');
    if (!REF_TRADES.includes(m.trade as RefTrade)) throw bad('Unknown trade');
    if (!['ft', 'in', 'm', 'mm'].includes(m.units as string)) throw bad('Unknown model units');
    if (!v3(m.offset) || typeof m.rotateDeg !== 'number' || !Number.isFinite(m.rotateDeg)) throw bad('Bad model placement');
    if (typeof m.documentId !== 'string' || !isUuid(m.documentId)) throw bad('A model must be a file in the project documents');
    const doc = await ctx.c.query('select 1 from documents where id = $1', [m.documentId]);
    if (!doc.rowCount) throw bad('That model file is not in your documents');
    refModels.push({
      id: m.id, name: typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 120) : 'Model', fileName: typeof m.fileName === 'string' ? m.fileName.slice(0, 200) : '',
      format: m.format as RefModel['format'], documentId: m.documentId, trade: m.trade as RefTrade, units: m.units as RefModel['units'],
      offset: m.offset as [number, number, number], rotateDeg: ((m.rotateDeg % 360) + 360) % 360, visible: m.visible !== false,
      ...(typeof m.objects === 'number' && Number.isInteger(m.objects) && m.objects >= 0 ? { objects: m.objects } : {}),
      ...(typeof m.by === 'string' ? { by: m.by.slice(0, 120) } : {}), at: typeof m.at === 'string' ? m.at.slice(0, 40) : new Date().toISOString(),
    });
  }
  return { floors: numMap(x.floors, 'floor list', -99, 200), ceilings: numMap(x.ceilings, 'ceiling height', 6, 60), notes, dims, views, refModels, ...(takenOut.length ? { takenOut } : {}) };
}
