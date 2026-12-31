import type { Detection, Takeoff } from '@/api/types';

/**
 * Builds a reviewable plan model from a takeoff: the floor plate, and every detected
 * item placed where it sits on the drawings. Units are feet; x runs east, y runs south,
 * z is height above finished floor. The simulated AI returns counts only, so placement
 * follows standard layout rules; a real takeoff engine would return these coordinates.
 */

export type Kind =
  | 'troffer' | 'receptacle' | 'gfci' | 'switch' | 'exit' | 'panel' | 'breaker' | 'junction'
  | 'pullbox' | 'fitting' | 'splice' | 'groundrod' | 'lightningrod'
  | 'firealarm' | 'lowvolt' | 'existing' | 'demo'
  | 'conduit' | 'wire' | 'mc' | 'groundring' | 'groundwire' | 'lump';

export type SheetKey = 'all' | 'E-101' | 'E-201' | 'E-301' | 'E-401' | 'E-501';
export const SHEETS: { key: SheetKey; title: string }[] = [
  { key: 'all', title: 'All systems' },
  { key: 'E-101', title: 'Lighting plan' },
  { key: 'E-201', title: 'Power plan' },
  { key: 'E-301', title: 'Raceway & feeders' },
  { key: 'E-401', title: 'Grounding & lightning protection' },
  { key: 'E-501', title: 'Panel schedule' },
];

export type P3 = [number, number, number];
export interface Room { no: string; name: string; x: number; y: number; w: number; h: number; type: 'class' | 'corridor' | 'restroom' | 'elec' | 'office' | 'mp' | 'lobby' }
export interface Door { x: number; y: number; w: number; dir: 'h' | 'v'; room: string; exterior?: boolean }
export interface Wall { a: [number, number]; b: [number, number]; exterior?: boolean }
export interface Inst { id: string; detId: string; kind: Kind; x: number; y: number; z: number; room: string; grid: string; n: number }
export interface Run { id: string; detId: string; kind: Kind; pts: P3[]; length: number }
export interface DetPlan { det: Detection; kind: Kind; sheet: SheetKey; insts: Inst[]; runs: Run[]; drawn: number; note?: string }
export interface Circuit { ckt: number; slots: number; desc: string; amps: number; poles: number; gfci: boolean; va: number; detId: string | null; phase: string }
export interface PlanModel { W: number; H: number; rooms: Room[]; walls: Wall[]; doors: Door[]; panel: P3; items: DetPlan[]; byId: Record<string, DetPlan>; circuits: Circuit[]; gridX: number[]; gridY: number[] }

export const W = 120;
export const H = 72;
export const CEILING = 9;
export const WALL_H = 10;
export const ROOF = 12;

const ROOMS: Room[] = [
  { no: '101', name: 'Classroom', x: 0, y: 0, w: 40, h: 30, type: 'class' },
  { no: '102', name: 'Classroom', x: 40, y: 0, w: 40, h: 30, type: 'class' },
  { no: '100', name: 'Corridor', x: 0, y: 30, w: 80, h: 10, type: 'corridor' },
  { no: '104', name: 'Office', x: 0, y: 40, w: 20, h: 32, type: 'office' },
  { no: '105', name: 'Restroom', x: 20, y: 40, w: 12, h: 32, type: 'restroom' },
  { no: '106', name: 'Restroom', x: 32, y: 40, w: 12, h: 32, type: 'restroom' },
  { no: '107', name: 'Electrical', x: 44, y: 40, w: 10, h: 32, type: 'elec' },
  { no: '108', name: 'Classroom', x: 54, y: 40, w: 26, h: 32, type: 'class' },
  { no: '109', name: 'Multipurpose', x: 80, y: 0, w: 40, h: 44, type: 'mp' },
  { no: '110', name: 'Lobby', x: 80, y: 44, w: 40, h: 28, type: 'lobby' },
];

