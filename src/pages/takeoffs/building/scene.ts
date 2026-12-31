// The Building view's model: every floor of the job, with each device, box and wire run standing where it sits in the
// building. Built either from the uploaded PDF (each plan sheet becomes a floor, at the sheet's scale) or from the
// sample plan when no drawing is attached. Units are feet: x east, y south, z height above that floor.
import type { BuildingData, Detection, DrawingSheet, ElectricalData, Measure, Takeoff } from '@/api/types';
import { kindOf, wallSegments, CEILING, KIND_LABEL, type Kind, type P3, type PlanModel } from '../plan/model';
import type { Drawing } from '../pdf/drawing';
import type { CircuitTag, PanelSpot } from '@/api/circuitTags';
import { connectRuns, spotId, type NetTag } from '@/api/electrical';
import { hasPlanTitle, layoutPlans, sheetPlans, spotOn, type Layout, type Line, type SheetPlan } from '@/api/sheetPlans';
import type { RoomLabel, SheetWord } from '@/api/rooms';
import { isReviewMeasure } from '@/api/reviewMarks';

export type Layer = 'existing' | 'signal' | 'devices' | 'boxes' | 'wires' | 'homeruns';
/** `approx`: the spot is known from the name printed there, but not the size. */
export interface BRoom { no: string; name: string; x: number; y: number; w: number; h: number; walkway?: boolean; approx?: boolean; label?: string }
export interface BWall { a: [number, number]; b: [number, number]; exterior?: boolean }
export interface BDoor { x: number; y: number; w: number; dir: 'h' | 'v'; exterior?: boolean }
export interface BFloor {
  lvl: number; name: string; elev: number; ceiling: number;
  /** The sheet drawn on this floor's slab, and every sheet whose items stand on it. */
  page: number | null; pages: number[];
  /** Size in feet, and the sheet's points per foot (guessed when no scale is set). */
  w: number; h: number; ppf: number; scaleGuess: boolean;
  rooms: BRoom[]; walls: BWall[]; doors: BDoor[];
  /** How far this floor slides so it stands over the ones below (the sheet may print it somewhere else), in feet. */
  dx?: number; dy?: number;
  /** The part of the sheet that is this floor's plan, when the sheet prints more than one. */
  clip?: { x0: number; y0: number; x1: number; y1: number };
  /** A stair from this floor up to the next one, rising along x. */
  stairs?: { x0: number; x1: number; y0: number; y1: number };
}
export interface BItem { id: string; detId: string | null; kind: Kind; layer: Layer; floor: number; x: number; y: number; z: number; page: number | null; room?: string; n: number; label?: string }
export interface BRun { id: string; detId: string | null; kind: Kind; layer: Layer; floor: number; pts: P3[]; length: number; page: number | null; label?: string }
export interface BScene { source: 'pdf' | 'sample'; floors: BFloor[]; items: BItem[]; runs: BRun[];
  /** Homerun tags printed on the sheets ("H1BA-13"), for the circuits. */
  tags?: NetTag[];
  /** Marks that aren't on any floor's plan (details, notes, legends), by line: shown as still to place, not in the air. */
  offPlan?: Record<string, { page: number; n: number }[]>;
  /** Wires and feeders drawn on such a plan. */
  offRuns?: { id: string; detId: string | null; page: number; length: number | null }[];
  /** Sheets taken apart by their plan titles, and sheets that couldn't be lined up with the others. */
  split?: Map<number, number[]>; loose?: number[] }

/** One color per kind of thing, kept far enough apart to tell at a glance. Families: boxes are oranges, grounding greens. */
export const TYPE_COLOR: Record<Kind, string> = {
  troffer: '#ffd166', receptacle: '#4cc9f0', gfci: '#b388ff', switch: '#ff8fab', exit: '#ff5d5d', panel: '#f4f7fb', breaker: '#dfe6ee',
  junction: '#ff7b29', pullbox: '#ffa94d', fitting: '#ffc078', splice: '#ff9a5c', groundrod: '#2ec4b6', lightningrod: '#c3c9ff',
  firealarm: '#ff5d5d', lowvolt: '#5eead4', existing: '#7d8da1', demo: '#6b5560',
  conduit: '#9fb3c8', wire: '#7ae582', mc: '#ff4fd8', groundring: '#20c997', groundwire: '#38d9a9', lump: '#94a3b8',
};
export const LAYER_LABEL: Record<Layer, string> = { existing: 'Existing and to be removed', signal: 'Fire alarm, data and low voltage', devices: 'Devices', boxes: 'Boxes & connectors', wires: 'Wire & conduit', homeruns: 'Homeruns & feeders' };

