// Service work rules shared by the web app, the browser-only build and the API: customer sites (store numbers, site ids,
// fences), repeat-call templates, the life of a call (open, scheduled, in progress, done, approved by a supervisor,
// invoiced), visits with real times, and the invoice lines for approved work. Searching a customer's or a site's
// history works on the same records.
import type { COMaterial, InvoiceLine, ServiceCall, ServicePriority, ServiceSite, ServiceStatus, ServiceTemplate, ServiceVisit } from './types';
import { checkEntry, paidMinutes, TimeRuleError } from './timeRules';

export class ServiceRuleError extends Error {}
const bad = (m: string): never => { throw new ServiceRuleError(m); };

export const SERVICE_PRIORITIES: ServicePriority[] = ['Routine', 'Urgent', 'Emergency'];
export const SERVICE_STATUSES: ServiceStatus[] = ['Open', 'Scheduled', 'In Progress', 'Done', 'Approved', 'Invoiced', 'Cancelled'];

const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** A site needs a name and an address; the fence, when given, has to be a real place with a sensible radius. */
export function cleanSite(raw: unknown): Omit<ServiceSite, 'id' | 'createdAt'> {
  if (!raw || typeof raw !== 'object') bad('Bad site');
  const x = raw as Record<string, unknown>;
  const name = str(x.name, 200), address = str(x.address, 300), clientId = str(x.clientId, 100);
  if (!clientId) bad('Pick the customer');
  if (!name) bad('Name the site');
  if (!address) bad('Add the site address');
  let geofence: ServiceSite['geofence'] = null;
  const g = x.geofence as Record<string, unknown> | null | undefined;
  if (g && typeof g === 'object') {
    const lat = Number(g.lat), lng = Number(g.lng), radiusFt = Math.round(Number(g.radiusFt ?? 300));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) bad('The fence needs a real latitude and longitude');
    if (!(radiusFt >= 50 && radiusFt <= 5000)) bad('Fence radius must be 50 to 5,000 ft');
    geofence = { lat, lng, radiusFt };
  }
  return {
    clientId, name, address, geofence, storeNumber: str(x.storeNumber, 40), siteCode: str(x.siteCode, 60),
    contactName: str(x.contactName, 120), contactPhone: str(x.contactPhone, 40), notes: str(x.notes, 2000), active: x.active !== false,
  };
}
/** Two sites of one customer can't share a store number. */
export function assertUniqueStore(sites: Pick<ServiceSite, 'id' | 'clientId' | 'storeNumber' | 'name'>[], s: Pick<ServiceSite, 'clientId' | 'storeNumber'> & { id?: string }) {
  if (!s.storeNumber) return;
  const dup = sites.find((x) => x.id !== s.id && x.clientId === s.clientId && x.storeNumber.toLowerCase() === s.storeNumber.toLowerCase());
  if (dup) bad(`Store number ${s.storeNumber} is already used by ${dup.name}`);
}

const cleanMaterials = (raw: unknown): COMaterial[] => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) bad('Materials must be a list');
  return (raw as Record<string, unknown>[]).slice(0, 200).map((m, i) => {
    const description = str(m?.description, 200), qty = Number(m?.qty), unitCost = Number(m?.unitCost ?? 0);
    if (!description) bad(`Material line ${i + 1} needs a description`);
    if (!Number.isFinite(qty) || qty <= 0) bad(`Material line ${i + 1} needs a quantity above zero`);
    if (!Number.isFinite(unitCost) || unitCost < 0) bad(`Material line ${i + 1} has a bad cost`);
    return { id: str(m.id, 100) || `m-${i}-${Math.random().toString(36).slice(2, 8)}`, description, qty, unit: str(m.unit, 20) || 'EA', unitCost };
  });
};
export { cleanMaterials as cleanServiceMaterials };

export function cleanTemplate(raw: unknown): Omit<ServiceTemplate, 'id'> {
  if (!raw || typeof raw !== 'object') bad('Bad template');
  const x = raw as Record<string, unknown>;
  const name = str(x.name, 200);
  if (!name) bad('Name the template');
  const priority = (SERVICE_PRIORITIES.includes(x.priority as ServicePriority) ? x.priority : 'Routine') as ServicePriority;
  const checklist = Array.isArray(x.checklist) ? (x.checklist as unknown[]).map((c) => str(c, 200)).filter(Boolean).slice(0, 50) : [];
  const estHours = Number(x.estHours ?? 0);
  if (!Number.isFinite(estHours) || estHours < 0 || estHours > 200) bad('Estimated hours must be 0 to 200');
  return { name, description: str(x.description, 2000), priority, checklist, materials: cleanMaterials(x.materials), estHours };
}

/** A visit is one tech's trip: a real date and times (same checks as time entries) and what they did. */
export function cleanVisit(raw: unknown, techIds: string[]): Omit<ServiceVisit, 'id'> {
  if (!raw || typeof raw !== 'object') bad('Bad visit');
  const x = raw as Record<string, unknown>;
  const techId = str(x.techId, 100);
  if (!techId) bad('Pick the tech');
  if (!techIds.includes(techId)) bad('That tech isn\'t on this call. Assign them first.');
  const v = { techId, date: str(x.date, 10), start: str(x.start, 5), end: str(x.end, 5), breakMin: Math.round(Number(x.breakMin ?? 0)) || 0, workDone: str(x.workDone, 4000) };
  try { checkEntry(v); } catch (e) { if (e instanceof TimeRuleError) bad(e.message); throw e; }
  return v;
}
export const visitHours = (v: Pick<ServiceVisit, 'start' | 'end' | 'breakMin'>) => Math.round((paidMinutes(v) / 60) * 100) / 100;

