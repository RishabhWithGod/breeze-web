// The Sunbury Elementary demo takeoff: always in the takeoff list, in every workspace, so the Building view can be shown
// to a client at any time. It lives in this browser, not on the server: reviewing it, measuring and marking all work,
// it can't be deleted or signed off, and "Reset demo" puts it back the way it started.
import type { AiJobInfo, BuildingData, Detection, ElectricalData, Measure, Takeoff } from './types';
import { ApiError } from './errors';
import { DEMO_TAKEOFF_ID, demoDetections, demoPanelSchedules, isDemoTakeoff } from '@/pages/takeoffs/building/demo';
import { cleanElectrical, electricalChangeNotes, takeoffExceptions, type PanelScheduleIn, type TakeoffException } from './electrical';
import { applyReviewMarks, cleanReviewMarks, isReviewMeasure, ReviewMarkError } from './reviewMarks';

export { DEMO_TAKEOFF_ID, isDemoTakeoff };
export const DEMO_PROJECT = { id: 'demo-sunbury-project', name: 'Sunbury Elementary (demo)' };

const KEY = 'breeze.demoTakeoff.v1';

function fresh(): Takeoff {
  return {
    id: DEMO_TAKEOFF_ID, projectId: DEMO_PROJECT.id, fileName: 'Sunbury Elementary E-Series (demo)', fileSizeMb: 6.4, pages: 6,
    status: 'Ready for review', progress: 100, detections: demoDetections(), uploadedAt: new Date(Date.now() - 2 * 3600e3).toISOString(),
    measures: [], scales: {}, building: {},
  };
}

let cache: Takeoff | null = null;
function load(): Takeoff {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(KEY);
    const t = raw ? (JSON.parse(raw) as Takeoff) : null;
    // A saved demo from an older layout is replaced, so its lines always match the building.
    const ids = new Set(demoDetections().map((d) => d.id));
    if (t && t.id === DEMO_TAKEOFF_ID && t.detections.filter((d) => d.aiQty > 0).every((d) => ids.has(d.id))) return (cache = t);
  } catch { /* storage blocked or bad JSON: start fresh */ }
  return (cache = fresh());
}
function save(t: Takeoff) {
  cache = t;
  try { localStorage.setItem(KEY, JSON.stringify(t)); } catch { /* full or blocked: keep it for this visit */ }
}
const out = <T,>(v: T) => Promise.resolve(structuredClone(v));
const change = <T,>(fn: (t: Takeoff) => T) => { const t = structuredClone(load()); const r = fn(t); save(t); return out(r); };

/** Back to the start: every line as the AI found it, no measurements, marks or notes. */
export function resetDemoTakeoff() { save(fresh()); return out(true); }

type TakeoffsApi = {
  list: () => Promise<Takeoff[]>;
  get: (id: string) => Promise<Takeoff>;
  updateDetection: (id: string, detId: string, patch: Partial<Detection> & { reason?: string }) => Promise<Takeoff>;
  bulkStatus: (id: string, detIds: string[], status: Detection['status']) => Promise<Takeoff>;
  addDetection: (id: string, d: Omit<Detection, 'id' | 'aiQty' | 'confidence' | 'pages' | 'color'>) => Promise<Takeoff>;
  approve: (id: string, opts?: { reason?: string }) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
  reanalyze: (id: string) => Promise<Takeoff>;
  stopAi: (id: string) => Promise<Takeoff>;
  aiJobs: (id: string) => Promise<AiJobInfo[]>;
  findSimilar: (id: string, page: number, bboxPt: number[], name?: string) => Promise<{ jobId: string }>;
  setHasFile: (id: string, hasFile: boolean) => Promise<unknown>;
  marks: (id: string) => Promise<unknown>;
  saveMeasures: (id: string, measures: Measure[], scales: Record<number, number>) => Promise<Takeoff>;
  reviewMarks: (id: string, body: unknown) => Promise<Takeoff & { changedId?: string }>;
  saveBuilding: (id: string, building: BuildingData) => Promise<Takeoff>;
  pushMeasures: (id: string) => Promise<number>;
  saveElectrical: (id: string, data: ElectricalData) => Promise<Takeoff>;
  panelSchedules: (id: string) => Promise<PanelScheduleIn[]>;
  exceptions: (id: string) => Promise<TakeoffException[]>;
};

