// Exports the Building view's model for other programs: OBJ (a 3D mesh most viewers and modelers open: Blender,
// SketchUp, Navisworks, Revit through import), DXF (3D lines and faces on named layers for AutoCAD and Revit), and a CSV
// of every run with its ends, length and material. Units are feet. Only what Breeze knows is written: floors, walls,
// devices, drawn runs and the worked-out circuit runs. Nothing is invented to fill the model out.
import { sizeIn, type Route } from '@/api/electrical';
import type { P3 } from '../plan/model';
import type { BFloor, BItem, BRun, BScene } from './scene';

export interface ExportInput { scene: BScene; routes: Route[]; name: string }

const f3 = (n: number) => (Math.round(n * 1000) / 1000).toString();
const elevOf = (floors: BFloor[], lvl: number) => floors.find((f) => f.lvl === lvl)?.elev ?? 0;
/** Building coordinates in feet: x across, y down the sheet, z up from the lowest floor. */
const abs = (floors: BFloor[], lvl: number, p: P3): P3 => { const f = floors.find((x) => x.lvl === lvl); return [p[0] + (f?.dx ?? 0), p[1] + (f?.dy ?? 0), elevOf(floors, lvl) + p[2]]; };
/** The floor's own rectangle: its plan's part of the sheet when the sheet prints more than one. */
const corners = (f: BFloor): [number, number][] => { const c = f.clip ?? { x0: 0, y0: 0, x1: f.w, y1: f.h }; return [[c.x0, c.y0], [c.x1, c.y0], [c.x1, c.y1], [c.x0, c.y1]]; };
const deviceSize = (i: BItem) => (i.kind === 'panel' ? [1.7, 0.4, 3] : i.kind === 'troffer' ? [2, 4, 0.3] : [0.35, 0.2, 0.35]) as [number, number, number];
/** Outside size of a run's conduit in feet (trade size plus a little), or a cable's when there's no conduit. */
const runWidth = (r: Route) => Math.max(0.05, (sizeIn(r.size) || 0.5) * 1.15 / 12);
const safe = (s: string) => s.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'item';

/* ------------------------------------------------------------------ OBJ */

class Obj {
  lines: string[] = [];
  n = 0;
  group(name: string) { this.lines.push(`g ${safe(name)}`); }
  /** OBJ is Y-up: building (x, y, z) is written as (x, z, y), which keeps the plan the right way round seen from above. */
  v(p: P3) { this.lines.push(`v ${f3(p[0])} ${f3(p[2])} ${f3(p[1])}`); return ++this.n; }
  face(...ix: number[]) { this.lines.push(`f ${ix.join(' ')}`); }
  /** A box between two corners, square to the building. */
  box(c: P3, s: [number, number, number]) {
    const [x, y, z] = c, [a, b, h] = [s[0] / 2, s[1] / 2, s[2] / 2];
    const v = [[-a, -b, -h], [a, -b, -h], [a, b, -h], [-a, b, -h], [-a, -b, h], [a, -b, h], [a, b, h], [-a, b, h]].map((d) => this.v([x + d[0], y + d[1], z + d[2]]));
    for (const q of [[0, 1, 2, 3], [4, 7, 6, 5], [0, 4, 5, 1], [1, 5, 6, 2], [2, 6, 7, 3], [3, 7, 4, 0]]) this.face(...q.map((k) => v[k]));
  }
  /** A square tube of width w along one straight piece of a run. */
  tube(p: P3, q: P3, w: number) {
    const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]], l = Math.hypot(d[0], d[1], d[2]);
    if (l < 1e-6) return;
    const u = d.map((x) => x / l);
    // Two directions square to the piece.
    const ref = Math.abs(u[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1];
    const cx = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const n1 = cx(u, ref), m1 = Math.hypot(n1[0], n1[1], n1[2]);
    const a = n1.map((x) => (x / m1) * (w / 2));
    const b = cx(u, a.map((x) => x / (w / 2))).map((x) => x * (w / 2));
    const corners = (o: P3) => [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([s, t]) => this.v([o[0] + s * a[0] + t * b[0], o[1] + s * a[1] + t * b[1], o[2] + s * a[2] + t * b[2]]));
    const A = corners(p), B = corners(q);
    for (let k = 0; k < 4; k++) this.face(A[k], A[(k + 1) % 4], B[(k + 1) % 4], B[k]);
    this.face(A[3], A[2], A[1], A[0]);
    this.face(B[0], B[1], B[2], B[3]);
  }
}

