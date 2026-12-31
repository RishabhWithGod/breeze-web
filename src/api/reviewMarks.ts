// Marks a reviewer adds on the sheet in the takeoff review: a device the AI missed, a new line clicked straight from the
// drawing, a legend symbol boxed by hand, a line placed that had no spot, or a panel put where it stands. Shared by the
// browser demo (src/api/index.ts) and the server (server/src/services/takeoffs.ts) so both keep the same rules.
//
// Each line's hand marks live in one Measure with `review: true` (id `rv-<line id>`), one point per mark, in the sheet's
// shown page units like every hand measurement. A mark with `adds` counts toward the line's quantity (the AI missed it);
// one without only shows where the line is (the count was already right). The marks are drawn on the sheet, stand in
// the Building view and the circuits like any other device, and are kept when the AI runs again.
import type { Detection, DetectionCategory, Measure, MeasureMark, Takeoff } from './types';

export const REVIEW_PREFIX = 'rv-';
export const isReviewMeasure = (m: Pick<Measure, 'review'>) => m.review === true;
export const reviewMeasureId = (detId: string) => `${REVIEW_PREFIX}${detId}`;

/** Types a reviewer can pick for a new line, named so the 3D view and the circuits know what each one is. */
export const LINE_TYPES: { key: string; name: string; category: DetectionCategory }[] = [
  { key: 'receptacle', name: 'Duplex receptacle', category: 'Devices' },
  { key: 'gfci', name: 'GFCI receptacle', category: 'Devices' },
  { key: 'switch', name: 'Single pole switch', category: 'Devices' },
  { key: 'light', name: 'Light fixture', category: 'Devices' },
  { key: 'exit', name: 'Exit sign', category: 'Devices' },
  { key: 'junction', name: 'Junction box (connection for equipment)', category: 'Equipment' },
  { key: 'panel', name: 'Panel', category: 'Equipment' },
  { key: 'other', name: 'Other item', category: 'Other' },
];

const PALETTE = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#475569'];
const CATS: DetectionCategory[] = ['Conduit & Fittings', 'Wire', 'Devices', 'Equipment', 'Grounding', 'Other'];

export type ReviewMarkInput =
  | { op: 'add'; detId?: string; line?: { name: string; category?: DetectionCategory; unit?: string; commodityId?: string | null }; page: number; points: [number, number][]; adds: boolean }
  | { op: 'remove'; detId: string; markId: string };

export class ReviewMarkError extends Error {}

/** Checks a request from the screen; throws ReviewMarkError with a plain message. */
export function cleanReviewMarks(raw: unknown): ReviewMarkInput {
  const x = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (x.op === 'remove') {
    if (typeof x.detId !== 'string' || typeof x.markId !== 'string') throw new ReviewMarkError('Pick the mark to remove');
    return { op: 'remove', detId: x.detId, markId: x.markId };
  }
  if (x.op !== 'add') throw new ReviewMarkError('Unknown change');
  if (!Number.isInteger(x.page) || (x.page as number) < 1 || (x.page as number) > 10000) throw new ReviewMarkError('Pick a sheet');
  const pts = Array.isArray(x.points) ? x.points : [];
  if (!pts.length || pts.length > 500 || pts.some((p) => !Array.isArray(p) || p.length !== 2 || p.some((n) => typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 1e6)))
    throw new ReviewMarkError('Click on the sheet where the item is');
  const out: ReviewMarkInput = { op: 'add', page: x.page as number, points: (pts as number[][]).map((p) => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]), adds: x.adds !== false };
  if (typeof x.detId === 'string') out.detId = x.detId;
  else {
    const l = (x.line && typeof x.line === 'object' ? x.line : {}) as Record<string, unknown>;
    const name = typeof l.name === 'string' ? l.name.trim().slice(0, 200) : '';
    if (!name) throw new ReviewMarkError('Give the new line a name');
    out.line = {
      name,
      category: CATS.includes(l.category as DetectionCategory) ? l.category as DetectionCategory : 'Other',
      unit: typeof l.unit === 'string' && l.unit.trim() ? l.unit.trim().slice(0, 20) : 'EA',
      commodityId: typeof l.commodityId === 'string' ? l.commodityId : null,
    };
  }
  return out;
}

/**
 * Applies one change to the takeoff in place. Returns the line it touched and a sentence for the history.
 * `newId` makes ids (crypto.randomUUID on the server, the demo's own on the browser).
 */
