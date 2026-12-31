// The Sunbury Elementary demo: a two-story school with every device, box, branch circuit and homerun laid out room by
// room, so the Building view can always be shown to a client without a drawing on hand. It is the same building as the
// Building view concept, and its counts are what the demo takeoff's lines add up to.
import type { Detection } from '@/api/types';
import type { Kind, P3 } from '../plan/model';
import { layerOf, roomAt, stackFloors, type BDoor, type BFloor, type BItem, type BRoom, type BRun, type BScene, type BWall } from './scene';

export const DEMO_TAKEOFF_ID = 'demo-sunbury';
export const isDemoTakeoff = (id?: string | null) => id === DEMO_TAKEOFF_ID;

const W = 120, H = 72, CEIL = 9;

interface DRoom { no: string; name: string; x: number; y: number; w: number; h: number; exit: 'S' | 'N' | 'W' | 'W2' | 'C'; wet?: boolean; elec?: boolean }
interface DFloor { lvl: number; panel: [number, number]; panelName: string; rooms: DRoom[]; walls: [[number, number], [number, number], boolean?][]; doors: [number, number, boolean?][] }

const OUTER: DFloor['walls'] = [[[0, 0], [120, 0], true], [[120, 0], [120, 72], true], [[120, 72], [0, 72], true], [[0, 72], [0, 0], true]];
const FLOORS: DFloor[] = [
  {
    lvl: 1, panel: [49, 71.3], panelName: 'LP-1',
    rooms: [
      { no: '101', name: 'Classroom', x: 0, y: 0, w: 40, h: 30, exit: 'S' },
      { no: '102', name: 'Classroom', x: 40, y: 0, w: 40, h: 30, exit: 'S' },
      { no: '100', name: 'Corridor', x: 0, y: 30, w: 80, h: 10, exit: 'C' },
      { no: '104', name: 'Office', x: 0, y: 40, w: 20, h: 32, exit: 'N' },
      { no: '105', name: 'Restroom', x: 20, y: 40, w: 12, h: 32, exit: 'N', wet: true },
      { no: '106', name: 'Restroom', x: 32, y: 40, w: 12, h: 32, exit: 'N', wet: true },
      { no: '107', name: 'Electrical', x: 44, y: 40, w: 10, h: 32, exit: 'N', elec: true },
      { no: '108', name: 'Classroom', x: 54, y: 40, w: 26, h: 32, exit: 'N' },
      { no: '109', name: 'Multipurpose', x: 80, y: 0, w: 40, h: 44, exit: 'W' },
      { no: '110', name: 'Lobby', x: 80, y: 44, w: 40, h: 28, exit: 'W2' },
    ],
    walls: [...OUTER, [[0, 30], [80, 30]], [[0, 40], [80, 40]], [[40, 0], [40, 30]], [[20, 40], [20, 72]], [[32, 40], [32, 72]], [[44, 40], [44, 72]], [[54, 40], [54, 72]], [[80, 0], [80, 72]], [[80, 44], [120, 44]]],
    doors: [[20, 30], [60, 30], [10, 40], [26, 40], [38, 40], [49, 40], [67, 40], [80, 35], [100, 44], [80, 58], [100, 72, true], [0, 35, true]],
  },
  {
    lvl: 2, panel: [49, 71.3], panelName: 'LP-2',
    rooms: [
      { no: '201', name: 'Classroom', x: 0, y: 0, w: 40, h: 30, exit: 'S' },
      { no: '202', name: 'Classroom', x: 40, y: 0, w: 40, h: 30, exit: 'S' },
      { no: '200', name: 'Corridor', x: 0, y: 30, w: 80, h: 10, exit: 'C' },
      { no: '204', name: 'Science lab', x: 0, y: 40, w: 44, h: 32, exit: 'N' },
      { no: '207', name: 'Electrical', x: 44, y: 40, w: 10, h: 32, exit: 'N', elec: true },
      { no: '208', name: 'Classroom', x: 54, y: 40, w: 26, h: 32, exit: 'N' },
      { no: '209', name: 'Library', x: 80, y: 0, w: 40, h: 72, exit: 'W' },
    ],
    walls: [...OUTER, [[0, 30], [80, 30]], [[0, 40], [80, 40]], [[40, 0], [40, 30]], [[44, 40], [44, 72]], [[54, 40], [54, 72]], [[80, 0], [80, 72]]],
    doors: [[20, 30], [60, 30], [22, 40], [49, 40], [67, 40], [80, 35], [80, 60]],
  },
];
/** The stair in the Level 1 corridor, rising east to Level 2. */
const STAIR = { x0: 4, x1: 26, y0: 36.3, y1: 39.6 };

