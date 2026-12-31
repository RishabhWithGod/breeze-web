// Models from other trades brought into the Building view: IFC (the open BIM format Revit, ArchiCAD and Tekla export),
// glTF/GLB and OBJ. Each is read into plain triangle meshes, placed in the building's feet (units, offset, turn), shown
// as Architectural, Structural, Mechanical, Plumbing or Other layers, and checked against the worked-out runs. IFC objects
// get their trade from their type (a beam is structural, a duct is mechanical); a glTF or OBJ file takes the trade picked
// for it. Nothing is guessed beyond that: an object whose type says nothing about its trade goes to Other.
import type { RefModel, RefTrade } from '@/api/types';
import type { Route } from '@/api/electrical';
import type { P3 } from '../plan/model';

export const TRADES: RefTrade[] = ['architectural', 'structural', 'mechanical', 'plumbing', 'other'];
export const TRADE_LABEL: Record<RefTrade, string> = { architectural: 'Architectural', structural: 'Structural', mechanical: 'Mechanical', plumbing: 'Plumbing', other: 'Other' };
export const TRADE_COLOR: Record<RefTrade, string> = { architectural: '#c9d3df', structural: '#e0a458', mechanical: '#5bc0be', plumbing: '#7aa6ff', other: '#b9a3e3' };
/** Feet per unit. */
export const UNIT_FT: Record<RefModel['units'], number> = { ft: 1, in: 1 / 12, m: 3.280839895, mm: 0.003280839895 };

/** One object as read: triangles in the file's own Y-up space and units. */
export interface RawMesh { name: string; type?: string; trade?: RefTrade; positions: Float32Array; indices: Uint32Array }
/** One object placed in the building: triangles in feet (x across, y down the sheet, z up) and its box. */
export interface PlacedMesh { modelId: string; name: string; type?: string; trade: RefTrade; positions: Float32Array; indices: Uint32Array; min: P3; max: P3 }

export function formatOf(fileName: string): RefModel['format'] | null {
  const ext = fileName.toLowerCase().split('.').pop();
  return ext === 'ifc' ? 'ifc' : ext === 'glb' ? 'glb' : ext === 'gltf' ? 'gltf' : ext === 'obj' ? 'obj' : null;
}

/* ------------------------------------------------------------------ trades from IFC types */

const IFC_TRADE: [RegExp, RefTrade][] = [
  [/^IFC(BEAM|COLUMN|MEMBER|FOOTING|PILE|PLATE|REINFORCING|TENDON|STRUCTURAL)/, 'structural'],
  [/^IFC(DUCT|AIRTERMINAL|AIRTOAIRHEATRECOVERY|DAMPER|FAN|COIL|CHILLER|BOILER|UNITARYEQUIPMENT|HUMIDIFIER|EVAPORAT|CONDENSER|COOLINGTOWER|HEATEXCHANGER|FILTER|SPACEHEATER)/, 'mechanical'],
  [/^IFC(PIPE|SANITARYTERMINAL|WASTETERMINAL|VALVE|PUMP|TANK|FIRESUPPRESSIONTERMINAL|INTERCEPTOR)/, 'plumbing'],
  [/^IFC(WALL|SLAB|ROOF|DOOR|WINDOW|STAIR|RAMP|RAILING|COVERING|CURTAINWALL|CHIMNEY|FURNISHING|FURNITURE|SPACE|BUILDINGELEMENTPROXY)/, 'architectural'],
];
export function tradeOfIfc(type: string | undefined): RefTrade {
  const t = (type ?? '').toUpperCase();
  return IFC_TRADE.find(([re]) => re.test(t))?.[1] ?? 'other';
}

/* ------------------------------------------------------------------ readers */

/** The parts of web-ifc's IfcAPI used here (so the browser build and the tests share one reader). */
export interface IfcApiLike {
  OpenModel(data: Uint8Array, settings?: Record<string, unknown>): number;
  CloseModel(id: number): void;
  StreamAllMeshes(id: number, cb: (mesh: { expressID: number; geometries: { size(): number; get(i: number): { geometryExpressID: number; flatTransformation: number[] } } }) => void): void;
  GetGeometry(id: number, geomId: number): { GetVertexData(): number; GetVertexDataSize(): number; GetIndexData(): number; GetIndexDataSize(): number; delete?(): void };
  GetVertexArray(ptr: number, size: number): Float32Array;
  GetIndexArray(ptr: number, size: number): Uint32Array;
  GetLineType(id: number, expressID: number): number;
  GetNameFromTypeCode(type: number): string;
  GetLine(id: number, expressID: number): { Name?: { value?: string } | null } | null;
}