/** Puts the demo in front of the real takeoffs, and answers every call about it here. */
export function withDemoTakeoff<A extends TakeoffsApi>(real: A, qtyOf: (m: Measure, scales: Record<number, number>) => number | null): A {
  const no = (what: string) => Promise.reject(new ApiError(`This is the demo takeoff, so it can't be ${what}. Use Reset demo to start it over.`));
  const demo: TakeoffsApi = {
    list: async () => [load(), ...(await real.list()).filter((t) => t.id !== DEMO_TAKEOFF_ID)],
    get: (id) => (isDemoTakeoff(id) ? out(load()) : real.get(id)),
    updateDetection: (id, detId, patch) => (isDemoTakeoff(id) ? change((t) => { const d = t.detections.find((x) => x.id === detId); if (!d) throw new ApiError('Item not found'); Object.assign(d, patch); return t; }) : real.updateDetection(id, detId, patch)),
    bulkStatus: (id, detIds, status) => (isDemoTakeoff(id) ? change((t) => { t.detections.forEach((d) => { if (detIds.includes(d.id)) d.status = status; }); return t; }) : real.bulkStatus(id, detIds, status)),
    addDetection: (id, d) => (isDemoTakeoff(id) ? change((t) => { t.detections.push({ ...d, id: `dm-add-${Date.now().toString(36)}`, aiQty: 0, confidence: 1, pages: [], color: '#94a3b8' }); return t; }) : real.addDetection(id, d)),
    approve: (id, opts) => (isDemoTakeoff(id) ? no('signed off') : real.approve(id, opts)),
    remove: (id) => (isDemoTakeoff(id) ? no('deleted') : real.remove(id)),
    reanalyze: (id) => (isDemoTakeoff(id) ? no('run again') : real.reanalyze(id)),
    stopAi: (id) => (isDemoTakeoff(id) ? no('stopped') : real.stopAi(id)),
    aiJobs: (id) => (isDemoTakeoff(id) ? out([]) : real.aiJobs(id)),
    findSimilar: (id, page, bbox, name) => (isDemoTakeoff(id) ? no('searched for more symbols') : real.findSimilar(id, page, bbox, name)),
    setHasFile: (id, has) => (isDemoTakeoff(id) ? out(true) : real.setHasFile(id, has)),
    marks: (id) => (isDemoTakeoff(id) ? out({ sheets: [], marks: [], runs: [] }) : real.marks(id)),
    saveMeasures: (id, measures, scales) => (isDemoTakeoff(id) ? change((t) => { t.measures = [...measures.filter((m) => !isReviewMeasure(m)), ...(t.measures ?? []).filter(isReviewMeasure)]; t.scales = scales; return t; }) : real.saveMeasures(id, measures, scales)),
    reviewMarks: (id, body) => (isDemoTakeoff(id) ? change((t) => {
      let r;
      try { r = applyReviewMarks(t, cleanReviewMarks(body), 'You', new Date().toISOString(), () => `dm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`); }
      catch (e) { if (e instanceof ReviewMarkError) throw new ApiError(e.message); throw e; }
      t.history = [...(t.history ?? []), { at: new Date().toISOString(), by: 'You', kind: 'edit' as const, detId: r.detId, text: r.text }].slice(-500);
      return { ...t, changedId: r.detId };
    }) : real.reviewMarks(id, body)),
    saveBuilding: (id, building) => (isDemoTakeoff(id) ? change((t) => { t.building = building; return t; }) : real.saveBuilding(id, building)),
    saveElectrical: (id, data) => (isDemoTakeoff(id) ? change((t) => {
      let clean: ElectricalData;
      try { clean = cleanElectrical(data); } catch (e) { throw new ApiError(e instanceof Error ? e.message : 'Bad electrical data'); }
      const note = electricalChangeNotes(t.electrical, clean);
      t.electrical = clean;
      if (note) t.history = [...(t.history ?? []), { at: new Date().toISOString(), by: 'You', kind: 'electrical' as const, text: note.text, reason: note.reason }].slice(-500);
      return t;
    }) : real.saveElectrical(id, data)),
    panelSchedules: (id) => (isDemoTakeoff(id) ? out(demoPanelSchedules()) : real.panelSchedules(id)),
    exceptions: (id) => (isDemoTakeoff(id) ? out(takeoffExceptions(load(), [])) : real.exceptions(id)),
    pushMeasures: (id) => {
      if (!isDemoTakeoff(id)) return real.pushMeasures(id);
      return change((t) => {
        let n = 0;
        for (const m of t.measures ?? []) {
          if (isReviewMeasure(m)) continue;
          const qty = qtyOf(m, t.scales ?? {});
          if (qty === null || qty <= 0) continue;
          const unit = m.kind === 'count' ? 'EA' : 'FT', pages = [...new Set(m.marks.map((k) => k.page))].sort((a, b) => a - b);
          const ex = t.detections.find((d) => d.id === m.detectionId);
          if (ex) Object.assign(ex, { qty, name: m.name, commodityId: m.commodityId, pages, unit });
          else {
            const d: Detection = { id: `dm-m-${Date.now().toString(36)}-${n}`, name: m.name, category: m.kind === 'count' ? 'Devices' : 'Wire', qty, aiQty: 0, unit, confidence: 1, pages, status: 'approved', commodityId: m.commodityId, color: m.color };
            t.detections.push(d);
            m.detectionId = d.id;
          }
          n++;
        }
        if (!n) throw new ApiError('Nothing to send yet.');
        return n;
      });
    },
  };
  return Object.assign({}, real, demo);
}