/** The takeoff's lines: what the AI "found" on the demo drawings, with how sure it was and where the review stands. */
const LINES: { id: string; name: string; category: Detection['category']; unit: 'EA' | 'FT'; confidence: number; status: Detection['status']; color: string }[] = [
  { id: 'dm-troffer', name: '2x4 LED troffer, lay-in', category: 'Devices', unit: 'EA', confidence: 0.96, status: 'approved', color: '#ffd166' },
  { id: 'dm-exit', name: 'LED exit sign', category: 'Devices', unit: 'EA', confidence: 0.9, status: 'pending', color: '#ff5d5d' },
  { id: 'dm-switch', name: 'Single-pole switch 20A', category: 'Devices', unit: 'EA', confidence: 0.88, status: 'pending', color: '#ff8fab' },
  { id: 'dm-recep', name: 'Duplex receptacle 20A', category: 'Devices', unit: 'EA', confidence: 0.86, status: 'pending', color: '#4cc9f0' },
  { id: 'dm-recep-dup', name: 'Duplex receptacle 20A, possible duplicate in Classroom 102', category: 'Devices', unit: 'EA', confidence: 0.58, status: 'pending', color: '#4cc9f0' },
  { id: 'dm-gfci', name: 'GFCI receptacle 20A', category: 'Devices', unit: 'EA', confidence: 0.93, status: 'approved', color: '#b388ff' },
  { id: 'dm-panel', name: 'Panel LP, 208Y/120V 42-space', category: 'Equipment', unit: 'EA', confidence: 0.98, status: 'approved', color: '#f4f7fb' },
  { id: 'dm-jbox', name: '4" square junction box', category: 'Equipment', unit: 'EA', confidence: 0.82, status: 'pending', color: '#ff7b29' },
  { id: 'dm-jbox-odd', name: '4" square junction box, not on any circuit in Library 209', category: 'Equipment', unit: 'EA', confidence: 0.61, status: 'pending', color: '#ff7b29' },
  { id: 'dm-branch', name: '#12 THHN branch wiring', category: 'Wire', unit: 'FT', confidence: 0.8, status: 'pending', color: '#7ae582' },
  { id: 'dm-homerun', name: 'Homerun, #12 THHN in 3/4" EMT', category: 'Wire', unit: 'FT', confidence: 0.84, status: 'pending', color: '#ff4fd8' },
  { id: 'dm-feeder', name: 'Feeder LP-1 to LP-2, 4#3/0 in 2" EMT', category: 'Wire', unit: 'FT', confidence: 0.91, status: 'pending', color: '#ff4fd8' },
];

const len3 = (pts: P3[]) => pts.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1], p[2] - pts[i][2]), 0);