const WALLS: Wall[] = [
  { a: [0, 0], b: [120, 0], exterior: true }, { a: [120, 0], b: [120, 72], exterior: true },
  { a: [120, 72], b: [0, 72], exterior: true }, { a: [0, 72], b: [0, 0], exterior: true },
  { a: [0, 30], b: [80, 30] }, { a: [0, 40], b: [80, 40] }, { a: [40, 0], b: [40, 30] },
  { a: [20, 40], b: [20, 72] }, { a: [32, 40], b: [32, 72] }, { a: [44, 40], b: [44, 72] }, { a: [54, 40], b: [54, 72] },
  { a: [80, 0], b: [80, 72] }, { a: [80, 44], b: [120, 44] },
];

const DOORS: Door[] = [
  { x: 20, y: 30, w: 3, dir: 'h', room: '101' }, { x: 60, y: 30, w: 3, dir: 'h', room: '102' },
  { x: 10, y: 40, w: 3, dir: 'h', room: '104' }, { x: 26, y: 40, w: 3, dir: 'h', room: '105' },
  { x: 38, y: 40, w: 3, dir: 'h', room: '106' }, { x: 49, y: 40, w: 3, dir: 'h', room: '107' },
  { x: 67, y: 40, w: 3, dir: 'h', room: '108' }, { x: 80, y: 35, w: 6, dir: 'v', room: '109' },
  { x: 100, y: 44, w: 6, dir: 'h', room: '110' }, { x: 100, y: 72, w: 6, dir: 'h', room: '110', exterior: true },
  { x: 0, y: 35, w: 4, dir: 'v', room: '100', exterior: true },
];

const PANEL: P3 = [49, 71.2, 5];
const CONDUIT_Z = 9.5;
const TRUNKS: P3[][] = [
  [[49, 71.2, CONDUIT_Z], [49, 35, CONDUIT_Z], [4, 35, CONDUIT_Z]],
  [[49, 35, CONDUIT_Z], [100, 35, CONDUIT_Z], [100, 62, CONDUIT_Z]],
];
const RING: P3[] = [[-3, -3, -1.5], [123, -3, -1.5], [123, 75, -1.5], [-3, 75, -1.5], [-3, -3, -1.5]];
const ROD_SPOTS: [number, number][] = [[-3, -3], [123, -3], [123, 75], [-3, 75], [60, 75], [60, -3], [-3, 36], [123, 36]];

export const GRID_X = [0, 24, 48, 72, 96, 120];
export const GRID_Y = [0, 24, 48, 72];