export function applyReviewMarks(t: Takeoff, input: ReviewMarkInput, by: string, at: string, newId: () => string): { detId: string; text: string; qtyChanged: boolean } {
  if (t.status === 'Approved') throw new ReviewMarkError('This takeoff is signed off');
  t.measures = [...(t.measures ?? [])];
  if (input.op === 'remove') {
    const d = t.detections.find((x) => x.id === input.detId);
    const mi = t.measures.findIndex((m) => isReviewMeasure(m) && m.detectionId === input.detId);
    const m = mi >= 0 ? t.measures[mi] : undefined;
    const k = m?.marks.find((x) => x.id === input.markId);
    if (!d || !m || !k) throw new ReviewMarkError('That mark is already gone');
    const marks = m.marks.filter((x) => x.id !== k.id);
    t.measures[mi] = { ...m, marks };
    if (!marks.length) t.measures.splice(mi, 1);
    if (k.adds) d.qty = Math.max(0, d.qty - k.points.length);
    syncPages(t, d);
    return { detId: d.id, text: k.adds ? `Removed a hand mark from ${d.name} (now ${d.qty} ${d.unit})` : `Removed a placed spot from ${d.name}`, qtyChanged: !!k.adds };
  }

  let d = input.detId ? t.detections.find((x) => x.id === input.detId) : undefined;
  if (input.detId && !d) throw new ReviewMarkError('That line was removed. Pick another one.');
  const counts = (line: Pick<Detection, 'unit'>) => input.adds && line.unit === 'EA';
  let created = false;
  if (!d) {
    const l = input.line!;
    d = {
      id: newId(), name: l.name, category: l.category ?? 'Other', qty: 0, aiQty: 0, unit: l.unit ?? 'EA', confidence: 1, pages: [],
      status: 'approved', commodityId: l.commodityId ?? null, color: PALETTE[t.detections.length % PALETTE.length],
    };
    t.detections = [...t.detections, d];
    created = true;
  }
  const line = d;
  const mid = reviewMeasureId(line.id);
  let mi = t.measures.findIndex((m) => m.id === mid || (isReviewMeasure(m) && m.detectionId === line.id));
  if (mi < 0) {
    t.measures.push({ id: mid, name: line.name, kind: 'count', color: line.color, commodityId: line.commodityId, wastePct: 0, marks: [], detectionId: line.id, review: true });
    mi = t.measures.length - 1;
  }
  const adds = counts(line);
  const marks: MeasureMark[] = input.points.map((p) => ({ id: newId(), page: input.page, points: [p], by, at, adds }));
  const m = t.measures[mi];
  t.measures[mi] = { ...m, name: line.name, color: line.color, marks: [...m.marks, ...marks] };
  if (adds) line.qty += marks.length;
  syncPages(t, line);
  const n = marks.length;
  const text = created ? `Added ${line.name} from the sheet (${line.qty} ${line.unit})`
    : adds ? `Added ${n} missed ${line.name} on the sheet (now ${line.qty} ${line.unit})`
    : `Placed ${line.name} on the sheet (${n} spot${n === 1 ? '' : 's'}, quantity unchanged)`;
  return { detId: line.id, text, qtyChanged: adds };
}

function syncPages(t: Takeoff, d: Detection) {
  const own = (t.measures ?? []).filter((m) => isReviewMeasure(m) && m.detectionId === d.id).flatMap((m) => m.marks.map((k) => k.page));
  d.pages = [...new Set([...d.pages, ...own])].sort((a, b) => a - b);
}

/**
 * The AI ran again (or found every copy of a symbol). A hand mark it now finds itself would be counted twice, so a mark
 * that sits inside one of the AI's boxes on its page stops adding to the count. Returns how many stopped. Boxes are in
 * the AI's page units; hand marks are in shown page units, which are the same unless the sheet is rotated.
 */
export function absorbHandMarks(t: Takeoff, detId: string, found: { page: number; box: [number, number, number, number] }[]): number {
  const d = t.detections.find((x) => x.id === detId);
  if (!d || !found.length) return 0;
  let n = 0;
  t.measures = (t.measures ?? []).map((m) => {
    if (!isReviewMeasure(m) || m.detectionId !== detId) return m;
    return { ...m, marks: m.marks.map((k) => {
      if (!k.adds) return k;
      const [x, y] = k.points[0] ?? [NaN, NaN];
      const hit = found.some((f) => f.page === k.page && x >= f.box[0] - 4 && x <= f.box[2] + 4 && y >= f.box[1] - 4 && y <= f.box[3] + 4);
      if (!hit) return k;
      n++;
      return { ...k, adds: false };
    }) };
  });
  if (n) d.qty = Math.max(0, d.qty - n);
  return n;
}

/**
 * After a fresh AI analysis the AI's lines get new ids. Each line's hand marks move to the new line of the same name,
 * and the marks the AI missed are added to its count again. A line that no longer exists keeps its marks on a line of
 * its own, so nothing a reviewer added is lost.
 */
export function carryHandMarks(t: Takeoff, previous: Pick<Detection, 'id' | 'name' | 'unit'>[], newId: () => string) {
  for (const m of t.measures ?? []) {
    if (!isReviewMeasure(m) || !m.detectionId || t.detections.some((d) => d.id === m.detectionId)) continue;
    const old = previous.find((d) => d.id === m.detectionId);
    const name = old?.name ?? m.name;
    let d = t.detections.find((x) => x.name === name && x.unit === (old?.unit ?? 'EA'));
    if (!d) {
      d = { id: newId(), name, category: 'Other', qty: 0, aiQty: 0, unit: old?.unit ?? 'EA', confidence: 1, pages: [], status: 'approved', commodityId: m.commodityId, color: m.color };
      t.detections.push(d);
    }
    m.detectionId = d.id;
    m.id = reviewMeasureId(d.id);
    d.qty += m.marks.filter((k) => k.adds).reduce((a, k) => a + k.points.length, 0);
    d.pages = [...new Set([...d.pages, ...m.marks.map((k) => k.page)])].sort((a, b) => a - b);
  }
}