export function layerOf(kind: Kind, name = ''): Layer {
  if (kind === 'existing' || kind === 'demo') return 'existing';
  if (kind === 'firealarm' || kind === 'lowvolt') return 'signal';
  if (kind === 'mc' || /home ?run|feeder/i.test(name)) return 'homeruns';
  if (['conduit', 'wire', 'groundring', 'groundwire'].includes(kind)) return 'wires';
  if (['junction', 'pullbox', 'fitting', 'splice', 'groundrod'].includes(kind)) return 'boxes';
  return 'devices';
}
export const colorOf = (kind: Kind, layer: Layer) => (layer === 'homeruns' ? TYPE_COLOR.mc : TYPE_COLOR[kind]);
export const kindLabel = (k: Kind) => KIND_LABEL[k];

/** Standard mounting heights, with ceiling items following the floor's ceiling. */
export function mountZ(kind: Kind, ceiling: number): number {
  switch (kind) {
    case 'troffer': return ceiling;
    case 'receptacle': return 1.5;
    case 'gfci': return 3.5;
    case 'switch': return 4;
    case 'firealarm': return 6.7;
    case 'lowvolt': return 1.5;
    case 'existing': return ceiling;
    case 'demo': return 0.4;
    case 'exit': return Math.min(ceiling - 0.4, 8.5);
    case 'panel': case 'breaker': return 5;
    case 'junction': case 'splice': return ceiling + 0.6;
    case 'pullbox': case 'fitting': return ceiling + 0.8;
    case 'groundrod': return -1.5;
    case 'lightningrod': return ceiling + 4;
    default: return ceiling + 0.7;
  }
}
const runZ = (kind: Kind, ceiling: number) => (kind === 'groundring' || kind === 'groundwire' ? -1.5 : kind === 'conduit' ? ceiling + 0.8 : kind === 'mc' ? ceiling + 0.6 : ceiling + 0.7);

export const DEFAULT_CEILING = CEILING;
const PLENUM = 4; // floor-to-floor is the ceiling height plus the space above it

/** Elevation of each floor's slab, stacking each story's ceiling plus plenum. */
export function stackFloors(lvls: number[], ceilingOf: (lvl: number) => number) {
  const story = (l: number) => ceilingOf(l) + PLENUM;
  const elev = new Map<number, number>();
  for (const l of lvls) {
    let e = 0;
    if (l >= 1) for (let k = 1; k < l; k++) e += story(k);
    else for (let k = l; k <= 0; k++) e -= story(k);
    elev.set(l, e);
  }
  return elev;
}

export const floorName = (lvl: number) => (lvl <= 0 ? (lvl === 0 ? 'Basement' : `Basement ${1 - lvl}`) : `Level ${lvl}`);

const ORD: Record<string, number> = { ground: 1, first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };
/** Reads the floor from a sheet's title ("LEVEL 2 POWER PLAN", "SECOND FLOOR LIGHTING", "BASEMENT"). */
export function floorFromTitle(s?: DrawingSheet): number | null {
  const t = `${s?.title ?? ''} ${s?.sheetNumber ?? ''}`.toLowerCase();
  const m = t.match(/\b(?:level|floor|lvl|flr)\s*(\d{1,3})\b/) ?? t.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+floor\b/);
  if (m) return +m[1];
  const o = t.match(/\b(ground|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+(?:floor|level)\b/);
  if (o) return ORD[o[1]];
  if (/\bbasement|cellar|lower level\b/.test(t)) return 0;
  if (/\broof\b/.test(t)) return null;
  return null;
}