/** Every floor, device and run of the demo building. Built the same way every time, so ids stay put between visits. */
function layout(ceilings: Record<number, number> = {}) {
  const ceil = (l: number) => ceilings[l] ?? CEIL;
  const elev = stackFloors(FLOORS.map((f) => f.lvl), ceil);
  const items: BItem[] = [], runs: BRun[] = [];
  const floors: BFloor[] = FLOORS.map((F) => {
    const rooms: BRoom[] = F.rooms.map((r) => ({ no: r.no, name: r.name, x: r.x, y: r.y, w: r.w, h: r.h, walkway: r.exit === 'C' || r.exit === 'W2' }));
    const horiz = (x: number, y: number) => F.walls.some(([a, b]) => a[1] === b[1] && a[1] === y && x > Math.min(a[0], b[0]) && x < Math.max(a[0], b[0]));
    const doors: BDoor[] = F.doors.map(([x, y, ext]) => ({ x, y, w: ext ? 6 : 3.2, dir: horiz(x, y) ? 'h' : 'v', exterior: !!ext }));
    // Walls with the doorways cut out.
    const walls: BWall[] = [];
    for (const [a, b, ext] of F.walls) {
      const h = a[1] === b[1];
      const lo = h ? Math.min(a[0], b[0]) : Math.min(a[1], b[1]), hi = h ? Math.max(a[0], b[0]) : Math.max(a[1], b[1]), at = h ? a[1] : a[0];
      const cuts = doors.filter((d) => (h ? d.dir === 'h' && d.y === at && d.x > lo && d.x < hi : d.dir === 'v' && d.x === at && d.y > lo && d.y < hi))
        .map((d) => (h ? d.x : d.y)).sort((p, q) => p - q);
      let cur = lo;
      const seg = (p: number, q: number) => { if (q - p > 0.05) walls.push(h ? { a: [p, at], b: [q, at], exterior: !!ext } : { a: [at, p], b: [at, q], exterior: !!ext }); };
      for (const c of cuts) { const w = doors.find((d) => (h ? d.x === c && d.y === at : d.y === c && d.x === at))!.w; seg(cur, c - w / 2); cur = c + w / 2; }
      seg(cur, hi);
    }
    return {
      lvl: F.lvl, name: `Level ${F.lvl}`, elev: elev.get(F.lvl)!, ceiling: ceil(F.lvl), page: null, pages: [], w: W, h: H, ppf: 1, scaleGuess: false,
      rooms, walls, doors, stairs: F.lvl === 1 ? STAIR : undefined,
    };
  });

  for (const F of FLOORS) {
    const f = floors.find((x) => x.lvl === F.lvl)!;
    const C = f.ceiling;
    let n = 0;
    const roomName = (x: number, y: number) => { const r = roomAt(f, x, y); return r ? `${r.name} ${r.no}` : undefined; };
    const dev = (detId: string, kind: Kind, x: number, y: number, z: number, label?: string) =>
      items.push({ id: `${detId}-${F.lvl}-${n++}`, detId, kind, layer: layerOf(kind), floor: F.lvl, x, y, z, page: null, room: roomName(x, y), n: 1, label });
    const run = (detId: string, name: string, pts: P3[], label?: string) =>
      runs.push({ id: `${detId}-${F.lvl}-${n++}`, detId, kind: 'wire', layer: layerOf('wire', name), floor: F.lvl, pts, length: len3(pts), page: null, label });

    const [px, py] = F.panel, PTOP: P3 = [px, py - 0.6, C + 0.4];
    dev('dm-panel', 'panel', px, py, 5, `Panel ${F.panelName}, 208Y/120V`);
    let lane = 0;
    const homerun = (from: [number, number], ix: number): P3[] => {
      const ly = 32.2 + (ix % 8) * 0.75, lz = C + 0.25 + Math.floor(ix / 8) * 0.5;
      const [x, y] = from;
      const pts: P3[] = [[x, y, C + 0.6]];
      if (x >= 80) { pts.push([x, y, lz]); if (y > 44) pts.push([PTOP[0] + 1.5 + (ix % 8) * 0.4, y, lz]); else { pts.push([x, ly, lz]); pts.push([PTOP[0] + 1.5 + (ix % 8) * 0.4, ly, lz]); } }
      else { pts.push([x, ly, lz]); pts.push([PTOP[0] - 3 + (ix % 8) * 0.7, ly, lz]); }
      const last = pts[pts.length - 1];
      pts.push([last[0], PTOP[1] - 1, lz], [PTOP[0] - 0.9 + (ix % 8) * 0.25, PTOP[1] - 1, lz], [PTOP[0] - 0.9 + (ix % 8) * 0.25, PTOP[1] - 0.2, 6.6]);
      return pts;
    };
    const boxPoint = (r: DRoom): [number, number] =>
      r.exit === 'S' ? [r.x + r.w / 2, r.y + r.h - 2] : r.exit === 'N' ? [r.x + r.w / 2, r.y + 2] : r.exit === 'W' ? [r.x + 3, 35] : r.exit === 'W2' ? [r.x + 3, r.y + r.h / 2] : [r.x + 6, r.y + r.h / 2];
    const chain = (start: [number, number], devs: { x: number; y: number; z: number }[], z: number): P3[] => {
      const pts: P3[] = [[start[0], start[1], C + 0.6]];
      let cur = start;
      for (const d of devs) { pts.push([cur[0], d.y, z], [d.x, d.y, z]); if (d.z < z - 1) pts.push([d.x, d.y, d.z + 0.5], [d.x, d.y, z]); cur = [d.x, d.y]; }
      return pts;
    };
    for (const r of F.rooms) {
      if (r.elec) continue;
      const bp = boxPoint(r), corridor = r.exit === 'C';
      const lights: { x: number; y: number; z: number }[] = [];
      const cols = Math.max(1, Math.round(r.w / 13)), rows = Math.max(1, Math.round(r.h / 11));
      for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
        const x = r.x + ((i + 0.5) * r.w) / cols, y = r.y + ((j + 0.5) * r.h) / rows;
        dev('dm-troffer', 'troffer', x, y, C); lights.push({ x, y, z: C });
      }
      if (corridor || r.exit === 'W2') for (const [x, y] of [[r.x + 2.5, r.y + r.h / 2], [r.x + r.w - 2.5, r.y + r.h / 2]]) { dev('dm-exit', 'exit', x, y, Math.min(C - 0.5, 8)); lights.push({ x, y, z: 8 }); }
      if (!corridor) {
        const sx = r.exit === 'S' || r.exit === 'N' ? bp[0] + 4 : bp[0], sy = r.exit === 'S' ? r.y + r.h - 0.4 : r.exit === 'N' ? r.y + 0.4 : bp[1] + 4;
        dev('dm-switch', 'switch', sx, sy, 4); lights.unshift({ x: sx, y: sy, z: 4 });
      }
      dev('dm-jbox', 'junction', bp[0] - 1.2, bp[1], C + 0.6);
      run('dm-branch', 'branch', chain([bp[0] - 1.2, bp[1]], lights.slice(0, 7), C + 0.25), `Lighting, ${r.name} ${r.no}`);
      run('dm-homerun', 'homerun', homerun([bp[0] - 1.2, bp[1]], lane++), `Lighting homerun, ${r.name} ${r.no}`);
      if (corridor) continue;
      const reps: { x: number; y: number; z: number }[] = [];
      const per = 2 * (r.w + r.h), count = r.wet ? 2 : Math.max(3, Math.round(per / 22));
      for (let k = 0; k < count; k++) {
        let t = ((k + 0.35) / count) * per, x: number, y: number;
        if (t < r.w) { x = r.x + t; y = r.y + 0.5; } else if ((t -= r.w) < r.h) { x = r.x + r.w - 0.5; y = r.y + t; } else if ((t -= r.h) < r.w) { x = r.x + r.w - t; y = r.y + r.h - 0.5; } else { t -= r.w; x = r.x + 0.5; y = r.y + r.h - t; }
        const z = r.wet ? 3.5 : 1.5;
        dev(r.wet ? 'dm-gfci' : 'dm-recep', r.wet ? 'gfci' : 'receptacle', x, y, z); reps.push({ x, y, z });
      }
      dev('dm-jbox', 'junction', bp[0] + 1.2, bp[1], C + 0.6);
      run('dm-branch', 'branch', chain([bp[0] + 1.2, bp[1]], reps, C + 0.45), `Receptacles, ${r.name} ${r.no}`);
      run('dm-homerun', 'homerun', homerun([bp[0] + 1.2, bp[1]], lane++), `Receptacle homerun, ${r.name} ${r.no}`);
    }
    if (F.lvl === 1) {
      const rise = floors[1].elev - floors[0].elev;
      run('dm-feeder', 'feeder', [[51.2, 71.4, 6.6], [51.2, 71.4, rise + 6.6]], 'Feeder LP-1 to LP-2');
      dev('dm-recep-dup', 'receptacle', 60.3, 0.5, 1.5);
    } else dev('dm-jbox-odd', 'junction', 104, 22, C + 0.6);
  }
  return { floors, items, runs };
}