/** Reads an IFC file with web-ifc. Positions come out in metres, Y up (web-ifc's convention). */
export function readIfc(api: IfcApiLike, bytes: Uint8Array): RawMesh[] {
  const id = api.OpenModel(bytes, { COORDINATE_TO_ORIGIN: false });
  const out: RawMesh[] = [];
  try {
    api.StreamAllMeshes(id, (mesh) => {
      const pos: number[] = [], idx: number[] = [];
      for (let g = 0; g < mesh.geometries.size(); g++) {
        const pg = mesh.geometries.get(g);
        const geo = api.GetGeometry(id, pg.geometryExpressID);
        const verts = api.GetVertexArray(geo.GetVertexData(), geo.GetVertexDataSize());
        const ind = api.GetIndexArray(geo.GetIndexData(), geo.GetIndexDataSize());
        const m = pg.flatTransformation;
        const base = pos.length / 3;
        // Vertices are x, y, z, nx, ny, nz; the placement is a column-major 4x4.
        for (let k = 0; k < verts.length; k += 6) {
          const x = verts[k], y = verts[k + 1], z = verts[k + 2];
          pos.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        }
        for (const i of ind) idx.push(base + i);
        geo.delete?.();
      }
      if (!idx.length) return;
      const type = api.GetNameFromTypeCode(api.GetLineType(id, mesh.expressID));
      let name = '';
      try { name = api.GetLine(id, mesh.expressID)?.Name?.value ?? ''; } catch { /* no name */ }
      out.push({ name: name || `${type} #${mesh.expressID}`, type, trade: tradeOfIfc(type), positions: new Float32Array(pos), indices: new Uint32Array(idx) });
    });
  } finally {
    api.CloseModel(id);
  }
  return out;
}

/** Reads an OBJ file's groups and objects as meshes (faces with any number of sides, negative indices allowed). */
export function readObj(text: string): RawMesh[] {
  const v: number[] = [];
  const out: RawMesh[] = [];
  let cur: { name: string; pos: number[]; idx: number[]; map: Map<number, number> } | null = null;
  const start = (name: string) => { if (cur?.idx.length) out.push({ name: cur.name, positions: new Float32Array(cur.pos), indices: new Uint32Array(cur.idx) }); cur = { name, pos: [], idx: [], map: new Map() }; };
  start('Object');
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('v ')) { const [, x, y, z] = line.split(/\s+/); v.push(+x, +y, +z); }
    else if (line.startsWith('g ') || line.startsWith('o ')) start(line.slice(2).trim() || 'Object');
    else if (line.startsWith('f ')) {
      const c = cur!;
      const ids = line.slice(2).trim().split(/\s+/).map((t) => { const n = parseInt(t.split('/')[0], 10); return n < 0 ? v.length / 3 + n : n - 1; });
      const local = ids.map((g) => { let l = c.map.get(g); if (l === undefined) { l = c.pos.length / 3; c.map.set(g, l); c.pos.push(v[g * 3], v[g * 3 + 1], v[g * 3 + 2]); } return l; });
      for (let k = 1; k + 1 < local.length; k++) c.idx.push(local[0], local[k], local[k + 1]);
    }
  }
  start('');
  return out;
}

/** Reads glTF or GLB with three.js (browser only: textures and buffers need the browser's loaders). */
export async function readGltf(data: ArrayBuffer | string): Promise<RawMesh[]> {
  const THREE = await import('three');
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
  const gltf = await new GLTFLoader().parseAsync(data, '');
  gltf.scene.updateMatrixWorld(true);
  const out: RawMesh[] = [];
  gltf.scene.traverse((o) => {
    const m = o as InstanceType<typeof THREE.Mesh>;
    if (!m.isMesh) return;
    const g = (m.geometry as InstanceType<typeof THREE.BufferGeometry>).clone().applyMatrix4(m.matrixWorld);
    const p = g.getAttribute('position') as InstanceType<typeof THREE.BufferAttribute>;
    const positions = new Float32Array(p.count * 3);
    for (let i = 0; i < p.count; i++) { positions[i * 3] = p.getX(i); positions[i * 3 + 1] = p.getY(i); positions[i * 3 + 2] = p.getZ(i); }
    const indices = g.index ? new Uint32Array(g.index.array) : Uint32Array.from({ length: p.count }, (_, i) => i);
    out.push({ name: m.name || 'Object', positions, indices });
  });
  return out;
}