const pathLen = (p: [number, number][]) => p.slice(1).reduce((a, q, i) => a + Math.hypot(q[0] - p[i][0], q[1] - p[i][1]), 0);
const len3 = (pts: P3[]) => pts.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1], p[2] - pts[i][2]), 0);

/** Points per foot on a page: the scale set by hand, else read off the AI's measured runs, else 1/8" = 1'-0". */
export function pageScale(page: number, t: Takeoff, d: Pick<Drawing, 'runs'>): { ppf: number; guess: boolean } {
  const s = t.scales?.[page];
  if (s && s > 0) return { ppf: s, guess: false };
  let pts = 0, ft = 0;
  for (const r of d.runs) if (r.page === page && r.lengthFt && r.lengthFt > 1) { pts += pathLen(r.path); ft += r.lengthFt; }
  if (ft > 5 && pts > 0) return { ppf: pts / ft, guess: false };
  return { ppf: 9, guess: true };
}

export interface PageInfo { w: number; h: number; pt: (x: number, y: number) => [number, number];
  /** Read off the sheet's own text: its scale (points per foot), homerun tags and where panels stand (in points). */
  scale?: number | null; tags?: CircuitTag[]; panels?: PanelSpot[]; plans?: SheetPlan[]; titled?: boolean }
/** The plans a sheet prints, for lining the sheets up. */
export const plansOn = (words: SheetWord[], size: { w: number; h: number }) => ({ plans: sheetPlans(words, size), titled: hasPlanTitle(words) });
/** A page's scale: set by hand, else the one printed on the sheet, else measured from the runs, else a guess. */
const scaleOf = (page: number, t: Takeoff, d: Pick<Drawing, 'runs'>, pages?: Map<number, PageInfo>) => {
  const s = pageScale(page, t, d);
  const printed = pages?.get(page)?.scale;
  return printed && !((t.scales?.[page] ?? 0) > 0) ? { ppf: printed, guess: false } : s;
};

/** Marks a sheet as "not a floor plan" in BuildingData.floors. */
export const NOT_A_FLOOR = -99;

/** The sheets that hold plan work: anything with marks, anything placed on a floor by hand, minus sheets set aside.
 * With no marks at all (hand measuring only), the electrical plans count when the sheets say which they are (so a cover
 * sheet is never shown as a floor), else every sheet counts until it's set aside. */
export function planPages(d: Pick<Drawing, 'marks' | 'runs' | 'pages'> & Partial<Pick<Drawing, 'sheets'>>, b?: BuildingData): number[] {
  const set = new Set<number>();
  for (const m of d.marks) if (!m.excluded) set.add(m.page);
  for (const r of d.runs) set.add(r.page);
  if (!set.size) {
    // E101 and up: E0xx and E5xx-E9xx are legends, schedules and details.
    for (const s of d.sheets?.values() ?? []) if (/^E[A-Z]?-?[1-4]\d/i.test(s.sheetNumber ?? '')) set.add(s.page);
    if (!set.size) for (let p = 1; p <= d.pages; p++) set.add(p);
  }
  for (const [k, v] of Object.entries(b?.floors ?? {})) { if (v === NOT_A_FLOOR) set.delete(+k); else set.add(+k); }
  return [...set].filter((p) => p >= 1 && p <= d.pages).sort((a, c) => a - c);
}

const isRoof = (s?: DrawingSheet) => /\broof\b/.test(`${s?.title ?? ''}`.toLowerCase());
/**
 * The floor a sheet is on: set by hand, else read from its title. A roof plan sits one above the highest floor any
 * other sheet names (equipment there is not on Level 1). A title that names no floor is taken as Level 1; the
 * Floors panel moves it.
 */
export const pageFloor = (page: number, d: Drawing, b?: BuildingData) => {
  const hand = b?.floors?.[page];
  if (hand !== undefined) return hand;
  const s = d.sheets.get(page);
  const own = floorFromTitle(s);
  if (own !== null) return own;
  if (isRoof(s)) {
    let top = 1;
    for (const [p, o] of d.sheets) if (p !== page && !isRoof(o)) top = Math.max(top, b?.floors?.[p] ?? floorFromTitle(o) ?? 1);
    return top + 1;
  }
  return 1;
};