/** The demo takeoff's lines with their quantities counted off the building. */
export function demoDetections(): Detection[] {
  const { items, runs } = layout();
  return LINES.map((l) => {
    const qty = l.unit === 'EA' ? items.filter((i) => i.detId === l.id).length : Math.round(runs.filter((r) => r.detId === l.id).reduce((a, r) => a + r.length, 0) * 1.1);
    return { id: l.id, name: l.name, category: l.category, qty, aiQty: qty, unit: l.unit, confidence: l.confidence, pages: [], status: l.status, commodityId: null, color: l.color };
  });
}

export function demoScene(ceilings?: Record<number, number>): BScene {
  return { source: 'sample', ...layout(ceilings) };
}

/**
 * The demo's panel schedules, as the AI would read them off sheet E-501: a lighting and a receptacle circuit for each
 * room, LP-2 fed from LP-1, plus two things a real set often has: a scheduled circuit with nothing on the plan (roof
 * receptacle) and a room left off the schedule (Library 209's receptacles), so the cross-check has something to find.
 */
export function demoPanelSchedules() {
  return FLOORS.map((F) => {
    const circuits: { ckt: number; desc: string; amps: number; poles: number }[] = [];
    let n = 1;
    for (const r of F.rooms) {
      if (r.elec) continue;
      circuits.push({ ckt: n, desc: `LIGHTING ${r.name.toUpperCase()} ${r.no}`, amps: 20, poles: 1 }); n += 2;
      if (r.no === '209') continue;
      circuits.push({ ckt: n, desc: `RECEPT ${r.name.toUpperCase()} ${r.no}`, amps: 20, poles: 1 }); n += 2;
    }
    if (F.lvl === 1) { circuits.push({ ckt: n, desc: 'RECEPT ROOF', amps: 20, poles: 1 }); n += 2; circuits.push({ ckt: n, desc: 'PANEL LP-2', amps: 100, poles: 3 }); }
    return { panel: F.panelName, page: 6, voltage: '208Y/120V', circuits };
  });
}