export function roomAt(x: number, y: number): Room | undefined {
  return ROOMS.find((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
}
export function roomLabel(x: number, y: number) {
  const r = roomAt(x, y);
  return r ? `${r.name} ${r.no}` : 'Exterior';
}
export function gridRef(x: number, y: number) {
  const col = Math.min(GRID_X.length - 1, Math.max(1, Math.round(x / 24) + 1));
  const row = String.fromCharCode(65 + Math.min(GRID_Y.length - 1, Math.max(0, Math.round(y / 24))));
  return `${row}-${col}`;
}

export function kindOf(d: Pick<Detection, 'name' | 'category' | 'unit'>): Kind {
  const n = d.name.toLowerCase();
  if (d.unit === 'LS') return 'lump';
  if (d.unit === 'EA') {
    // What is coming out or staying as it is needs no new wire, and fire alarm and data devices are not on a power panel.
    if (/\b(to be|being) (removed|demolished|relocated|disconnected)\b|\bdemolish|\bdemolition\b/.test(n)) return 'demo';
    if (/\bexisting\b/.test(n) && /\b(remain|maintained?)\b/.test(n)) return 'existing';
    if (/fire alarm|smoke (detector|damper)|heat detector|duct detector|strobe|horn\b|pull station|annunciator|\bfac[pu]\b|magnetic door hold/.test(n)) return 'firealarm';
    if (!/power|receptacle|connection for/.test(n) && /\bdata\b|telephone|technology|wireless access|access point|card reader|door position|electronic latch|door release|television|\btv\b|\bspeaker|intercom|\bclock\b|camera|cctv|amplifier|actuator|\bcat ?[56]/.test(n)) return 'lowvolt';
    if (/ground.?fault/.test(n)) return 'gfci';
    if (/power/.test(n) && /outlet/.test(n)) return 'receptacle';
    if (/lighting control|occupancy|vacancy|dimmer|photocell/.test(n)) return 'switch';
    if (/\b(fan|rooftop unit|rtu|unit heater|water cooler|water heater|pump|motor|compressor|hand dryer|air handler|condensing unit)\b/.test(n) && !/switch/.test(n)) return 'junction';
    if (/\bjunction box\b/.test(n)) return 'junction';
  }
  if (/troffer|fixture|downlight|high-bay|luminaire/.test(n)) return 'troffer';
  if (n.includes('gfci receptacle')) return 'gfci';
  if (n.includes('receptacle')) return 'receptacle';
  if (n.includes('switch')) return 'switch';
  if (n.includes('exit')) return 'exit';
  if (n.includes('breaker')) return 'breaker';
  if (/^panel|\bpanel\b/.test(n)) return 'panel';
  if (n.includes('connection for')) return 'junction';
  if (n.includes('pull box')) return 'pullbox';
  if (n.includes('ground rod')) return 'groundrod';
  if (n.includes('lightning rod')) return 'lightningrod';
  if (n.includes('ground ring')) return 'groundring';
  if (d.category === 'Grounding') return d.unit === 'FT' ? 'groundwire' : 'groundrod';
  if (/\bmc\b/.test(n)) return 'mc';
  if (d.category === 'Wire') return 'wire';
  if (d.category === 'Conduit & Fittings') return d.unit === 'FT' ? 'conduit' : 'fitting';
  if (d.category === 'Devices') return 'receptacle';
  if (d.category === 'Equipment') return 'junction';
  return 'splice';
}

export const KIND_LABEL: Record<Kind, string> = {
  troffer: 'Light fixture', receptacle: 'Receptacle', gfci: 'GFCI receptacle', switch: 'Switch', exit: 'Exit sign', panel: 'Panelboard',
  breaker: 'Breaker (in panel)', junction: 'Equipment connection', pullbox: 'Pull box', fitting: 'Conduit fitting', splice: 'Splice / connector',
  groundrod: 'Ground rod', lightningrod: 'Air terminal', conduit: 'Conduit run', wire: 'Conductors in conduit', mc: 'MC cable branch',
  firealarm: 'Fire alarm device', lowvolt: 'Data or low-voltage device', existing: 'Existing, stays as it is', demo: 'To be removed',
  groundring: 'Ground ring', groundwire: 'Grounding conductor', lump: 'Lump sum (not on plan)',
};

/** Mounting height notes shown to reviewers, in the way they'd appear on a drawing. */
export function mountNote(i: Pick<Inst, 'kind' | 'z'>) {
  if (i.z < 0) return `${Math.abs(i.z)}′ below grade`;
  if (i.kind === 'troffer') return 'Lay-in ceiling, 9′-0″';
  if (i.kind === 'lightningrod') return 'Roof';
  const ft = Math.floor(i.z);
  const inch = Math.round((i.z - ft) * 12);
  return `${ft}′-${inch}″ AFF`;
}

function sheetOf(kind: Kind, d: Detection): SheetKey {
  switch (kind) {
    case 'troffer': case 'switch': case 'exit': return 'E-101';
    case 'mc': return d.name.includes('#14') ? 'E-101' : 'E-201';
    case 'receptacle': case 'gfci': case 'junction': case 'splice': case 'firealarm': case 'lowvolt': case 'existing': case 'demo': return 'E-201';
    case 'conduit': case 'fitting': case 'pullbox': case 'wire': case 'panel': return 'E-301';
    case 'groundrod': case 'lightningrod': case 'groundring': case 'groundwire': return 'E-401';
    case 'breaker': return 'E-501';
    default: return 'all';
  }
}

const CAP: Partial<Record<Kind, number>> = { troffer: 80, receptacle: 60, splice: 36, fitting: 30, gfci: 24, switch: 30 };

const len = (pts: P3[]) => pts.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1], p[2] - pts[i][2]), 0);