/* ------------------------------------------------------------------ placing */

/** Puts a model's meshes in the building: Y-up file space to feet, x across, y down the sheet, z up; then the turn
 * (degrees, about the vertical) and the offset in feet. */
export function place(model: Pick<RefModel, 'id' | 'trade' | 'units' | 'offset' | 'rotateDeg' | 'format'>, raw: RawMesh[]): PlacedMesh[] {
  const s = UNIT_FT[model.units] ?? 1;
  const a = ((model.rotateDeg ?? 0) * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
  const [ox, oy, oz] = model.offset ?? [0, 0, 0];
  return raw.map((r) => {
    const out = new Float32Array(r.positions.length);
    const min: P3 = [Infinity, Infinity, Infinity], max: P3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < r.positions.length; i += 3) {
      const X = r.positions[i] * s, Y = r.positions[i + 1] * s, Z = r.positions[i + 2] * s;
      const x = X * ca - Z * sa + ox, y = X * sa + Z * ca + oy, z = Y + oz;
      out[i] = x; out[i + 1] = y; out[i + 2] = z;
      if (x < min[0]) min[0] = x; if (y < min[1]) min[1] = y; if (z < min[2]) min[2] = z;
      if (x > max[0]) max[0] = x; if (y > max[1]) max[1] = y; if (z > max[2]) max[2] = z;
    }
    // An IFC object keeps the trade its type gives it; a glTF or OBJ object takes the model's.
    const trade = model.format === 'ifc' && r.trade && r.trade !== 'other' ? r.trade : model.trade;
    return { modelId: model.id, name: r.name, type: r.type, trade, positions: out, indices: r.indices, min, max };
  });
}

/* ------------------------------------------------------------------ clashes */

export interface ModelClash { key: string; routeId: string; circuitId: string | null; object: string; trade: RefTrade; floor: number; at: P3 }
/** Trades a run should not pass through. Architectural objects are left out: runs are meant to go through inside walls
 * and devices sit on them; the outside-wall check covers the walls that matter. */
const HARD: RefTrade[] = ['structural', 'mechanical', 'plumbing'];

/** Does the segment p-q pass through the box (grown by r)? Returns where it enters, or null. */
export function segmentHitsBox(p: P3, q: P3, min: P3, max: P3, r = 0): P3 | null {
  let t0 = 0, t1 = 1;
  for (let k = 0; k < 3; k++) {
    const d = q[k] - p[k], lo = min[k] - r, hi = max[k] + r;
    if (Math.abs(d) < 1e-9) { if (p[k] < lo || p[k] > hi) return null; continue; }
    let a = (lo - p[k]) / d, b = (hi - p[k]) / d;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 > t1) return null;
  }
  return [p[0] + (q[0] - p[0]) * t0, p[1] + (q[1] - p[1]) * t0, p[2] + (q[2] - p[2]) * t0];
}

/** Worked-out runs that pass through a structural, mechanical or plumbing object from an imported model, by the object's
 * box (a box is a little bigger than a round duct or a sloped pipe, so a hit means "check here", not a sure clash). */
export function modelClashes(routes: Route[], elevOf: (lvl: number) => number, meshes: PlacedMesh[], limit = 500): ModelClash[] {
  const hard = meshes.filter((m) => HARD.includes(m.trade));
  const out: ModelClash[] = [];
  for (const r of routes) {
    if (r.kind === 'whip') continue;
    const e = elevOf(r.floor);
    for (let k = 1; k < r.pts.length; k++) {
      const p: P3 = [r.pts[k - 1][0], r.pts[k - 1][1], r.pts[k - 1][2] + e], q: P3 = [r.pts[k][0], r.pts[k][1], r.pts[k][2] + e];
      for (const m of hard) {
        const at = segmentHitsBox(p, q, m.min, m.max, 0.05);
        if (!at) continue;
        const key = `model_clash:${r.id}:${m.modelId}:${m.name}`;
        if (out.some((c) => c.key === key)) continue;
        out.push({ key, routeId: r.id, circuitId: r.circuitId, object: m.name, trade: m.trade, floor: r.floor, at: [at[0], at[1], at[2] - e] });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}