export function toObj({ scene, routes, name }: ExportInput): string {
  const o = new Obj();
  o.lines.push(`# ${name}`, '# Exported from Breeze. Units: feet. Y is up.', `# ${scene.floors.length} floors, ${scene.items.length} devices, ${scene.runs.length} drawn runs, ${routes.length} worked-out runs`);
  for (const f of scene.floors) {
    o.group(`${f.name}_floor`);
    const c = corners(f).map(([x, y]) => o.v([x + (f.dx ?? 0), y + (f.dy ?? 0), f.elev]));
    o.face(...c);
    if (f.walls.length) {
      o.group(`${f.name}_walls`);
      for (const w of f.walls) {
        const ox = f.dx ?? 0, oy = f.dy ?? 0;
        const q = [o.v([w.a[0] + ox, w.a[1] + oy, f.elev]), o.v([w.b[0] + ox, w.b[1] + oy, f.elev]), o.v([w.b[0] + ox, w.b[1] + oy, f.elev + f.ceiling]), o.v([w.a[0] + ox, w.a[1] + oy, f.elev + f.ceiling])];
        o.face(...q);
      }
    }
  }
  const kinds = [...new Set(scene.items.map((i) => i.kind))];
  for (const k of kinds) {
    o.group(`devices_${k}`);
    for (const i of scene.items.filter((x) => x.kind === k)) o.box(abs(scene.floors, i.floor, [i.x, i.y, i.z]), deviceSize(i));
  }
  if (scene.runs.length) {
    o.group('drawn_runs');
    for (const r of scene.runs) for (let k = 1; k < r.pts.length; k++) o.tube(abs(scene.floors, r.floor, r.pts[k - 1]), abs(scene.floors, r.floor, r.pts[k]), 0.08);
  }
  for (const kind of ['feeder', 'homerun', 'branch', 'whip'] as const) {
    const list = routes.filter((r) => r.kind === kind);
    if (!list.length) continue;
    o.group(`runs_${kind}`);
    for (const r of list) for (let k = 1; k < r.pts.length; k++) o.tube(abs(scene.floors, r.floor, r.pts[k - 1]), abs(scene.floors, r.floor, r.pts[k]), runWidth(r));
  }
  return o.lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ DXF */

const LAYER_COLOR: Record<string, number> = { 'E-FLOOR': 8, 'A-WALL': 9, 'E-DEVICE': 2, 'E-RUN-DRAWN': 4, 'E-FEEDER': 1, 'E-HOMERUN': 6, 'E-BRANCH': 5, 'E-WHIP': 3 };

/** A plain ASCII DXF (R12) with 3D lines, faces and points on named layers. DXF is Z-up; the sheet's y runs down, so
 * y is flipped to keep the plan the right way round. */
export function toDxf({ scene, routes }: ExportInput): string {
  const out: string[] = [];
  const g = (code: number, v: string | number) => out.push(String(code), typeof v === 'number' ? f3(v) : v);
  const P = (base: number, p: P3) => { g(base, p[0]); g(base + 10, -p[1]); g(base + 20, p[2]); };
  g(0, 'SECTION'); g(2, 'HEADER'); g(9, '$ACADVER'); g(1, 'AC1009'); g(9, '$INSUNITS'); g(70, 2); g(0, 'ENDSEC');
  g(0, 'SECTION'); g(2, 'TABLES'); g(0, 'TABLE'); g(2, 'LAYER'); g(70, Object.keys(LAYER_COLOR).length);
  for (const [n, c] of Object.entries(LAYER_COLOR)) { g(0, 'LAYER'); g(2, n); g(70, 0); g(62, c); g(6, 'CONTINUOUS'); }
  g(0, 'ENDTAB'); g(0, 'ENDSEC');
  g(0, 'SECTION'); g(2, 'ENTITIES');
  const line = (layer: string, a: P3, b: P3) => { g(0, 'LINE'); g(8, layer); P(10, a); P(11, b); };
  const face = (layer: string, q: P3[]) => { g(0, '3DFACE'); g(8, layer); q.forEach((p, k) => P(10 + k, p)); };
  for (const f of scene.floors) {
    const ox = f.dx ?? 0, oy = f.dy ?? 0;
    face('E-FLOOR', corners(f).map(([x, y]) => [x + ox, y + oy, f.elev] as P3) as [P3, P3, P3, P3]);
    for (const w of f.walls) face('A-WALL', [[w.a[0] + ox, w.a[1] + oy, f.elev], [w.b[0] + ox, w.b[1] + oy, f.elev], [w.b[0] + ox, w.b[1] + oy, f.elev + f.ceiling], [w.a[0] + ox, w.a[1] + oy, f.elev + f.ceiling]]);
  }
  for (const i of scene.items) {
    const p = abs(scene.floors, i.floor, [i.x, i.y, i.z]);
    g(0, 'POINT'); g(8, 'E-DEVICE'); P(10, p);
    g(0, 'TEXT'); g(8, 'E-DEVICE'); P(10, [p[0] + 0.3, p[1], p[2]]); g(40, 0.4); g(1, (i.label ?? i.kind).slice(0, 60));
  }
  const runs: [string, number, P3[]][] = [
    ...scene.runs.map((r: BRun) => ['E-RUN-DRAWN', r.floor, r.pts] as [string, number, P3[]]),
    ...routes.map((r) => [`E-${r.kind.toUpperCase()}`, r.floor, r.pts] as [string, number, P3[]]),
  ];
  for (const [layer, fl, pts] of runs) for (let k = 1; k < pts.length; k++) line(layer, abs(scene.floors, fl, pts[k - 1]), abs(scene.floors, fl, pts[k]));
  g(0, 'ENDSEC'); g(0, 'EOF');
  return out.join('\n') + '\n';
}

/* ------------------------------------------------------------------ CSV */

const cell = (v: string | number) => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function toRunsCsv({ scene, routes }: ExportInput): string {
  const rows: (string | number)[][] = [['Run', 'Kind', 'Floor', 'Start x', 'Start y', 'Start z', 'End x', 'End y', 'End z', 'Across ft', 'Up/down ft', 'Length ft', 'Conduit', 'Size', 'Wire', 'Conductors', 'Status', 'How']];
  const floorName = (l: number) => scene.floors.find((f) => f.lvl === l)?.name ?? String(l);
  for (const r of routes) {
    const a = abs(scene.floors, r.floor, r.pts[0]), b = abs(scene.floors, r.floor, r.pts[r.pts.length - 1]);
    rows.push([r.id, r.kind, floorName(r.floor), f3(a[0]), f3(a[1]), f3(a[2]), f3(b[0]), f3(b[1]), f3(b[2]), f3(r.horizFt), f3(r.vertFt), f3(r.lengthFt), r.conduit ?? '', r.size ?? '', r.wire ?? '', r.conductors, r.status, r.how]);
  }
  for (const r of scene.runs) {
    const a = abs(scene.floors, r.floor, r.pts[0]), b = abs(scene.floors, r.floor, r.pts[r.pts.length - 1]);
    rows.push([r.id, `drawn ${r.kind}`, floorName(r.floor), f3(a[0]), f3(a[1]), f3(a[2]), f3(b[0]), f3(b[1]), f3(b[2]), '', '', f3(r.length), '', '', '', '', '', r.label ?? 'Run on the drawing']);
  }
  return rows.map((r) => r.map(cell).join(',')).join('\n') + '\n';
}