/** Point at distance s along a polyline. */
function along(pts: P3[], s: number): P3 {
  let left = s;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (left <= l || i === pts.length - 1) {
      const t = l ? Math.min(1, left / l) : 0;
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
    }
    left -= l;
  }
  return pts[pts.length - 1];
}

/** Cuts a polyline down to a length, so a short run isn't drawn longer than what was counted. */
function truncate(pts: P3[], max: number): P3[] {
  const out: P3[] = [pts[0]];
  let left = max;
  for (let i = 1; i < pts.length && left > 0; i++) {
    const a = pts[i - 1], b = pts[i];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (l <= left) { out.push(b); left -= l; } else { const t = left / l; out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]); left = 0; }
  }
  return out;
}

/** Shifts a plan polyline sideways so parallel conductors don't sit on top of each other. */
function offset(pts: P3[], d: number): P3[] {
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    return [p[0] - (dy / l) * d, p[1] + (dx / l) * d, p[2]];
  });
}

/** Splits n across weights using largest remainders, so the parts always add up to n. */
function split(n: number, weights: number[]) {
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const raw = weights.map((w) => (n * w) / total);
  const out = raw.map(Math.floor);
  let left = n - out.reduce((a, b) => a + b, 0);
  raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { out[i]++; left--; } });
  return out;
}

function perimeter(r: Room, c: number, inset = 0.7): [number, number][] {
  const w = r.w - inset * 2, h = r.h - inset * 2;
  const P = 2 * (w + h);
  return Array.from({ length: c }, (_, i) => {
    let s = ((i + 0.5) * P) / c;
    if (s < w) return [r.x + inset + s, r.y + inset];
    s -= w; if (s < h) return [r.x + inset + w, r.y + inset + s];
    s -= h; if (s < w) return [r.x + inset + w - s, r.y + inset + h];
    s -= w; return [r.x + inset, r.y + inset + h - s];
  });
}

function gridIn(r: Room, c: number, margin = 3): [number, number][] {
  if (!c) return [];
  const w = r.w - margin * 2, h = r.h - margin * 2;
  const cols = Math.max(1, Math.round(Math.sqrt((c * w) / Math.max(1, h))));
  const rows = Math.ceil(c / cols);
  return Array.from({ length: c }, (_, i) => [r.x + margin + ((i % cols) + 0.5) * (w / cols), r.y + margin + (Math.floor(i / cols) + 0.5) * (h / rows)]);
}

const center = (r: Room): [number, number] => [r.x + r.w / 2, r.y + r.h / 2];

/** Where a branch circuit leaves the corridor trunk for a room. */
function branchFrom(r: Room): P3[] {
  const door = DOORS.find((d) => d.room === r.no && !d.exterior);
  const [cx, cy] = center(r);
  if (!door) return [[49, 35, CEILING], [cx, cy, CEILING]];
  if (r.type === 'mp') return [[78, 35, CEILING], [82, 35, CEILING], [cx, cy, CEILING]];
  if (r.type === 'lobby') return [[100, 40, CEILING], [100, 46, CEILING], [cx, cy, CEILING]];
  return [[door.x, 35, CEILING], [door.x, door.y, CEILING], [door.x, cy, CEILING], [cx, cy, CEILING]];
}