/** The 3D measures' own marks, so they aren't drawn twice (useDrawing also lays them on the sheets). */
function measureIds(measures?: Measure[]) {
  const ids = new Set<string>();
  const names = new Map<string, Measure>();
  for (const m of measures ?? []) for (const k of m.marks) {
    if (m.space === '3d') { ids.add(k.id); k.points.forEach((_, i) => ids.add(`${k.id}-${i}`)); }
    names.set(k.id, m);
    k.points.forEach((_, i) => names.set(`${k.id}-${i}`, m));
  }
  return { ids, names };
}

/** Devices counted by hand in the Building view stand in the model like any other device, so they get circuits and runs. */
export function countedItems(measures: Measure[] | undefined, floors: Pick<BFloor, 'lvl' | 'ppf' | 'ceiling'>[]): BItem[] {
  const out: BItem[] = [];
  for (const m of measures ?? []) {
    if (m.space !== '3d' || m.kind !== 'count') continue;
    const kind = kindOf({ name: m.name, category: 'Other', unit: 'EA' });
    if (kind === 'lump') continue;
    for (const k of m.marks) {
      const f = floors.find((x) => x.lvl === (k.floor ?? 1)) ?? floors[0];
      const pt = k.points[0];
      if (!f || !pt) continue;
      const ppf = f.ppf || 1;
      out.push({ id: k.id, detId: m.detectionId ?? null, kind, layer: layerOf(kind, m.name), floor: f.lvl, x: pt[0] / ppf, y: pt[1] / ppf, z: k.z?.[0] ?? mountZ(kind, f.ceiling), page: k.page ?? null, n: 1, label: 'Counted by hand' });
    }
  }
  return out;
}

/** The scene the circuit chain works on: the drawn model plus the devices counted by hand in the Building view. Those are
 * drawn as count dots, so they are added here, for the circuits, rather than to the scene that is drawn. */
export function withCounted(scene: BScene, measures: Measure[] | undefined): BScene {
  const extra = countedItems(measures, scene.floors);
  return extra.length ? { ...scene, items: [...scene.items, ...extra] } : scene;
}

/** Adds the panels the estimator put in place by hand, so wires have somewhere to go. */
export function withPanels(scene: BScene, data: Pick<ElectricalData, 'nodes'> | null | undefined): BScene {
  const add: BItem[] = [];
  for (const n of data?.nodes ?? []) {
    const f = n.spot && scene.floors.find((x) => x.lvl === n.spot!.floor);
    if (!f || !n.spot) continue;
    const room = roomAt(f, n.spot.x, n.spot.y);
    add.push({ id: spotId(n.id), detId: null, kind: 'panel', layer: 'devices', floor: f.lvl, x: n.spot.x, y: n.spot.y, z: mountZ('panel', f.ceiling), page: null, n: 1, label: `Panel ${n.name}`, ...(room ? { room: roomLabel(room) } : {}) });
  }
  return add.length ? { ...scene, items: [...scene.items, ...add] } : scene;
}

/** Lines the plan sheets up with each other: which plan is which floor, and where each one lies. */
export function layoutOf(plan: number[], t: Takeoff, d: Drawing, pages: Map<number, PageInfo>, rooms: Map<number, RoomLabel[]>, lines: Map<number, { lines: Line[]; fills: Line[] }>, b?: BuildingData): Layout {
  return layoutPlans(plan.map((page) => {
    const info = pages.get(page), ls = lines.get(page);
    return {
      page, lvl: pageFloor(page, d, b), byHand: b?.floors?.[page] !== undefined, titled: !info || !!info.titled || floorFromTitle(d.sheets.get(page)) !== null, ppf: scaleOf(page, t, d, pages).ppf, w: info?.w ?? 0, h: info?.h ?? 0,
      plans: info?.plans ?? [], rooms: rooms.get(page) ?? [], lines: ls ? [...ls.lines, ...ls.fills] : [],
      marks: d.marks.filter((m) => m.page === page && !m.excluded).map((m) => { const p: [number, number] = [(m.box[0] + m.box[2]) / 2, (m.box[1] + m.box[3]) / 2]; return m.method === 'manual' || !info ? p : info.pt(p[0], p[1]); }),
    };
  }));
}