/** Where a call can go next. Approving and invoicing have their own steps; the rest is a plain status change. */
const NEXT: Record<ServiceStatus, ServiceStatus[]> = {
  Open: ['Scheduled', 'In Progress', 'Cancelled'],
  Scheduled: ['Open', 'In Progress', 'Cancelled'],
  'In Progress': ['Scheduled', 'Done'],
  Done: ['In Progress'],
  Approved: [],
  Invoiced: [],
  Cancelled: ['Open'],
};
export const canMove = (from: ServiceStatus, to: ServiceStatus) => NEXT[from].includes(to);

/** What a call has to have before it moves on. Throws with the first thing missing. */
export function assertCanMove(c: Pick<ServiceCall, 'status' | 'techIds' | 'scheduledFor' | 'visits' | 'checklist' | 'notes'>, to: ServiceStatus) {
  if (!canMove(c.status, to)) bad(`A call that is ${c.status.toLowerCase()} can't be marked ${to.toLowerCase()}`);
  if (to === 'Scheduled' && (!c.techIds.length || !c.scheduledFor)) bad('Assign a tech and a date to schedule the call');
  if (to === 'Done') {
    if (!c.visits.length) bad('Record at least one visit with the times on site');
    if (c.visits.some((v) => !v.workDone.trim())) bad('Say what was done on each visit');
    const open = c.checklist.filter((i) => !i.done);
    if (open.length && !c.notes.trim()) bad(`Finish the checklist, or say in the notes why it wasn't done: ${open.map((i) => i.text).join(', ')}`);
  }
}

export interface ServiceTotals { hours: number; labor: number; material: number; total: number }
export function serviceTotals(c: Pick<ServiceCall, 'visits' | 'materials'>, laborRate: number): ServiceTotals {
  const hours = Math.round(c.visits.reduce((a, v) => a + paidMinutes(v), 0) / 60 * 100) / 100;
  const material = Math.round(c.materials.reduce((a, m) => a + m.qty * m.unitCost, 0) * 100) / 100;
  const labor = Math.round(hours * laborRate * 100) / 100;
  return { hours, labor, material, total: Math.round((labor + material) * 100) / 100 };
}

/** Invoice lines for approved calls: labor at the customer's rate per call, then each call's materials at cost. */
export function serviceInvoiceLines(calls: Pick<ServiceCall, 'id' | 'number' | 'title' | 'visits' | 'materials' | 'customerRef' | 'siteId'>[], sites: Pick<ServiceSite, 'id' | 'name' | 'storeNumber'>[], laborRate: number): InvoiceLine[] {
  const lines: InvoiceLine[] = [];
  for (const c of calls) {
    const s = sites.find((x) => x.id === c.siteId);
    const where = s ? `${s.name}${s.storeNumber ? ` (store ${s.storeNumber})` : ''}` : 'Site';
    const t = serviceTotals(c, laborRate);
    const ref = `${c.number}${c.customerRef ? ` · PO ${c.customerRef}` : ''}`;
    if (t.hours) lines.push({ id: `l-${c.id}-labor`, description: `${ref} · ${where} · ${c.title}: labor, ${c.visits.length} visit${c.visits.length === 1 ? '' : 's'}`, qty: t.hours, unitPrice: laborRate, ref: `service:${c.id}` });
    for (const m of c.materials) lines.push({ id: `l-${c.id}-${m.id}`, description: `${ref} · ${m.description} (${m.unit})`, qty: m.qty, unitPrice: m.unitCost, ref: `service:${c.id}` });
  }
  return lines;
}

/** A new call from a template: its checklist (all open), its usual materials and its priority. */
export function fromTemplate(t: Pick<ServiceTemplate, 'name' | 'description' | 'priority' | 'checklist' | 'materials'>) {
  return {
    title: t.name, description: t.description, priority: t.priority,
    checklist: t.checklist.map((text) => ({ text, done: false })),
    materials: t.materials.map((m, i) => ({ ...m, id: `m-${i}-${Math.random().toString(36).slice(2, 8)}` })),
  };
}

/** Search calls by customer, site, store number, site id, address, call number or anything written on the call. */
export function searchCalls<C extends Pick<ServiceCall, 'number' | 'title' | 'description' | 'notes' | 'siteId' | 'clientId' | 'customerRef' | 'visits'>>(
  calls: C[], sites: Pick<ServiceSite, 'id' | 'name' | 'storeNumber' | 'siteCode' | 'address'>[], clients: { id: string; name: string }[], q: string,
): C[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return calls;
  return calls.filter((c) => {
    const s = sites.find((x) => x.id === c.siteId);
    const hay = [c.number, c.title, c.description, c.notes, c.customerRef, s?.name, s?.storeNumber && `store ${s.storeNumber}`, s?.storeNumber, s?.siteCode, s?.address,
      clients.find((x) => x.id === c.clientId)?.name, ...c.visits.map((v) => v.workDone)].filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