export function buildModel(t: Takeoff): PlanModel {
  const items: DetPlan[] = [];
  const kinds = t.detections.map((d) => kindOf(d));
  const sameKind = (k: Kind) => t.detections.filter((_, i) => kinds[i] === k);
  const lightRooms = ROOMS.filter((r) => r.type !== 'elec');
  const recepRooms = ROOMS.filter((r) => !['restroom', 'corridor'].includes(r.type));
  const branchRooms = ROOMS.filter((r) => !['corridor', 'elec'].includes(r.type));

  t.detections.forEach((d, di) => {
    const kind = kinds[di];
    const shown = Math.min(d.qty, CAP[kind] ?? 30);
    const insts: Inst[] = [];
    const runs: Run[] = [];
    let note: string | undefined;
    const add = (x: number, y: number, z: number, n = 1) => insts.push({ id: `${d.id}-${insts.length}`, detId: d.id, kind, x, y, z, room: roomLabel(x, y), grid: gridRef(x, y), n });
    const addRun = (pts: P3[]) => runs.push({ id: `${d.id}-r${runs.length}`, detId: d.id, kind, pts, length: len(pts) });
    const trunk = TRUNKS.flat();
    const trunkLen = TRUNKS.reduce((a, p) => a + len(p), 0);
    const onTrunk = (c: number, z = CONDUIT_Z) => Array.from({ length: c }, (_, i) => {
      let s = ((i + 0.5) / c) * trunkLen;
      for (const p of TRUNKS) { const l = len(p); if (s <= l) { const q = along(p, s); return [q[0], q[1], z] as P3; } s -= l; }
      return trunk[0];
    });

    switch (kind) {
      case 'troffer': {
        const per = split(shown, lightRooms.map((r) => r.w * r.h));
        lightRooms.forEach((r, i) => gridIn(r, per[i], r.type === 'corridor' ? 1.5 : 3).forEach(([x, y]) => add(x, y, CEILING)));
        break;
      }
      case 'receptacle': {
        const per = split(shown, recepRooms.map((r) => r.w + r.h));
        recepRooms.forEach((r, i) => perimeter(r, per[i]).forEach(([x, y]) => add(x, y, 1.5)));
        break;
      }
      case 'gfci': {
        const rooms = ROOMS.filter((r) => ['restroom', 'elec', 'lobby'].includes(r.type));
        const per = split(shown, rooms.map((r) => (r.type === 'restroom' ? 2 : 1)));
        rooms.forEach((r, i) => perimeter(r, per[i]).forEach(([x, y]) => add(x, y, r.type === 'restroom' ? 3.5 : 1.5)));
        break;
      }
      case 'switch': {
        const doors = DOORS.filter((x) => !x.exterior && x.room !== '100');
        for (let i = 0; i < shown; i++) {
          const dr = doors[i % doors.length];
          const r = ROOMS.find((x) => x.no === dr.room)!;
          const gang = Math.floor(i / doors.length) * 0.6;
          if (dr.dir === 'h') add(dr.x + dr.w / 2 + 1 + gang, dr.y + (r.y >= dr.y ? 0.6 : -0.6), 4);
          else add(dr.x + (r.x >= dr.x ? 0.6 : -0.6), dr.y + dr.w / 2 + 1 + gang, 4);
        }
        break;
      }
      case 'exit': {
        const spots: [number, number][] = [[2, 35], [78, 35], [100, 70.5], [82, 35], [100, 45.5], [40, 31.5], [60, 38.5]];
        for (let i = 0; i < shown; i++) add(...spots[i % spots.length], 8.5);
        break;
      }
      case 'panel': add(PANEL[0], PANEL[1], PANEL[2]); break;
      case 'breaker': add(PANEL[0], PANEL[1], PANEL[2], d.qty); note = `${d.qty} in Panel L1BA3, see the panel schedule (E-501)`; break;
      case 'junction': {
        const fan = /fan|ef\b/i.test(d.name);
        const spots: [number, number, number][] = fan ? [[26, 56, CEILING], [38, 56, CEILING], [49, 50, CEILING]] : [[118.5, 58, 7], [1.5, 36, 7], [82, 70.5, 7], [118.5, 20, 7]];
        for (let i = 0; i < shown; i++) add(...spots[i % spots.length]);
        break;
      }
      case 'pullbox': onTrunk(shown).forEach((p) => add(p[0], p[1], p[2])); break;
      case 'fitting': {
        const peers = sameKind('fitting');
        const k = peers.findIndex((x) => x.id === d.id);
        onTrunk(shown).forEach((p, i) => add(p[0] + (k % 2 ? 0.5 : -0.5) * (i % 2 ? 1 : -1), p[1] + ((k % 3) - 1) * 0.4, p[2]));
        break;
      }
      case 'firealarm': case 'lowvolt': case 'existing': case 'demo':
      case 'splice': {
        const per = split(shown, branchRooms.map((r) => r.w * r.h));
        branchRooms.forEach((r, i) => gridIn(r, per[i], 5).forEach(([x, y], j) => add(x + (j % 2 ? 1.2 : -1.2), y + 1.4, CEILING)));
        break;
      }
      case 'groundrod': for (let i = 0; i < shown; i++) add(...ROD_SPOTS[i % ROD_SPOTS.length], -1.5); break;
      case 'lightningrod': for (let i = 0; i < shown; i++) add(((i + 0.5) * W) / shown, 36, ROOF); break;
      case 'conduit': {
        let left = d.qty;
        for (const p of TRUNKS) { if (left <= 0) break; const cut = truncate(p, left); addRun(cut); left -= len(cut); }
        note = d.qty > trunkLen ? `${Math.round(trunkLen)} FT of trunk shown; the rest is in branch drops` : undefined;
        break;
      }
      case 'wire': {
        const peers = sameKind('wire');
        const off = (peers.findIndex((x) => x.id === d.id) - (peers.length - 1) / 2) * 0.45;
        TRUNKS.forEach((p) => addRun(offset(p, off).map(([x, y]) => [x, y, CONDUIT_Z - 0.05] as P3)));
        note = `Pulled in the conduit trunk; ${d.qty.toLocaleString()} FT counted across all circuits`;
        break;
      }
      case 'mc': {
        const peers = sameKind('mc');
        const k = peers.findIndex((x) => x.id === d.id);
        branchRooms.filter((_, i) => i % peers.length === k).forEach((r) => addRun(offset(branchFrom(r), (k - (peers.length - 1) / 2) * 0.6)));
        note = `Branch homeruns shown; ${d.qty.toLocaleString()} FT counted including drops to devices`;
        break;
      }
      case 'groundring': addRun(RING); break;
      case 'groundwire': {
        const peers = sameKind('groundwire');
        const k = peers.findIndex((x) => x.id === d.id) % 3;
        if (k === 0) ROD_SPOTS.slice(0, 5).forEach(([x, y]) => addRun([[x, y, -1.5], [x, y, -2.5]]));
        if (k === 0) addRun([[PANEL[0], PANEL[1], PANEL[2]], [PANEL[0], PANEL[1], -1.5], [PANEL[0], 75, -1.5]]);
        if (k === 1) addRun([[PANEL[0] + 0.6, PANEL[1], PANEL[2]], [PANEL[0] + 0.6, PANEL[1], -1.5], [PANEL[0] + 0.6, 75, -1.5], [PANEL[0] + 0.6, 84, -1.5]]);
        if (k === 2) [10, 60, 110].forEach((x) => addRun([[x, 0, ROOF], [x, -0.4, ROOF], [x, -0.4, 0], [x, -3, -1.5]]));
        break;
      }
      case 'lump': note = 'Lump-sum item from the general notes. It has no location on the plan.'; break;
    }
    items.push({ det: d, kind, sheet: sheetOf(kind, d), insts, runs, drawn: kind === 'breaker' ? d.qty : insts.length, note });
  });

  const byId = Object.fromEntries(items.map((i) => [i.det.id, i]));
  return { W, H, rooms: ROOMS, walls: WALLS, doors: DOORS, panel: PANEL, items, byId, circuits: circuits(items), gridX: GRID_X, gridY: GRID_Y };
}