/** Floors from the PDF: each plan sheet stands on its floor at its own scale, and the busiest sheet is drawn on the slab. */
export function fromDrawing(t: Takeoff, d: Drawing, pages: Map<number, PageInfo>, dets: Record<string, Detection>, b?: BuildingData, layout?: Layout | null): BScene {
  const plan = planPages(d, b);
  const byFloor = new Map<number, number[]>();
  if (layout) for (const q of layout.parts) byFloor.set(q.lvl, [...new Set([...(byFloor.get(q.lvl) ?? []), q.page])]);
  else for (const p of plan) { const f = pageFloor(p, d, b); byFloor.set(f, [...(byFloor.get(f) ?? []), p]); }
  if (!byFloor.size) byFloor.set(1, [1]);
  const lvls = [...byFloor.keys()].sort((a, c) => a - c);
  const ceil = (l: number) => b?.ceilings?.[l] ?? DEFAULT_CEILING;
  const elev = stackFloors(lvls, ceil);
  const busy = (p: number) => d.marks.filter((m) => m.page === p).length + d.runs.filter((r) => r.page === p).length * 3;

  const floors: BFloor[] = lvls.map((lvl) => {
    const ps = byFloor.get(lvl)!;
    const base = layout?.floors.get(lvl);
    const page = base?.page ?? [...ps].sort((a, c) => busy(c) - busy(a))[0] ?? null;
    const sc = page ? scaleOf(page, t, d, pages) : { ppf: 9, guess: true };
    const info = page ? pages.get(page) : undefined;
    const sz = info ?? { w: d.sheets.get(page ?? 0)?.sizePt?.[0] ?? 1224, h: d.sheets.get(page ?? 0)?.sizePt?.[1] ?? 792 };
    return { lvl, name: floorName(lvl), elev: elev.get(lvl)!, ceiling: ceil(lvl), page, pages: ps, w: sz.w / sc.ppf, h: sz.h / sc.ppf, ppf: sc.ppf, scaleGuess: sc.guess, rooms: [], walls: [], doors: [],
      ...(base && (base.dx || base.dy) ? { dx: base.dx, dy: base.dy } : {}), ...(base?.rect ? { clip: base.rect } : {}) };
  });
  const floorOfPage = new Map<number, BFloor>();
  floors.forEach((f) => f.pages.forEach((p) => floorOfPage.set(p, f)));
  /** Feet on a sheet to its floor and the place there. Null when it isn't on any floor's plan. */
  const stand = (page: number, x: number, y: number): { f: BFloor; x: number; y: number } | null => {
    if (layout) { const s = spotOn(layout, page, x, y); const f = s && floors.find((g) => g.lvl === s.lvl); return f ? { f, x: s.x, y: s.y } : null; }
    const f = floorOfPage.get(page);
    return f ? { f, x, y } : null;
  };
  const offPlan: NonNullable<BScene['offPlan']> = {}, offRuns: NonNullable<BScene['offRuns']> = [];
  const { ids: skip, names } = measureIds(t.measures);
  const items: BItem[] = [];
  const runs: BRun[] = [];
  const out = new Set(b?.takenOut ?? []);
  const kinds = new Map<string, Kind>();
  const kindFor = (detId: string | null, markId: string): { kind: Kind; name: string } => {
    const det = detId ? dets[detId] : undefined;
    if (det) { if (!kinds.has(det.id)) kinds.set(det.id, kindOf(det)); return { kind: kinds.get(det.id)!, name: det.name }; }
    const m = names.get(markId);
    return m ? { kind: kindOf({ name: m.name, category: 'Other', unit: m.kind === 'count' ? 'EA' : 'FT' }), name: m.name } : { kind: 'splice', name: 'Hand mark' };
  };
  for (const m of d.marks) {
    if (m.excluded || skip.has(m.id) || out.has(m.id)) continue;
    const { ppf } = scaleOf(m.page, t, d, pages);
    const info = pages.get(m.page);
    const map = m.method === 'manual' || !info ? (x: number, y: number): [number, number] => [x, y] : info.pt;
    const a = map(m.box[0], m.box[1]), c = map(m.box[2], m.box[3]);
    const { kind, name } = kindFor(m.detId, m.id);
    if (kind === 'lump') continue;
    const at = stand(m.page, (a[0] + c[0]) / 2 / ppf, (a[1] + c[1]) / 2 / ppf);
    if (!at) {
      if (m.detId && plan.includes(m.page)) { const l = (offPlan[m.detId] ??= []); const e = l.find((x) => x.page === m.page); if (e) e.n++; else l.push({ page: m.page, n: 1 }); }
      continue;
    }
    const f = at.f;
    items.push({ id: m.id, detId: m.detId, kind, layer: layerOf(kind, name), floor: f.lvl, x: at.x, y: at.y, z: mountZ(kind, f.ceiling), page: m.page, n: 1, ...(m.method === 'manual' ? { label: name } : {}) });
  }
  for (const r of d.runs) {
    if (skip.has(r.id) || r.path.length < 2) continue;
    const { ppf } = scaleOf(r.page, t, d, pages);
    const info = pages.get(r.page);
    const manual = names.has(r.id);
    const map = manual || !info ? (x: number, y: number): [number, number] => [x, y] : info.pt;
    const { kind: k0, name } = kindFor(r.detId, r.id);
    const kind: Kind = ['conduit', 'wire', 'mc', 'groundring', 'groundwire'].includes(k0) ? k0 : 'wire';
    const path = r.path.map(([x, y]) => { const p = map(x, y); return [p[0] / ppf, p[1] / ppf] as [number, number]; });
    const at = stand(r.page, ...path[Math.floor(path.length / 2)]);
    if (!at) { if (plan.includes(r.page)) offRuns.push({ id: r.id, detId: r.detId, page: r.page, length: r.lengthFt ?? null }); continue; }
    const f = at.f, [ox, oy] = [at.x - path[Math.floor(path.length / 2)][0], at.y - path[Math.floor(path.length / 2)][1]];
    const z = runZ(kind, f.ceiling);
    const pts = path.map(([x, y]) => [x + ox, y + oy, z] as P3);
    runs.push({ id: r.id, detId: r.detId, kind, layer: layerOf(kind, name), floor: f.lvl, pts, length: r.lengthFt ?? len3(pts), page: r.page });
  }
  // Panels named on the plan ("L1BA3" on its own) stand where their name is, unless one was marked or placed there already.
  const tags: NetTag[] = [];
  const sameName = (a: string, b: string) => a.replace(/[^A-Z0-9]/g, '') === b.replace(/[^A-Z0-9]/g, '');
  for (const p of new Set(floors.flatMap((f) => f.pages))) {
    const info = pages.get(p);
    if (!info) continue;
    const { ppf } = scaleOf(p, t, d, pages);
    for (const x of info.tags ?? []) { const s = stand(p, x.x / ppf, x.y / ppf); if (s) tags.push({ panel: x.panel, ckts: x.ckts, floor: s.f.lvl, x: s.x, y: s.y, page: p }); }
    for (const x of info.panels ?? []) {
      if (items.some((i) => i.kind === 'panel' && i.label && sameName(i.label.toUpperCase().replace(/^PANEL\s+/, ''), x.panel))) continue;
      const s = stand(p, x.x / ppf, x.y / ppf);
      if (!s) continue;
      items.push({ id: `pt-${x.panel}`, detId: null, kind: 'panel', layer: 'devices', floor: s.f.lvl, x: s.x, y: s.y, z: mountZ('panel', s.f.ceiling), page: p, n: 1, label: `Panel ${x.panel}` });
    }
  }
  // AI runs are traced at ceiling height, but devices sit at their mounting heights. Drop each run end that lands on a
  // device down (or up) to that device's box, so wires meet what they feed and the length counts the drop.
  const wired = runs.filter((r) => r.kind === 'conduit' || r.kind === 'wire' || r.kind === 'mc');
  const joined = new Map(connectRuns(wired, items).map((r) => [r.id, r]));
  return { source: 'pdf', floors, items, runs: runs.map((r) => joined.get(r.id) ?? r), tags, offPlan, offRuns, ...(layout ? { split: layout.split, loose: layout.loose } : {}) };
}