/** Lays breakers into a 42-space panel and gives each a load, the way a panel schedule reads. */
function circuits(items: DetPlan[]): Circuit[] {
  const breakers = items.filter((i) => i.kind === 'breaker' && i.det.status !== 'rejected');
  const count = (k: Kind, pred: (i: Inst) => boolean) => items.filter((i) => i.kind === k && i.det.status !== 'rejected').flatMap((i) => i.insts).filter(pred).length;
  const loads: { desc: string; va: number }[] = [];
  ROOMS.forEach((r) => {
    const inRoom = (i: Inst) => roomAt(i.x, i.y)?.no === r.no;
    const lights = count('troffer', inRoom);
    if (lights) loads.push({ desc: `Lighting – ${r.name} ${r.no}`, va: lights * 40 });
    const rec = count('receptacle', inRoom);
    if (rec) loads.push({ desc: `Receptacles – ${r.name} ${r.no}`, va: rec * 180 });
  });
  const gfciLoads = [{ desc: 'GFCI receptacles – Restrooms', va: 720 }];
  const small = [{ desc: 'Exit & emergency lights', va: 40 }];
  const misc = [{ desc: 'EF-1 exhaust fan', va: 250 }, { desc: 'EH-1 electric heater', va: 1500 }, { desc: 'EH-2 electric heater', va: 1500 }];
  const out: Circuit[] = [];
  const slots = { L: 1, R: 2 };
  const take = (n: number) => {
    const side = slots.L <= slots.R ? 'L' : 'R';
    const ckt = slots[side];
    slots[side] += 2 * n;
    return ckt;
  };
  const phase = (ckt: number) => 'ABC'[Math.floor((ckt - 1) / 2) % 3];
  for (const b of breakers) {
    const amps = +(b.det.name.match(/(\d+)A/)?.[1] ?? 20);
    const poles = +(b.det.name.match(/\/(\d)P/)?.[1] ?? 1);
    const gfci = /gfci/i.test(b.det.name);
    for (let i = 0; i < b.det.qty; i++) {
      let load: { desc: string; va: number } | undefined;
      if (poles === 3) load = { desc: 'Feeder – RTU-1', va: 9000 };
      else if (gfci) load = gfciLoads.shift();
      else if (amps <= 15) load = small.shift();
      else load = loads.shift() ?? misc.shift();
      const ckt = take(poles);
      if (ckt > 42) break;
      out.push({ ckt, slots: poles, desc: load?.desc ?? 'Spare', amps, poles, gfci, va: load?.va ?? 0, detId: b.det.id, phase: poles === 3 ? 'ABC' : phase(ckt) });
    }
  }
  return out.sort((a, b) => a.ckt - b.ckt);
}

export function phaseTotals(c: Circuit[]) {
  const t = { A: 0, B: 0, C: 0 };
  c.forEach((x) => { if (x.poles === 3) { t.A += x.va / 3; t.B += x.va / 3; t.C += x.va / 3; } else t[x.phase as 'A' | 'B' | 'C'] += x.va; });
  return t;
}

export function boundsOf(p: DetPlan): [number, number, number, number] | null {
  const pts = [...p.insts.map((i) => [i.x, i.y]), ...p.runs.flatMap((r) => r.pts.map((q) => [q[0], q[1]]))];
  if (!pts.length) return null;
  const xs = pts.map((q) => q[0]), ys = pts.map((q) => q[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export const fmtFtIn = (ft: number) => {
  const f = Math.floor(ft);
  const i = Math.round((ft - f) * 12);
  return i === 12 ? `${f + 1}′-0″` : `${f}′-${i}″`;
};

/** Wall pieces with the door openings cut out. */
export function wallSegments(): { a: [number, number]; b: [number, number]; exterior?: boolean }[] {
  const out: { a: [number, number]; b: [number, number]; exterior?: boolean }[] = [];
  for (const w of WALLS) {
    const horiz = w.a[1] === w.b[1];
    const lo = horiz ? Math.min(w.a[0], w.b[0]) : Math.min(w.a[1], w.b[1]);
    const hi = horiz ? Math.max(w.a[0], w.b[0]) : Math.max(w.a[1], w.b[1]);
    const fixed = horiz ? w.a[1] : w.a[0];
    const cuts = DOORS.filter((d) => (horiz ? d.dir === 'h' && d.y === fixed : d.dir === 'v' && d.x === fixed))
      .map((d) => (horiz ? [d.x - d.w / 2, d.x + d.w / 2] : [d.y - d.w / 2, d.y + d.w / 2]))
      .filter(([a, b]) => a >= lo - 0.01 && b <= hi + 0.01)
      .sort((a, b) => a[0] - b[0]);
    let s = lo;
    for (const [a, b] of [...cuts, [hi, hi]]) {
      if (a > s) out.push({ a: horiz ? [s, fixed] : [fixed, s], b: horiz ? [a, fixed] : [fixed, a], exterior: w.exterior });
      s = Math.max(s, b);
    }
  }
  return out;
}