/** Spots placed or taken out by hand on a building with no drawing (the demo and the sample plan), where a "page" is the floor. */
export function withHandSpots(scene: BScene, t: Pick<Takeoff, 'measures' | 'detections'>, b?: BuildingData): BScene {
  const gone = new Set(b?.takenOut ?? []);
  const add: BItem[] = [];
  for (const m of t.measures ?? []) {
    if (!isReviewMeasure(m)) continue;
    const det = t.detections.find((d) => d.id === m.detectionId);
    const kind = det ? kindOf(det) : 'splice';
    for (const k of m.marks) {
      const f = scene.floors.find((x) => x.lvl === k.page) ?? scene.floors[0];
      if (!f || kind === 'lump') continue;
      k.points.forEach(([x, y], i) => add.push({ id: `${k.id}-${i}`, detId: m.detectionId ?? null, kind, layer: layerOf(kind, m.name), floor: f.lvl, x, y, z: mountZ(kind, f.ceiling), page: null, n: 1, label: m.name, ...(roomAt(f, x, y) ? { room: roomLabel(roomAt(f, x, y)!) } : {}) }));
    }
  }
  return add.length || gone.size ? { ...scene, items: [...scene.items.filter((i) => !gone.has(i.id)), ...add] } : scene;
}

/** The sample plan (no drawing attached): one floor with its rooms, walls, doors and walkways. */
export function fromPlan(model: PlanModel, b?: BuildingData): BScene {
  const ceiling = b?.ceilings?.[1] ?? DEFAULT_CEILING;
  const dz = ceiling - CEILING;
  const lift = (z: number) => (z >= CEILING - 0.6 ? z + dz : z);
  const floor: BFloor = {
    lvl: 1, name: 'Level 1', elev: 0, ceiling, page: null, pages: [], w: model.W, h: model.H, ppf: 1, scaleGuess: false,
    rooms: model.rooms.map((r) => ({ no: r.no, name: r.name, x: r.x, y: r.y, w: r.w, h: r.h, walkway: r.type === 'corridor' || r.type === 'lobby' })),
    walls: wallSegments(), doors: model.doors.map((d) => ({ x: d.x, y: d.y, w: d.w, dir: d.dir, exterior: d.exterior })),
  };
  const items: BItem[] = [];
  const runs: BRun[] = [];
  for (const p of model.items) {
    if (p.kind === 'lump' || p.kind === 'breaker') continue;
    const layer = layerOf(p.kind, p.det.name);
    for (const i of p.insts) items.push({ id: i.id, detId: p.det.id, kind: p.kind, layer, floor: 1, x: i.x, y: i.y, z: lift(i.z), page: null, room: i.room, n: i.n });
    for (const r of p.runs) runs.push({ id: r.id, detId: p.det.id, kind: p.kind, layer, floor: 1, pts: r.pts.map(([x, y, z]) => [x, y, lift(z)] as P3), length: r.length, page: null });
  }
  return { source: 'sample', floors: [floor], items, runs };
}

/** A room's full name, the way devices carry it ("Classroom 174"). */
export const roomLabel = (r: Pick<BRoom, 'name' | 'no' | 'label'>) => r.label ?? [r.name, r.no].filter(Boolean).join(' ');
export const roomAt = (f: BFloor, x: number, y: number) => f.rooms.find((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);

export const ftIn = (ft: number) => {
  const neg = ft < 0; ft = Math.abs(ft);
  let f = Math.floor(ft), i = Math.round((ft - f) * 12);
  if (i === 12) { f++; i = 0; }
  return `${neg ? '−' : ''}${f}′ ${i}″`;
};
