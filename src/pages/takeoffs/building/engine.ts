// The Building view's 3D engine: draws the floors, devices and runs, flies the camera, walks inside at eye level, and
// turns taps into picks, measurements, counts and notes. React owns the data and the panels; this owns the canvas.
// Big jobs stay fast: one instanced mesh per kind of device, one merged mesh for every run, and frames are drawn only
// when something moves.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { P3 } from '../plan/model';
import { colorOf, ftIn, roomAt, roomLabel, type BFloor, type BItem, type BRun, type BScene, type Layer } from './scene';

export type Tool = 'select' | 'measure' | 'count' | 'mark';
export type ColorMode = 'type' | 'status' | 'line';
export type Status = 'pending' | 'approved' | 'rejected';
export type FloorSel = number | 'all';
export type WallMode = 'ghost' | 'solid' | 'off';
export interface ViewState {
  status: Record<string, Status>;
  lineColor: Record<string, string>;
  colorMode: ColorMode;
  floor: FloorSel;
  layers: Record<Layer, boolean>;
  walls: WallMode;
  added: boolean;
  showRemoved: boolean;
  selected: string | null;
  /** Search results or one isolated line (item and run ids): everything else fades back. */
  only: Set<string> | null;
}
export interface Spot { floor: number; x: number; y: number; z: number }
export interface DimShape { id: string; floor: number; pts: P3[]; color: string; wire?: boolean }
export interface DotShape { id: string; floor: number; x: number; y: number; z: number; color: string }
export interface HoverInfo { x: number; y: number; item?: BItem; run?: BRun; door?: boolean; wire?: string }
export interface WalkInfo { walking: boolean; floor: number; zoom: number; where: string }
export interface Callbacks {
  select: (detId: string | null, itemId?: string) => void;
  hover: (h: HoverInfo | null) => void;
  measured: (floor: number, pts: P3[]) => void;
  count: (s: Spot) => void;
  mark: (s: Spot, itemId?: string) => void;
  /** A worked-out or suggested wire was tapped. */
  wire?: (routeId: string) => void;
  walk: (w: WalkInfo) => void;
  toast: (msg: string) => void;
}

const EYE = 5.5;
const DASH_FT = 1.3, GAP_FT = 0.9;
const BG = new THREE.Color('#0b1622');
const STATUS_COL: Record<Status, string> = { pending: '#ffb547', approved: '#5cff7a', rejected: '#ff5468' };
const SIZE: Partial<Record<string, [number, number, number]>> = {
  troffer: [2, 0.3, 4], receptacle: [1.2, 1.4, 1.2], gfci: [1.25, 1.45, 1.25], switch: [1, 1.4, 1], exit: [1.8, 1, 0.6],
  panel: [2.4, 3.8, 0.8], breaker: [2.2, 3.4, 0.7], junction: [1.3, 0.7, 1.3], pullbox: [1.4, 1.4, 1.4], fitting: [0.8, 0.8, 0.8],
  splice: [0.8, 0.8, 0.8], firealarm: [0.9, 1, 0.9], lowvolt: [0.9, 0.9, 0.9], existing: [0.8, 0.4, 0.8], demo: [0.8, 0.2, 0.8], groundrod: [0.35, 3, 0.35], lightningrod: [0.3, 2, 0.3],
};
const RADIUS: Record<Layer, number> = { existing: 0.1, signal: 0.1, devices: 0.1, boxes: 0.1, wires: 0.1, homeruns: 0.17 };
const ease = (x: number) => 1 - Math.pow(1 - x, 3);

function dotTexture(ring = false) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  if (ring) { g.strokeStyle = '#fff'; g.lineWidth = 6; g.beginPath(); g.arc(32, 32, 26, 0, Math.PI * 2); g.stroke(); }
  else {
    g.fillStyle = '#fff'; g.beginPath(); g.arc(32, 32, 26, 0, Math.PI * 2); g.fill();
    g.strokeStyle = 'rgba(0,0,0,.55)'; g.lineWidth = 5; g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** A small white-on-transparent glyph per device kind, drawn once per refresh and billboarded via THREE.Points
 * (always faces the camera, no per-instance rotation needed). Mirrors Plan2D's `Glyph` so a device reads the
 * same way in 3D as it does on the 2D sheet. Tinted per-instance by vertex color, same as the device box. */
function glyphTexture(kind: string) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  g.strokeStyle = '#fff'; g.fillStyle = '#fff'; g.lineWidth = 4; g.lineCap = 'round'; g.lineJoin = 'round';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const x = 32, y = 32;
  switch (kind) {
    case 'troffer':
      g.strokeRect(x - 18, y - 11, 36, 22);
      g.beginPath(); g.moveTo(x - 18, y - 11); g.lineTo(x + 18, y + 11); g.moveTo(x + 18, y - 11); g.lineTo(x - 18, y + 11); g.stroke();
      break;
    case 'receptacle': case 'gfci':
      g.beginPath(); g.arc(x, y, 19, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.moveTo(x - 7, y - 17); g.lineTo(x - 7, y + 17); g.moveTo(x + 7, y - 17); g.lineTo(x + 7, y + 17); g.stroke();
      if (kind === 'gfci') { g.font = 'bold 12px sans-serif'; g.fillText('GFI', x, y + 30); }
      break;
    case 'switch':
      g.font = 'bold 36px serif'; g.fillText('$', x, y + 2);
      break;
    case 'exit':
      g.strokeRect(x - 23, y - 11, 46, 22);
      g.font = 'bold 13px sans-serif'; g.fillText('EXIT', x, y + 1);
      break;
    case 'panel': case 'breaker':
      g.fillRect(x - 24, y - 9, 48, 18);
      break;
    case 'junction':
      g.beginPath(); g.arc(x, y, 17, 0, Math.PI * 2); g.stroke();
      g.font = 'bold 18px sans-serif'; g.fillText('J', x, y + 1);
      break;
    case 'pullbox':
      g.strokeRect(x - 14, y - 14, 28, 28);
      g.font = 'bold 11px sans-serif'; g.fillText('PB', x, y + 1);
      break;
    case 'fitting':
      g.beginPath(); g.moveTo(x, y - 13); g.lineTo(x + 13, y); g.lineTo(x, y + 13); g.lineTo(x - 13, y); g.closePath(); g.fill();
      break;
    case 'splice':
      g.beginPath(); g.arc(x, y, 9, 0, Math.PI * 2); g.fill();
      break;
    case 'groundrod':
      g.beginPath(); g.arc(x, y, 15, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.moveTo(x - 15, y); g.lineTo(x + 15, y); g.moveTo(x, y - 15); g.lineTo(x, y + 15); g.stroke();
      break;
    case 'lightningrod':
      g.beginPath(); g.moveTo(x, y - 18); g.lineTo(x + 15, y + 12); g.lineTo(x - 15, y + 12); g.closePath(); g.stroke();
      break;
    default:
      g.beginPath(); g.arc(x, y, 9, 0, Math.PI * 2); g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** A small pill-background text label, for a circuit/panel reference floating along a wire run. */
function textTexture(text: string) {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 64;
  const g = c.getContext('2d')!;
  g.font = 'bold 28px sans-serif';
  const bw = Math.min(c.width - 4, g.measureText(text).width + 28);
  const bx = (c.width - bw) / 2;
  g.fillStyle = 'rgba(11,22,34,.8)';
  if (g.roundRect) { g.beginPath(); g.roundRect(bx, 12, bw, 40, 10); g.fill(); } else g.fillRect(bx, 12, bw, 40);
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, c.width / 2, 33);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Appends a box (outer face, inner face, top cap, two end caps) from a to b into flat arrays, so every
 * wall on a floor still makes one merged mesh. Gives walls real thickness instead of a paper-thin plane. */
function pushWallBox(pos: number[], nor: number[], a: THREE.Vector3, b: THREE.Vector3, n: THREE.Vector3, H: number, thick: number) {
  const ht = thick / 2;
  const top = (p: THREE.Vector3) => p.clone().setY(p.y + H);
  const quad = (p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, p3: THREE.Vector3, normal: THREE.Vector3) => {
    for (const p of [p0, p1, p2, p0, p2, p3]) { pos.push(p.x, p.y, p.z); nor.push(normal.x, normal.y, normal.z); }
  };
  const outA = a.clone().addScaledVector(n, ht), outB = b.clone().addScaledVector(n, ht);
  const inA = a.clone().addScaledVector(n, -ht), inB = b.clone().addScaledVector(n, -ht);
  quad(outA, outB, top(outB), top(outA), n);
  quad(inB, inA, top(inA), top(inB), n.clone().negate());
  quad(top(inA), top(inB), top(outB), top(outA), new THREE.Vector3(0, 1, 0));
  const dir = b.clone().sub(a).normalize();
  quad(inA, outA, top(outA), top(inA), dir.clone().negate());
  quad(outB, inB, top(inB), top(outB), dir);
}

/** Appends a six-sided tube from a to b into flat arrays, so thousands of runs make one mesh. */
function pushTube(pos: number[], nor: number[], a: THREE.Vector3, b: THREE.Vector3, r: number) {
  const d = b.clone().sub(a);
  if (d.lengthSq() < 1e-6) return 0;
  d.normalize();
  const u = Math.abs(d.y) < 0.9 ? new THREE.Vector3(0, 1, 0).cross(d).normalize() : new THREE.Vector3(1, 0, 0).cross(d).normalize();
  const v = d.clone().cross(u).normalize();
  const N = 6;
  let tris = 0;
  for (let i = 0; i < N; i++) {
    const t0 = (i / N) * Math.PI * 2, t1 = ((i + 1) / N) * Math.PI * 2;
    const n0 = u.clone().multiplyScalar(Math.cos(t0)).addScaledVector(v, Math.sin(t0));
    const n1 = u.clone().multiplyScalar(Math.cos(t1)).addScaledVector(v, Math.sin(t1));
    const a0 = a.clone().addScaledVector(n0, r), a1 = a.clone().addScaledVector(n1, r), b0 = b.clone().addScaledVector(n0, r), b1 = b.clone().addScaledVector(n1, r);
    for (const [p, n] of [[a0, n0], [b0, n0], [b1, n1], [a0, n0], [b1, n1], [a1, n1]] as const) { pos.push(p.x, p.y, p.z); nor.push(n.x, n.y, n.z); }
    tris += 2;
  }
  return tris;
}

interface CalcRun { id: string; floor: number; pts: P3[]; color: string; width: number; dim?: boolean; dash?: boolean; label?: string }
interface FloorObj { f: BFloor; group: THREE.Group; slab: THREE.Mesh; slabMat: THREE.MeshBasicMaterial; edge: THREE.LineSegments; walls: THREE.Mesh | null; wallMat: THREE.MeshLambertMaterial; extras: THREE.Group; doors: { mesh: THREE.Mesh; x: number; y: number; dir: 'h' | 'v' }[] }

export class BuildingEngine {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(42, 1, 0.3, 6000);
  private controls: OrbitControls;
  private ro: ResizeObserver;
  private raf = 0;
  private dirty = true;
  private disposed = false;
  private host: HTMLElement;
  private cb: Callbacks;

  private data: BScene = { source: 'sample', floors: [], items: [], runs: [] };
  private cx = 0;
  private cy = 0;
  private floorObjs = new Map<number, FloorObj>();
  private floorRoot = new THREE.Group();
  private itemRoot = new THREE.Group();
  private kindMeshes: { mesh: THREE.InstancedMesh; items: BItem[] }[] = [];
  private runMesh: THREE.Mesh | null = null;
  private runTri: { start: number; run: BRun }[] = [];
  private tubeCache = new Map<string, { pos: Float32Array; nor: Float32Array }>();
  private pendingPts: THREE.Points;
  private selPts: THREE.Points;
  private selRuns = new THREE.Group();
  private addedRoot = new THREE.Group();
  /** Worked-out circuit runs (homeruns, branch runs, feeders) and model-check markers. */
  private calcRoot = new THREE.Group();
  private markRoot = new THREE.Group();
  private traceRoot = new THREE.Group();
  private wireMeshes: THREE.Mesh[] = [];
  private wireTris = 0;
  /** Close enough to read single devices: symbols, dots and circuit names show. From further away they'd only pile up. */
  private calcRuns: CalcRun[] = [];
  private near = false;
  private detailStale = true;
  private draftRoot = new THREE.Group();
  /** Models from other trades, one mesh per trade per model (positions already in building feet). */
  private refRoot = new THREE.Group();
  private stepRing: THREE.Mesh;
  private state: ViewState = { status: {}, lineColor: {}, colorMode: 'type', floor: 'all', layers: { existing: true, signal: true, devices: true, boxes: true, wires: true, homeruns: true }, walls: 'ghost', added: true, showRemoved: false, selected: null, only: null };
  private anchors = new Map<string, { el: HTMLElement; at: Spot; always?: boolean }>();

  tool: Tool = 'select';
  countColor = '#4cc9f0';
  markColor = '#5fe3ff';
  private draft: THREE.Vector3[] = [];
  private draftFloor: BFloor | null = null;
  private draftChip: HTMLDivElement;
  private hoverPt: { p: THREE.Vector3; snapped: boolean } | null = null;

  private fly: { p0: THREE.Vector3; t0: THREE.Vector3; p1: THREE.Vector3; t1: THREE.Vector3; s: number; ms: number; done?: () => void } | null = null;
  walking = false;
  private fp = { on: false, pos: new THREE.Vector3(), tpos: new THREE.Vector3(), yaw: 0, pitch: 0, tyaw: 0, tpitch: 0, keys: new Set<string>(), drag: null as [number, number] | null, zoom: 1, tzoom: 1, route: [] as THREE.Vector3[], nextFloor: null as number | null, ptrs: new Map<number, [number, number]>(), pinch: null as { d: number; z: number } | null, floor: 1 };
  private lastT = performance.now();
  private lastWhere = '';
  private lastZoom = 1;
  private pulseUntil = 0;
  private reduce = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  private ray = new THREE.Raycaster();
  private down: [number, number] | null = null;
  private moveQueued: PointerEvent | null = null;
  private listeners: [EventTarget, string, EventListener, AddEventListenerOptions?][] = [];

  constructor(host: HTMLElement, overlay: HTMLElement, cb: Callbacks) {
    this.host = host;
    this.cb = cb;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.domElement.className = 'bv-gl';
    host.appendChild(this.renderer.domElement);
    this.scene.background = BG;
    this.scene.fog = new THREE.FogExp2(BG.getHex(), 0.0022);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a9bb0, 2.3));
    const sun = new THREE.DirectionalLight(0xffffff, 0.9);
    sun.position.set(-80, 160, 60);
    this.scene.add(sun, this.floorRoot, this.itemRoot, this.addedRoot, this.calcRoot, this.markRoot, this.traceRoot, this.draftRoot, this.selRuns, this.refRoot);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.09;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.screenSpacePanning = false;
    this.controls.addEventListener('change', () => { this.dirty = true; });

    const pmat = new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, map: dotTexture(), color: STATUS_COL.pending, transparent: true, depthTest: false, alphaTest: 0.2 });
    this.pendingPts = new THREE.Points(new THREE.BufferGeometry(), pmat);
    this.pendingPts.renderOrder = 20;
    const smat = new THREE.PointsMaterial({ size: 30, sizeAttenuation: false, map: dotTexture(true), color: 0xffffff, transparent: true, depthTest: false });
    this.selPts = new THREE.Points(new THREE.BufferGeometry(), smat);
    this.selPts.renderOrder = 21;
    this.scene.add(this.pendingPts, this.selPts);

    this.stepRing = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.85, 40), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthTest: false, side: THREE.DoubleSide }));
    this.stepRing.rotation.x = -Math.PI / 2;
    this.stepRing.visible = false;
    this.stepRing.renderOrder = 22;
    this.scene.add(this.stepRing);

    this.draftChip = document.createElement('div');
    this.draftChip.className = 'bv-chip live';
    this.draftChip.hidden = true;
    overlay.appendChild(this.draftChip);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.resize();
    this.bindInput();
    this.raf = requestAnimationFrame(this.tick);
  }

  /* ------------------------------------------------------------------ data */
  private V(f: BFloor | undefined, x: number, y: number, z: number) { return new THREE.Vector3(x + (f?.dx ?? 0) - this.cx, (f?.elev ?? 0) + z, y + (f?.dy ?? 0) - this.cy); }
  private floor(lvl: number) { return this.data.floors.find((f) => f.lvl === lvl); }
  /** World point back to feet on a floor. */
  private feet(f: BFloor, p: THREE.Vector3): P3 { return [p.x + this.cx - (f.dx ?? 0), p.z + this.cy - (f.dy ?? 0), p.y - f.elev]; }

  setData(data: BScene) {
    const first = !this.data.floors.length;
    this.data = data;
    this.tubeCache.clear();
    this.cx = Math.max(...data.floors.map((f) => f.w), 10) / 2;
    this.cy = Math.max(...data.floors.map((f) => f.h), 10) / 2;
    this.buildFloors();
    this.refresh();
    const span = Math.max(this.cx, this.cy) * 2;
    this.controls.maxDistance = span * 4 + 200;
    this.controls.minDistance = 2;
    this.scene.fog = new THREE.FogExp2(BG.getHex(), Math.min(0.006, 0.5 / (span + 60)));
    if (first) { this.camera.position.set(-span * 0.4, span * 2.2, span * 1.2); this.controls.target.set(0, 0, 0); this.earth(1800); }
  }

  setTexture(lvl: number, canvas: HTMLCanvasElement | null) {
    const o = this.floorObjs.get(lvl);
    if (!o || !canvas) return;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    o.slabMat.map?.dispose();
    o.slabMat.map = tex;
    o.slabMat.needsUpdate = true;
    this.paintFloors();
    this.paintFloors();
  }

  private disposeGroup(g: THREE.Object3D) {
    g.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.geometry) m.geometry.dispose();
      const mat = m.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((x) => x.dispose()); else if (mat) { (mat as THREE.MeshBasicMaterial).map?.dispose?.(); mat.dispose(); }
    });
  }

  private buildFloors() {
    const keep = new Map<number, THREE.Texture | null>();
    this.floorObjs.forEach((o, lvl) => { keep.set(lvl, o.slabMat.map); o.slabMat.map = null; });
    this.disposeGroup(this.floorRoot);
    this.floorRoot.clear();
    this.floorObjs.clear();
    for (const f of this.data.floors) {
      const group = new THREE.Group();
      const slabMat = new THREE.MeshBasicMaterial({ color: 0x15283a, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false });
      const tex = keep.get(f.lvl);
      if (tex) { slabMat.map = tex; slabMat.color.set(0xffffff); }
      // A sheet with two floors on it is cut to this floor's plan.
      const c = f.clip ?? { x0: 0, y0: 0, x1: f.w, y1: f.h };
      const cw = c.x1 - c.x0, ch = c.y1 - c.y0, mx = (c.x0 + c.x1) / 2, my0 = (c.y0 + c.y1) / 2;
      const plane = new THREE.PlaneGeometry(cw, ch);
      const uv = plane.attributes.uv as THREE.BufferAttribute;
      for (let i = 0; i < uv.count; i++) uv.setXY(i, (c.x0 + uv.getX(i) * cw) / f.w, 1 - (c.y1 - uv.getY(i) * ch) / f.h);
      const slab = new THREE.Mesh(plane, slabMat);
      slab.rotation.x = -Math.PI / 2;
      slab.position.copy(this.V(f, mx, my0, 0));
      slab.userData = { floor: f };
      slab.renderOrder = -1;
      const eg = new THREE.EdgesGeometry(new THREE.BoxGeometry(cw, 0.01, ch));
      const edge = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: 0x5fe3ff, transparent: true, opacity: 0.55 }));
      edge.position.copy(this.V(f, mx, my0, 0));
      group.add(slab, edge);
      const extras = new THREE.Group();
      // Rooms: walkways glow so the way through each floor reads at a glance.
      for (const r of f.rooms) {
        if (!r.walkway || r.approx) continue;
        const m = new THREE.Mesh(new THREE.PlaneGeometry(r.w - 0.6, r.h - 0.6), new THREE.MeshBasicMaterial({ color: 0x5fe3ff, transparent: true, opacity: 0.13, depthWrite: false }));
        m.rotation.x = -Math.PI / 2;
        m.position.copy(this.V(f, r.x + r.w / 2, r.y + r.h / 2, 0.04));
        extras.add(m);
      }
      if (f.rooms.length) {
        const pts: THREE.Vector3[] = [];
        for (const r of f.rooms) {
          if (r.approx) continue; // only its name is known, not where its walls are
          const c = [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]];
          c.forEach((p, i) => { const q = c[(i + 1) % 4]; pts.push(this.V(f, p[0], p[1], 0.03), this.V(f, q[0], q[1], 0.03)); });
        }
        extras.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0x8fb3c9, transparent: true, opacity: 0.35 })));
      }
      // Walls: one merged mesh per floor, with real thickness. Ghost mode (default) keeps them see-through so
      // devices behind them still show; solid mode reads like an actual finished building from the fly-over.
      const wallMat = new THREE.MeshLambertMaterial({ color: 0x9fc6e0, transparent: true, opacity: 0.16, depthWrite: false, side: THREE.DoubleSide });
      let walls: THREE.Mesh | null = null;
      if (f.walls.length) {
        const pos: number[] = [], nor: number[] = [];
        const H = f.ceiling + 1;
        for (const w of f.walls) {
          const a = this.V(f, w.a[0], w.a[1], 0), b = this.V(f, w.b[0], w.b[1], 0);
          const n = new THREE.Vector3(b.z - a.z, 0, a.x - b.x).normalize();
          const thick = w.exterior ? 0.7 : 0.4;
          pushWallBox(pos, nor, a, b, n, H, thick);
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
        walls = new THREE.Mesh(g, wallMat);
        walls.userData = { floor: f, wall: true };
        const top: THREE.Vector3[] = [];
        for (const w of f.walls) top.push(this.V(f, w.a[0], w.a[1], H), this.V(f, w.b[0], w.b[1], H), this.V(f, w.a[0], w.a[1], 0.02), this.V(f, w.b[0], w.b[1], 0.02));
        extras.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(top), new THREE.LineBasicMaterial({ color: 0x9fd8ff, transparent: true, opacity: 0.8 })));
        group.add(walls);
      }
      const doors: FloorObj['doors'] = [];
      for (const d of f.doors) {
        const g = new THREE.PlaneGeometry(d.w, 7.2);
        const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: d.exterior ? 0x5cff7a : 0x5fe3ff, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false }));
        m.position.copy(this.V(f, d.x, d.y, 3.6));
        if (d.dir === 'v') m.rotation.y = Math.PI / 2;
        m.userData = { floor: f, door: d };
        group.add(m);
        doors.push({ mesh: m, x: d.x, y: d.y, dir: d.dir });
      }
      // Stairs up to the next floor: steps you can see from the fly-over and climb when you walk.
      const up = f.stairs && this.data.floors.find((x) => x.lvl === f.lvl + 1);
      if (f.stairs && up) {
        const s = f.stairs, n = 22, rise = up.elev - f.elev, run = (s.x1 - s.x0) / n, wd = s.y1 - s.y0, my = (s.y0 + s.y1) / 2;
        const g = new THREE.BoxGeometry(run, rise / n, wd);
        const fill = new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.2, depthWrite: false });
        const eg = new THREE.EdgesGeometry(g), em = new THREE.LineBasicMaterial({ color: 0xffe7a8, transparent: true, opacity: 0.7 });
        for (let i = 0; i < n; i++) {
          const m = new THREE.Mesh(g, fill);
          m.position.copy(this.V(f, s.x0 + (i + 0.5) * run, my, (i + 0.5) * (rise / n)));
          m.add(new THREE.LineSegments(eg, em));
          group.add(m);
        }
        const rail = (y: number) => new THREE.Line(new THREE.BufferGeometry().setFromPoints([this.V(f, s.x0 - 1, y, 3), this.V(f, s.x0, y, 3), this.V(f, s.x1, y, rise + 3), this.V(f, s.x1 + 1, y, rise + 3)]), em);
        group.add(rail(s.y0), rail(s.y1));
      }
      group.add(extras);
      this.floorRoot.add(group);
      this.floorObjs.set(f.lvl, { f, group, slab, slabMat, edge, walls, wallMat, extras, doors });
    }
    this.paintFloors();
  }

  setState(s: Partial<ViewState>) {
    const prevSel = this.state.selected, prevFloor = this.state.floor;
    this.state = { ...this.state, ...s };
    if (s.selected !== undefined && s.selected !== prevSel) this.pulseUntil = performance.now() + 2600;
    if (s.floor !== undefined && s.floor !== prevFloor) this.paintFloors();
    this.refresh();
  }
  getState() { return this.state; }

  /** Shows models from other trades: each mesh's triangles are in building feet (x across, y down the sheet, z up).
   * Meshes of one trade in one model are merged into one draw call. */
  setRefModels(meshes: { modelId: string; trade: string; color: string; positions: Float32Array; indices: Uint32Array }[], shown: Record<string, boolean>) {
    this.disposeGroup(this.refRoot);
    this.refRoot.clear();
    const groups = new Map<string, typeof meshes>();
    for (const m of meshes) { const k = `${m.modelId}|${m.trade}`; groups.set(k, [...(groups.get(k) ?? []), m]); }
    for (const [k, list] of groups) {
      const nPos = list.reduce((a, m) => a + m.positions.length, 0), nIdx = list.reduce((a, m) => a + m.indices.length, 0);
      const pos = new Float32Array(nPos), idx = new Uint32Array(nIdx);
      let pv = 0, pi = 0;
      for (const m of list) {
        const base = pv / 3;
        for (let i = 0; i < m.positions.length; i += 3) { pos[pv++] = m.positions[i] - this.cx; pos[pv++] = m.positions[i + 2]; pos[pv++] = m.positions[i + 1] - this.cy; }
        for (let i = 0; i < m.indices.length; i++) idx[pi++] = m.indices[i] + base;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.computeVertexNormals();
      const mesh = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color: list[0].color, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false }));
      mesh.userData.trade = list[0].trade;
      mesh.name = k;
      mesh.visible = shown[list[0].trade] !== false;
      this.refRoot.add(mesh);
    }
    this.dirty = true;
  }
  /** Turns the layer of one trade on or off. */
  showTrades(shown: Record<string, boolean>) {
    this.refRoot.children.forEach((c) => { c.visible = shown[c.userData.trade as string] !== false; });
    this.dirty = true;
  }

  private floorOn(lvl: number) {
    if (this.walking) return lvl === this.fp.floor || this.state.floor === 'all';
    return this.state.floor === 'all' || this.state.floor === lvl;
  }
  private floorShown(lvl: number) {
    // Floors above the picked one get out of the way, like lifting the roof off.
    if (this.state.floor === 'all') return true;
    const sel = this.walking ? this.fp.floor : this.state.floor;
    return lvl <= sel;
  }

  private paintFloors() {
    this.floorObjs.forEach((o, lvl) => {
      const on = this.floorOn(lvl), shown = this.floorShown(lvl);
      o.group.visible = shown;
      const many = this.state.floor === 'all' && this.data.floors.length > 1;
      // The whole building reads as a model; the sheet's print comes up when one floor is picked.
      if (o.slabMat.map) o.slabMat.color.set(many ? 0x1d3347 : 0xa9bccb);
      o.slabMat.opacity = on ? (many ? 0.5 : o.slabMat.map ? 0.92 : 0.85) : 0.1;
      (o.edge.material as THREE.LineBasicMaterial).opacity = on ? 0.6 : 0.2;
      const solid = this.state.walls === 'solid';
      o.wallMat.color.set(solid ? 0xcbd5e1 : 0x9fc6e0);
      o.wallMat.transparent = !solid;
      o.wallMat.depthWrite = solid;
      o.wallMat.opacity = solid ? (on ? 1 : 0.35) : on ? (this.walking ? 0.3 : 0.28) : 0.05;
      o.wallMat.needsUpdate = true;
      const wallsOn = this.state.walls !== 'off';
      if (o.walls) o.walls.visible = wallsOn;
      o.extras.visible = on;
      o.doors.forEach((d) => (d.mesh.visible = on && wallsOn));
    });
    this.calcRoot.children.forEach((c) => { const f = c.userData.floor as number | undefined; if (f !== undefined) c.visible = this.floorOn(f); });
    this.detailStale = true;
    for (const root of [this.addedRoot, this.markRoot, this.traceRoot]) root.children.forEach((c) => { const f = c.userData.floor as number | undefined; if (f !== undefined) c.visible = this.floorShown(f); });
    this.dirty = true;
  }

  private visibleItem(detId: string | null, layer: Layer, floor: number) {
    if (!this.state.layers[layer] || !this.floorOn(floor)) return false;
    const st = detId ? this.state.status[detId] : 'approved';
    if (st === 'rejected' && !this.state.showRemoved) return false;
    return true;
  }
  private colorFor(id: string, detId: string | null, kind: BItem['kind'], layer: Layer, floor: number, out: THREE.Color) {
    const st: Status = (detId && this.state.status[detId]) || 'approved';
    if (this.state.colorMode === 'status') out.set(STATUS_COL[st]);
    else if (this.state.colorMode === 'line') out.set((detId && this.state.lineColor[detId]) || '#94a3b8');
    else out.set(colorOf(kind, layer));
    if (st === 'rejected' && this.state.colorMode !== 'status') out.lerp(new THREE.Color('#ff5468'), 0.35).multiplyScalar(0.45);
    const faded = !this.floorOn(floor) || (this.state.only && !this.state.only.has(id));
    if (faded) out.lerp(BG, 0.82);
    return out;
  }

  /** Recolors and re-places everything for the current state. Cheap enough to run on every review action. */
  refresh() {
    this.disposeGroup(this.itemRoot);
    this.itemRoot.clear();
    this.kindMeshes = [];
    const byKind = new Map<string, BItem[]>();
    for (const it of this.data.items) { if (!byKind.has(it.kind)) byKind.set(it.kind, []); byKind.get(it.kind)!.push(it); }
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), c = new THREE.Color();
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    const pend: number[] = [], sel: number[] = [];
    byKind.forEach((items, kind) => {
      // Drawn larger than life from above so they can be found; close to real size when walking among them.
      const life = this.walking && !['troffer', 'exit', 'panel'].includes(kind) ? 0.4 : 1;
      const [w, h, d] = (SIZE[kind] ?? [0.7, 0.7, 0.7]).map((n) => n * life);
      const geo = new THREE.BoxGeometry(w, h, d);
      const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.1 });
      const mesh = new THREE.InstancedMesh(geo, mat, items.length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      const iconPos: number[] = [], iconCol: number[] = [];
      items.forEach((it, i) => {
        const f = this.floor(it.floor);
        if (!f || !this.visibleItem(it.detId, it.layer, it.floor)) { mesh.setMatrixAt(i, zero); mesh.setColorAt(i, c.set(0)); return; }
        const p = this.V(f, it.x, it.y, it.z);
        const big = this.state.selected && it.detId === this.state.selected ? 1.35 : 1;
        m4.compose(p, q, sc.set(big, big, big));
        mesh.setMatrixAt(i, m4);
        const tint = this.colorFor(it.id, it.detId, it.kind, it.layer, it.floor, c);
        mesh.setColorAt(i, tint);
        iconPos.push(p.x, p.y + (h / 2) * big + 0.12, p.z);
        iconCol.push(tint.r, tint.g, tint.b);
        const st = it.detId ? this.state.status[it.detId] : undefined;
        if (st === 'pending' && this.floorOn(it.floor) && (!this.state.only || this.state.only.has(it.id))) pend.push(p.x, p.y + h / 2 + 0.55, p.z);
        if (this.state.selected && it.detId === this.state.selected) sel.push(p.x, p.y, p.z);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      // Billboarded glyph per device, same shape language as the 2D plan, so a device reads at a glance in 3D too.
      if (iconPos.length) {
        const ig = new THREE.BufferGeometry();
        ig.setAttribute('position', new THREE.Float32BufferAttribute(iconPos, 3));
        ig.setAttribute('color', new THREE.Float32BufferAttribute(iconCol, 3));
        const im = new THREE.PointsMaterial({ size: 22, sizeAttenuation: false, map: glyphTexture(kind), vertexColors: true, transparent: true, depthTest: false, alphaTest: 0.08 });
        const ipts = new THREE.Points(ig, im);
        ipts.renderOrder = 2;
        ipts.userData = { glyph: true };
        this.itemRoot.add(ipts);
      }
      mesh.computeBoundingSphere();
      mesh.userData = { items };
      this.itemRoot.add(mesh);
      this.kindMeshes.push({ mesh, items });
    });

    // All runs as one mesh, with a triangle-to-run index for picking. Each run's tube is built once and reused.
    this.runTri = [];
    let tri = 0, verts = 0;
    this.selRuns.children.forEach((o) => this.disposeGroup(o));
    this.selRuns.clear();
    const parts: { g: { pos: Float32Array; nor: Float32Array }; c: [number, number, number] }[] = [];
    for (const r of this.data.runs) {
      const f = this.floor(r.floor);
      if (!f || !this.visibleItem(r.detId, r.layer, r.floor)) continue;
      this.colorFor(r.id, r.detId, r.kind, r.layer, r.floor, c);
      const isSel = !!this.state.selected && r.detId === this.state.selected;
      const key = `${r.id}|${isSel ? 1 : 0}`;
      let g = this.tubeCache.get(key);
      if (!g) {
        const pos: number[] = [], nor: number[] = [];
        const rad = RADIUS[r.layer] * (isSel ? 1.8 : 1);
        for (let i = 1; i < r.pts.length; i++) pushTube(pos, nor, this.V(f, ...r.pts[i - 1]), this.V(f, ...r.pts[i]), rad);
        g = { pos: new Float32Array(pos), nor: new Float32Array(nor) };
        this.tubeCache.set(key, g);
      }
      if (isSel) for (let i = 1; i < r.pts.length && i < 400; i++) { const a = r.pts[i - 1], b2 = r.pts[i]; const m = this.V(f, (a[0] + b2[0]) / 2, (a[1] + b2[1]) / 2, (a[2] + b2[2]) / 2); sel.push(m.x, m.y, m.z); }
      this.runTri.push({ start: tri, run: r });
      tri += g.pos.length / 9;
      verts += g.pos.length / 3;
      parts.push({ g, c: [c.r, c.g, c.b] });
    }
    const pos = new Float32Array(verts * 3), nor = new Float32Array(verts * 3), col = new Float32Array(verts * 3);
    let o = 0;
    for (const { g, c: cc } of parts) {
      pos.set(g.pos, o); nor.set(g.nor, o);
      for (let k = 0; k < g.pos.length; k += 3) { col[o + k] = cc[0]; col[o + k + 1] = cc[1]; col[o + k + 2] = cc[2]; }
      o += g.pos.length;
    }
    if (this.runMesh) { this.runMesh.geometry.dispose(); (this.runMesh.material as THREE.Material).dispose(); this.scene.remove(this.runMesh); this.runMesh = null; }
    if (pos.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      this.runMesh = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ vertexColors: true, emissive: 0xffffff, emissiveIntensity: 0.08 }));
      this.runMesh.userData = { runs: true };
      this.scene.add(this.runMesh);
    }
    this.pendingPts.geometry.dispose();
    this.pendingPts.geometry = new THREE.BufferGeometry();
    this.pendingPts.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pend, 3));
    this.selPts.geometry.dispose();
    this.selPts.geometry = new THREE.BufferGeometry();
    this.selPts.geometry.setAttribute('position', new THREE.Float32BufferAttribute(sel, 3));
    this.addedRoot.visible = this.state.added;
    this.detailStale = true;
    this.dirty = true;
  }

  /** Shows or hides the small print as the camera comes closer or moves away. */
  private setDetail() {
    const ft = this.camera.position.distanceTo(this.controls.target) * 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const px = (this.host.clientHeight || 700) / Math.max(ft, 1);
    const near = this.walking || px > (this.near ? 11 : 13);
    if (near === this.near && !this.detailStale) return;
    this.near = near; this.detailStale = false;
    // With one circuit picked out, only its own line matters.
    const small = near && !this.traceRoot.children.length;
    this.itemRoot.children.forEach((c) => { if (c.userData.glyph) c.visible = small && !this.walking; });
    this.pendingPts.visible = small;
    // Walking, a dot is as big as the thing it marks, so the ones rooms away don't crowd the view.
    const pm = this.pendingPts.material as THREE.PointsMaterial;
    if (pm.sizeAttenuation !== this.walking) { pm.sizeAttenuation = this.walking; pm.size = this.walking ? 0.22 : 7; pm.needsUpdate = true; }
    this.dimCalc();
  }

  /** What reviewers added: dimensions and wire runs as bright tubes, counts as colored markers, note stems. */
  setAdded(dims: DimShape[], dots: DotShape[], notes: DotShape[]) {
    this.disposeGroup(this.addedRoot);
    this.addedRoot.clear();
    for (const d of dims) {
      const f = this.floor(d.floor);
      if (!f || d.pts.length < 2) continue;
      const g = new THREE.Group();
      g.userData = { floor: d.floor };
      const pos: number[] = [], nor: number[] = [];
      const pts = d.pts.map((p) => this.V(f, ...p));
      for (let i = 1; i < pts.length; i++) pushTube(pos, nor, pts[i - 1], pts[i], d.wire ? 0.12 : 0.08);
      // End ticks, like a dimension line on a drawing.
      for (const p of [pts[0], pts[pts.length - 1]]) pushTube(pos, nor, p.clone().setY(p.y - 0.7), p.clone().setY(p.y + 0.7), 0.06);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: d.color, depthTest: false, transparent: true, opacity: 0.95 }));
      m.renderOrder = 15;
      const dots = new THREE.Points(new THREE.BufferGeometry().setFromPoints(pts), new THREE.PointsMaterial({ size: 10, sizeAttenuation: false, map: dotTexture(), color: d.color, transparent: true, depthTest: false, alphaTest: 0.2 }));
      dots.renderOrder = 16;
      g.add(m, dots);
      this.addedRoot.add(g);
      g.userData = { floor: d.floor };
    }
    const geo = new THREE.OctahedronGeometry(0.7);
    const byColor = new Map<string, THREE.Vector3[]>();
    for (const d of dots) {
      const f = this.floor(d.floor);
      if (!f) continue;
      const m = new THREE.Mesh(geo.clone(), new THREE.MeshLambertMaterial({ color: d.color, emissive: new THREE.Color(d.color), emissiveIntensity: 0.4 }));
      m.position.copy(this.V(f, d.x, d.y, d.z));
      m.userData = { floor: d.floor };
      this.addedRoot.add(m);
      const key = `${d.color}|${d.floor}`;
      if (!byColor.has(key)) byColor.set(key, []);
      byColor.get(key)!.push(m.position.clone());
    }
    byColor.forEach((pts, key) => {
      const [color, fl] = key.split('|');
      const dots = new THREE.Points(new THREE.BufferGeometry().setFromPoints(pts), new THREE.PointsMaterial({ size: 13, sizeAttenuation: false, map: dotTexture(), color, transparent: true, depthTest: false, alphaTest: 0.2 }));
      dots.renderOrder = 16;
      dots.userData = { floor: +fl };
      this.addedRoot.add(dots);
    });
    for (const n of notes) {
      const f = this.floor(n.floor);
      if (!f) continue;
      const a = this.V(f, n.x, n.y, n.z);
      const stem = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, a.clone().setY(a.y + 2.4)]), new THREE.LineBasicMaterial({ color: n.color, depthTest: false }));
      stem.renderOrder = 17;
      stem.userData = { floor: n.floor };
      const dot = new THREE.Points(new THREE.BufferGeometry().setFromPoints([a]), new THREE.PointsMaterial({ size: 9, sizeAttenuation: false, map: dotTexture(), color: n.color, transparent: true, depthTest: false, alphaTest: 0.2 }));
      dot.renderOrder = 17;
      dot.userData = { floor: n.floor };
      this.addedRoot.add(stem, dot);
    }
    geo.dispose();
    this.addedRoot.visible = this.state.added;
    this.paintFloors();
  }

  /** HTML labels pinned to a point in the model (dimension tags, note pins, room names). They keep a crisp size. */
  anchor(key: string, el: HTMLElement | null, at?: Spot, always = false) {
    if (!el || !at) { this.anchors.delete(key); return; }
    // The spot, not its place in the model: labels can arrive before the building does, or stay while it changes.
    this.anchors.set(key, { el, at, always });
    this.dirty = true;
  }
  private placeAnchors() {
    const w = this.host.clientWidth, h = this.host.clientHeight, v = new THREE.Vector3();
    const taken: [number, number, number, number][] = [];
    this.anchors.forEach((a, key) => {
      const f = this.floor(a.at.floor);
      const show = a.always || ((!f || (this.floorOn(f.lvl) && this.floorShown(f.lvl))) && this.state.added);
      v.copy(this.V(f, a.at.x, a.at.y, a.at.z)).project(this.camera);
      let off = !show || v.z > 1 || v.z < -1 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1;
      // Two room names never print over each other: the first one stays, the other shows once there is room for it.
      if (!off && key.startsWith('room-')) {
        const x = ((v.x + 1) / 2) * w, y = ((1 - v.y) / 2) * h, hw = (a.el.textContent?.length ?? 12) * 3.4 + 6;
        if (taken.some((t) => x - hw < t[2] && x + hw > t[0] && y - 10 < t[3] && y + 10 > t[1])) off = true;
        else taken.push([x - hw, y - 10, x + hw, y + 10]);
      }
      a.el.style.visibility = off ? 'hidden' : 'visible';
      if (!off) a.el.style.transform = `translate(${(((v.x + 1) / 2) * w).toFixed(1)}px, ${(((1 - v.y) / 2) * h).toFixed(1)}px)`;
    });
    if (this.draft.length && this.tool === 'measure') {
      const last = this.hoverPt?.p ?? this.draft[this.draft.length - 1];
      v.copy(last).project(this.camera);
      this.draftChip.hidden = false;
      this.draftChip.style.transform = `translate(${(((v.x + 1) / 2) * w).toFixed(1)}px, ${(((1 - v.y) / 2) * h).toFixed(1)}px)`;
    } else this.draftChip.hidden = true;
  }

  /* ------------------------------------------------------------------ camera */
  private flyTo(p: THREE.Vector3, t: THREE.Vector3, ms = 900, done?: () => void) {
    this.fly = { p0: this.camera.position.clone(), t0: this.controls.target.clone(), p1: p, t1: t, s: performance.now(), ms: this.reduce ? 1 : ms, done };
    this.dirty = true;
  }
  private span() {
    const fs = this.data.floors.filter((f) => this.state.floor === 'all' || f.lvl === this.state.floor);
    let w = Math.max(...fs.map((f) => f.w), 20), h = Math.max(...fs.map((f) => f.h), 20);
    const top = Math.max(...fs.map((f) => f.elev + f.ceiling), 10), bot = Math.min(...fs.map((f) => f.elev), 0);
    // On a drawing sheet the building is only part of the paper: look at its walls, not at the margins and title block.
    const at = new THREE.Vector3(0, 0, 0);
    if (this.data.source !== 'sample' && fs.length && fs.every((f) => f.walls.length)) {
      const box = new THREE.Box3();
      for (const f of fs) for (const s of f.walls) box.expandByPoint(this.V(f, s.a[0], s.a[1], 0)).expandByPoint(this.V(f, s.b[0], s.b[1], 0));
      const size = box.getSize(new THREE.Vector3());
      w = Math.max(size.x, 20); h = Math.max(size.z, 20);
      box.getCenter(at).setY(0);
    }
    return { w, h, mid: (top + bot) / 2, base: bot, at };
  }
  /** The fly-over: the whole building (or the picked floor) from above at an angle. */
  earth(ms = 1100) {
    if (this.walking) this.leaveWalk(false);
    const { w, h, mid, at } = this.span();
    const vt = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const r = Math.hypot(w, h) / 2;
    const d = (r / (vt * Math.min(1, this.camera.aspect))) * 1.18 + 8;
    const dir = new THREE.Vector3(-0.42, 0.72, 0.56).normalize();
    this.flyTo(new THREE.Vector3(at.x, mid, at.z).addScaledVector(dir, d), new THREE.Vector3(at.x, mid * 0.6, at.z), ms);
  }
  top() {
    if (this.walking) this.leaveWalk(false);
    const { w, h, base, at } = this.span();
    const vt = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    // Room at the top and bottom for the buttons that lie over the view.
    const d = Math.max((w / 2 / (vt * this.camera.aspect)) * 1.1, (h / 2 / vt) * 1.4);
    const lvl = this.state.floor === 'all' ? null : this.floor(this.state.floor);
    const y = lvl ? lvl.elev : base;
    this.flyTo(new THREE.Vector3(at.x, y + d, at.z + 0.01), new THREE.Vector3(at.x, y, at.z));
  }
  private boundsOf(detId: string | null, itemId?: string) {
    const box = new THREE.Box3();
    for (const it of this.data.items) {
      if (itemId ? it.id !== itemId : it.detId !== detId) continue;
      const f = this.floor(it.floor);
      if (f) box.expandByPoint(this.V(f, it.x, it.y, it.z));
    }
    if (!itemId) for (const r of this.data.runs) {
      if (r.detId !== detId) continue;
      const f = this.floor(r.floor);
      if (f) r.pts.forEach((p) => box.expandByPoint(this.V(f, ...p)));
    }
    return box.isEmpty() ? null : box;
  }
  floorOfDet(detId: string) { return this.data.items.find((i) => i.detId === detId)?.floor ?? this.data.runs.find((r) => r.detId === detId)?.floor ?? null; }
  /** Flies to a review line (or one spot of it). Walking, it walks there and turns to face it. */
  focus(detId: string | null, itemId?: string) {
    const box = this.boundsOf(detId, itemId);
    if (!box) return false;
    const c = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3()).length();
    if (this.fp.on) {
      const lvl = this.data.items.find((i) => (itemId ? i.id === itemId : i.detId === detId))?.floor ?? this.data.runs.find((r) => r.detId === detId)?.floor ?? this.fp.floor;
      const f = this.floor(lvl)!;
      if (lvl !== this.fp.floor) { this.fp.floor = lvl; this.paintFloors(); this.refresh(); }
      const back = this.fp.pos.clone().sub(c).setY(0);
      const L = Math.min(Math.max(6, size * 0.6), 14);
      if (back.lengthSq() < 0.01) back.set(0, 0, 1);
      const p = c.clone().addScaledVector(back.normalize(), L).setY(f.elev + EYE);
      this.goTo(p, c);
      return true;
    }
    const dir = this.camera.position.clone().sub(this.controls.target);
    dir.y = Math.max(dir.y, dir.length() * 0.45);
    dir.normalize();
    const dist = Math.min(220, Math.max(22, size * 1.4));
    this.flyTo(c.clone().addScaledVector(dir, dist), c);
    return true;
  }
  /** Goes to a room: flies over it, or walking, steps inside it (on its own floor) and looks across. */
  goRoom(lvl: number, r: { x: number; y: number; w: number; h: number }) {
    const f = this.floor(lvl);
    if (!f) return;
    const x = r.x + r.w / 2, y = r.y + r.h / 2;
    if (this.fp.on) {
      if (lvl !== this.fp.floor) { this.fp.floor = lvl; this.paintFloors(); this.refresh(); }
      // Stand near one end of the room and face the other, so it is seen whole.
      const back = Math.max(0, Math.max(r.w, r.h) / 2 - 2.5);
      const [sx, sy] = r.w >= r.h ? [x - Math.min(back, 12), y] : [x, y + Math.min(back, 12)];
      this.goTo(this.V(f, sx, sy, EYE), back > 1 ? this.V(f, x, y, EYE) : undefined);
      this.emitWalk();
      return;
    }
    const c = this.V(f, x, y, f.ceiling / 3);
    const dir = this.camera.position.clone().sub(this.controls.target);
    dir.y = Math.max(dir.y, dir.length() * 0.75);
    this.flyTo(c.clone().addScaledVector(dir.normalize(), Math.min(160, Math.max(30, Math.hypot(r.w, r.h) * 1.7))), c);
  }
  /** `covered`: how many pixels on the right a panel takes, so the spot lands in the part that can be seen. */
  focusSpot(s: Spot, dist = 26, covered = 0) {
    const f = this.floor(s.floor);
    if (!f) return;
    const c = this.V(f, s.x, s.y, s.z);
    if (this.fp.on) {
      if (s.floor !== this.fp.floor) { this.fp.floor = s.floor; this.paintFloors(); this.refresh(); }
      const back = this.fp.pos.clone().sub(c).setY(0);
      if (back.lengthSq() < 0.01) back.set(0, 0, 1);
      this.goTo(c.clone().addScaledVector(back.normalize(), 8).setY(f.elev + EYE), c);
      return;
    }
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (covered) {
      const side = new THREE.Vector3(dir.z, 0, -dir.x);
      const px = (2 * dist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) / (this.renderer.domElement.clientHeight || 700);
      if (side.lengthSq() > 1e-6) c.addScaledVector(side.normalize(), (covered / 2) * px);
    }
    this.flyTo(c.clone().addScaledVector(dir, dist), c);
  }

  /* ------------------------------------------------------------------ walking */
  private yawOf(d: THREE.Vector3) { return Math.atan2(-d.x, -d.z); }
  private nearYaw(y: number) { while (y - this.fp.yaw > Math.PI) y -= Math.PI * 2; while (y - this.fp.yaw < -Math.PI) y += Math.PI * 2; return y; }
  private fpDir() { const { yaw, pitch } = this.fp; return new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)); }
  private goTo(p: THREE.Vector3, face?: THREE.Vector3) {
    this.fp.route.length = 0; this.fp.nextFloor = null;
    this.fp.tpos.copy(p);
    if (face) this.faceTo(face, p);
    this.dirty = true;
  }
  private faceTo(pt: THREE.Vector3, from = this.fp.pos) {
    const d = pt.clone().sub(from);
    this.fp.tyaw = this.nearYaw(this.yawOf(d));
    this.fp.tpitch = Math.max(-1.2, Math.min(1.2, Math.atan2(d.y, Math.hypot(d.x, d.z))));
  }
  /** In through the front door at eye level (or next to the selected item). */
  enterWalk(lvl?: number) {
    if (this.walking) return;
    const sel = this.state.selected ? this.data.items.find((i) => i.detId === this.state.selected) : undefined;
    const floor = this.floor(lvl ?? sel?.floor ?? (this.state.floor === 'all' ? Math.min(...this.data.floors.filter((f) => f.lvl >= 1).map((f) => f.lvl), this.data.floors[0]?.lvl ?? 1) : this.state.floor)) ?? this.data.floors[0];
    if (!floor) return;
    this.walking = true;
    this.fp.floor = floor.lvl;
    this.setCalcRuns(this.calcRuns);
    if (!floor.walls.length) this.cb.toast('No wall lines on this sheet to stand up, so you walk on the plan itself. Tap the floor to move.');
    this.controls.enabled = false;
    this.scene.fog = new THREE.FogExp2(BG.getHex(), 0.0045);
    this.paintFloors();
    this.refresh();
    let start: THREE.Vector3, look: THREE.Vector3;
    // A drawing's outside doors can only be guessed at, so a walk starts in a room read off the sheet: the biggest
    // corridor, else the biggest room. The sample building has real doors, and starts at the front one.
    const sized = this.data.source === 'sample' ? [] : floor.rooms.filter((r) => !r.approx);
    const room = sized.sort((a, b) => Number(!!b.walkway) - Number(!!a.walkway) || b.w * b.h - a.w * a.h)[0];
    const ext = room ? undefined : floor.doors.find((d) => d.exterior && d.dir === 'h') ?? floor.doors.find((d) => d.exterior);
    if (sel && sel.floor === floor.lvl) {
      const c = this.V(floor, sel.x, sel.y, sel.z);
      const mid = this.V(floor, floor.w / 2, floor.h / 2, EYE);
      const back = mid.clone().sub(c).setY(0).normalize();
      start = c.clone().addScaledVector(back, 9).setY(floor.elev + EYE);
      look = c;
    } else if (room) {
      const x = room.x + room.w / 2, y = room.y + room.h / 2, wide = room.w >= room.h;
      start = wide ? this.V(floor, room.x + Math.min(3, room.w / 4), y, EYE) : this.V(floor, x, room.y + room.h - Math.min(3, room.h / 4), EYE);
      look = this.V(floor, x, y, EYE);
    } else if (ext) {
      const out = ext.dir === 'h' ? (ext.y > floor.h / 2 ? 6 : -6) : ext.x > floor.w / 2 ? 6 : -6;
      start = ext.dir === 'h' ? this.V(floor, ext.x, ext.y + out, EYE) : this.V(floor, ext.x + out, ext.y, EYE);
      look = ext.dir === 'h' ? this.V(floor, ext.x, ext.y - out * 3, EYE) : this.V(floor, ext.x - out * 3, ext.y, EYE);
    } else {
      start = this.V(floor, floor.w / 2, floor.h - Math.min(8, floor.h * 0.1), EYE);
      look = this.V(floor, floor.w / 2, floor.h / 2, EYE);
    }
    const d = look.clone().sub(start);
    this.flyTo(start, start.clone().addScaledVector(d.normalize(), 0.1), 1500, () => {
      const fp = this.fp;
      fp.on = true; fp.pos.copy(start); fp.tpos.copy(start);
      fp.yaw = fp.tyaw = this.yawOf(d);
      fp.pitch = fp.tpitch = Math.asin(Math.max(-1, Math.min(1, d.y)));
      fp.zoom = fp.tzoom = 1;
      if (ext && !sel) this.goTo(ext.dir === 'h' ? this.V(floor, ext.x, ext.y - (ext.y > floor.h / 2 ? 8 : -8), EYE) : this.V(floor, ext.x - (ext.x > floor.w / 2 ? 8 : -8), ext.y, EYE));
      this.emitWalk();
    });
    this.emitWalk();
  }
  leaveWalk(flyOut = true) {
    if (!this.walking) return;
    this.walking = false;
    this.setCalcRuns(this.calcRuns);
    const fp = this.fp;
    fp.on = false; fp.keys.clear(); fp.route.length = 0; fp.nextFloor = null; fp.zoom = fp.tzoom = 1;
    this.controls.enabled = true;
    this.controls.target.copy(this.camera.position).addScaledVector(this.fpDir(), 10);
    this.stepRing.visible = false;
    this.camera.fov = 42;
    this.camera.updateProjectionMatrix();
    const span = Math.max(this.cx, this.cy) * 2;
    this.scene.fog = new THREE.FogExp2(BG.getHex(), Math.min(0.006, 0.5 / (span + 60)));
    this.paintFloors();
    this.refresh();
    if (flyOut) this.earth(1300);
    this.emitWalk();
  }
  /** Up or down a floor: climbs smoothly to the same spot on the next floor. */
  changeFloor(dir: 1 | -1) {
    if (!this.fp.on) return false;
    const lvls = this.data.floors.map((f) => f.lvl).sort((a, b) => a - b);
    const i = lvls.indexOf(this.fp.floor) + dir;
    if (i < 0 || i >= lvls.length) { this.cb.toast(dir > 0 ? 'This is the top floor.' : 'This is the lowest floor.'); return false; }
    const to = this.floor(lvls[i])!, from = this.floor(this.fp.floor)!;
    const [x, y] = this.feet(to, this.fp.pos);
    const tc = to.clip ?? { x0: 0, y0: 0, x1: to.w, y1: to.h };
    const fx = Math.max(tc.x0 + 2, Math.min(tc.x1 - 2, x)), fy = Math.max(tc.y0 + 2, Math.min(tc.y1 - 2, y));
    const ahead = this.fpDir().setY(0).normalize();
    const lower = dir > 0 ? from : to, s = lower.stairs;
    if (s) {
      // Walk to the foot (or head) of the stair and take it.
      const my = (s.y0 + s.y1) / 2;
      this.fp.route = dir > 0
        ? [this.V(from, s.x0 - 1.5, my, EYE), this.V(to, s.x1 + 1, my, EYE), this.V(to, s.x1 + 5, my, EYE)]
        : [this.V(from, s.x1 + 1.5, my, EYE), this.V(to, s.x0 - 1, my, EYE), this.V(to, s.x0 - 5, my, EYE)];
      // Stay on this floor while walking over to the stair; the next floor comes up as you start to climb.
      this.fp.nextFloor = to.lvl;
      this.cb.toast(`To the stairs, then ${dir > 0 ? 'up' : 'down'} to ${to.name}.`);
      return true;
    } else {
      const mid = this.V(to, fx, fy, EYE).addScaledVector(ahead, 3).setY((from.elev + to.elev) / 2 + EYE);
      this.fp.route = [mid, this.V(to, fx, fy, EYE).addScaledVector(ahead, 6)];
    }
    this.fp.floor = to.lvl;
    this.paintFloors();
    this.refresh();
    this.cb.toast(`${dir > 0 ? 'Up' : 'Down'} to ${to.name}.`);
    this.emitWalk();
    return true;
  }
  zoom(f: number) { if (this.fp.on) { this.fp.tzoom = Math.max(1, Math.min(4, this.fp.tzoom * f)); this.dirty = true; } }
  setKey(k: string, on: boolean) { if (on) this.fp.keys.add(k); else this.fp.keys.delete(k); this.dirty = true; }
  private where() {
    const f = this.floor(this.fp.floor);
    if (!f) return '';
    const [x, y] = this.feet(f, this.fp.pos);
    const r = roomAt(f, x, y);
    const out = f.clip ? x < f.clip.x0 || y < f.clip.y0 || x > f.clip.x1 || y > f.clip.y1 : x < 0 || y < 0 || x > f.w || y > f.h;
    return `${out ? 'Outside' : r ? roomLabel(r) : 'Inside'} · ${f.name}`;
  }
  private emitWalk() { this.cb.walk({ walking: this.walking, floor: this.walking ? this.fp.floor : -1, zoom: this.fp.zoom, where: this.walking ? this.where() : '' }); }
  private fpUpdate(dt: number) {
    const fp = this.fp;
    let moving = false;
    if (fp.route.length) {
      const tgt = fp.route[0], d = tgt.clone().sub(fp.pos), L = d.length(), step = (Math.abs(d.y) > 0.5 ? 8 : L > 25 ? 34 : 15) * dt; // long walks across the floor don't drag on
      if (L <= step) {
        fp.pos.copy(tgt); fp.route.shift();
        if (fp.nextFloor !== null && fp.route.length <= 2) { fp.floor = fp.nextFloor; fp.nextFloor = null; this.paintFloors(); this.refresh(); }
        if (!fp.route.length || fp.route.length === 2) this.emitWalk();
      } else fp.pos.addScaledVector(d, step / L);
      const hz = new THREE.Vector3(d.x, 0, d.z);
      if (hz.lengthSq() > 0.01) fp.tyaw = this.nearYaw(this.yawOf(hz));
      fp.tpitch = L > 0.1 && fp.route.length ? Math.max(-0.5, Math.min(0.5, Math.atan2(d.y, Math.hypot(d.x, d.z)) * 0.6)) : 0;
      fp.tpos.copy(fp.pos);
      moving = true;
    }
    const fwd = (fp.keys.has('f') ? 1 : 0) - (fp.keys.has('b') ? 1 : 0), turn = (fp.keys.has('l') ? 1 : 0) - (fp.keys.has('r') ? 1 : 0);
    if (turn) fp.tyaw += turn * 1.5 * dt;
    if (fwd) fp.tpos.addScaledVector(new THREE.Vector3(-Math.sin(fp.yaw), 0, -Math.cos(fp.yaw)), fwd * 9 * dt);
    const lim = Math.max(this.cx, this.cy) + 30;
    fp.tpos.x = Math.max(-lim, Math.min(lim, fp.tpos.x));
    fp.tpos.z = Math.max(-lim, Math.min(lim, fp.tpos.z));
    const kp = 1 - Math.exp(-dt * (fwd ? 14 : 4.5)), ka = 1 - Math.exp(-dt * 10);
    if (!fp.route.length) fp.pos.lerp(fp.tpos, kp);
    fp.yaw += (fp.tyaw - fp.yaw) * ka;
    fp.pitch += (fp.tpitch - fp.pitch) * ka;
    fp.zoom += (fp.tzoom - fp.zoom) * (1 - Math.exp(-dt * 8));
    if (Math.abs(fp.zoom - this.lastZoom) > 0.05 || (fp.zoom === fp.tzoom && fp.zoom !== this.lastZoom)) { this.lastZoom = fp.zoom; this.emitWalk(); }
    this.camera.position.copy(fp.pos);
    this.camera.lookAt(fp.pos.clone().add(this.fpDir()));
    const settled = fp.pos.distanceToSquared(fp.tpos) < 1e-4 && Math.abs(fp.yaw - fp.tyaw) < 1e-4 && Math.abs(fp.pitch - fp.tpitch) < 1e-4 && Math.abs(fp.zoom - fp.tzoom) < 1e-3;
    return moving || fwd !== 0 || turn !== 0 || !settled;
  }

  /* ------------------------------------------------------------------ tools */
  setTool(t: Tool) {
    this.tool = t;
    this.draft = [];
    this.hoverPt = null;
    this.drawDraft();
    this.stepRing.visible = false;
    this.renderer.domElement.style.cursor = t === 'select' ? 'grab' : 'crosshair';
  }
  draftCount() { return this.draft.length; }
  undoPoint() { this.draft.pop(); this.drawDraft(); }
  cancelDraft() { this.draft = []; this.hoverPt = null; this.drawDraft(); }
  finishDraft() {
    if (this.draft.length < 2 || !this.draftFloor) return false;
    const f = this.draftFloor;
    const pts = this.draft.map((p) => this.feet(f, p).map((n) => Math.round(n * 1000) / 1000) as P3);
    this.draft = [];
    this.hoverPt = null;
    this.drawDraft();
    this.cb.measured(f.lvl, pts);
    return true;
  }
  private snap(pt: THREE.Vector3) {
    if (!this.draft.length) return { p: pt, snapped: false };
    const a = this.draft[this.draft.length - 1], d = pt.clone().sub(a), ax = Math.abs(d.x), az = Math.abs(d.z);
    if (Math.hypot(ax, az) < 0.5) return { p: pt, snapped: false };
    if (az > 0 && ax / az < 0.12) return { p: new THREE.Vector3(a.x, pt.y, pt.z), snapped: true };
    if (ax > 0 && az / ax < 0.12) return { p: new THREE.Vector3(pt.x, pt.y, a.z), snapped: true };
    return { p: pt, snapped: false };
  }
  private drawDraft() {
    this.disposeGroup(this.draftRoot);
    this.draftRoot.clear();
    const pts = [...this.draft];
    if (this.hoverPt && pts.length) pts.push(this.hoverPt.p);
    if (pts.length) {
      const pos: number[] = [], nor: number[] = [];
      for (let i = 1; i < pts.length; i++) pushTube(pos, nor, pts[i - 1], pts[i], 0.07);
      if (pos.length) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
        const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x5fe3ff, depthTest: false, transparent: true, opacity: 0.95 }));
        m.renderOrder = 18;
        this.draftRoot.add(m);
      }
      const dots = new THREE.Points(new THREE.BufferGeometry().setFromPoints(pts), new THREE.PointsMaterial({ size: 11, sizeAttenuation: false, map: dotTexture(), color: 0xffffff, transparent: true, depthTest: false, alphaTest: 0.2 }));
      dots.renderOrder = 19;
      this.draftRoot.add(dots);
    }
    const total = pts.slice(1).reduce((a, p, i) => a + p.distanceTo(pts[i]), 0);
    const leg = pts.length > 1 ? pts[pts.length - 1].distanceTo(pts[pts.length - 2]) : 0;
    this.draftChip.innerHTML = pts.length > 1 ? `${ftIn(leg)}${this.hoverPt?.snapped ? '<span class="snap">square</span>' : ''}${pts.length > 2 ? `<small>total ${ftIn(total)}</small>` : ''}` : 'Tap the next point';
    this.dirty = true;
  }

  /* ------------------------------------------------------------------ input */
  private on(t: EventTarget, ev: string, fn: EventListener, o?: AddEventListenerOptions) { t.addEventListener(ev, fn, o); this.listeners.push([t, ev, fn, o]); }
  private hit(ev: { clientX: number; clientY: number }, hovering = false) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const m = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(m, this.camera);
    this.ray.params.Points = { threshold: 0.5 };
    const objs: THREE.Object3D[] = [];
    if (this.tool !== 'count') { objs.push(...this.kindMeshes.map((k) => k.mesh)); if (this.runMesh) objs.push(this.runMesh); }
    const lvlOk = (l: number) => (this.walking ? l === this.fp.floor : this.floorOn(l) && this.floorShown(l));
    this.floorObjs.forEach((o, l) => {
      if (!lvlOk(l)) return;
      objs.push(o.slab);
      // Walls read off a PDF may miss a doorway, so while walking they never stand in the way; the sample's do.
      const wallsOn = this.state.walls !== 'off';
      if (o.walls && wallsOn && (this.tool !== 'select' || (this.walking && this.data.source === 'sample'))) objs.push(o.walls);
      if (this.walking && this.tool === 'select' && wallsOn) o.doors.forEach((d) => objs.push(d.mesh));
    });
    if (this.tool === 'select' && this.calcRoot.visible && (!hovering || this.wireTris < 60000)) objs.push(...this.wireMeshes.filter((m) => m.visible));
    let hits = this.ray.intersectObjects(objs, false);
    // A wire runs right up to its device: a device just behind the wire is what was meant.
    const firstWire = hits.findIndex((h) => h.object.userData.wire);
    if (firstWire >= 0) {
      const near = hits.some((h) => h.object instanceof THREE.InstancedMesh && h.distance < hits[firstWire].distance + 2.5);
      if (near) hits = hits.filter((h) => !h.object.userData.wire);
    }
    for (const h of hits) {
      const o = h.object;
      if (o instanceof THREE.InstancedMesh) {
        const it = (o.userData.items as BItem[])[h.instanceId ?? -1];
        if (!it || !this.visibleItem(it.detId, it.layer, it.floor) || !lvlOk(it.floor)) continue;
        return { item: it, point: h.point, floor: this.floor(it.floor)! };
      }
      if (o.userData.wire) {
        const tri = h.faceIndex ?? 0, list = o.userData.tris as { start: number; id: string }[];
        let lo = 0, hi = list.length - 1;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (list[mid].start <= tri) lo = mid; else hi = mid - 1; }
        if (!list[lo] || !lvlOk(o.userData.floor as number)) continue;
        return { wire: list[lo].id, point: h.point, floor: this.floor(o.userData.floor as number)! };
      }
      if (o === this.runMesh) {
        const tri = h.faceIndex ?? 0;
        let lo = 0, hi = this.runTri.length - 1;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.runTri[mid].start <= tri) lo = mid; else hi = mid - 1; }
        const run = this.runTri[lo]?.run;
        if (!run || !lvlOk(run.floor)) continue;
        return { run, point: h.point, floor: this.floor(run.floor)! };
      }
      const u = o.userData as { floor: BFloor; wall?: boolean; door?: BFloor['doors'][number] };
      if (u.door) return { door: u.door, point: h.point, floor: u.floor };
      if (u.wall) return { wall: true, point: h.point, floor: u.floor, normal: h.face?.normal.clone() };
      return { slab: true, point: h.point, floor: u.floor };
    }
    return null;
  }

  private bindInput() {
    const el = this.renderer.domElement;
    el.style.touchAction = 'none';
    this.on(el, 'pointerdown', ((e: PointerEvent) => {
      this.down = [e.clientX, e.clientY];
      if (!this.fp.on) return;
      this.fp.ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      el.setPointerCapture(e.pointerId);
      if (this.fp.ptrs.size === 2) {
        const [a, b] = [...this.fp.ptrs.values()];
        this.fp.pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), z: this.fp.tzoom };
        this.fp.drag = null; this.down = null;
      } else this.fp.drag = [e.clientX, e.clientY];
    }) as EventListener);
    const end = ((e: PointerEvent) => { this.fp.ptrs.delete(e.pointerId); if (this.fp.ptrs.size < 2) this.fp.pinch = null; if (!this.fp.ptrs.size) this.fp.drag = null; }) as EventListener;
    this.on(window, 'pointerup', end);
    this.on(window, 'pointercancel', end);
    this.on(el, 'pointerup', ((e: PointerEvent) => {
      const d = this.down;
      this.down = null;
      if (!d || Math.hypot(e.clientX - d[0], e.clientY - d[1]) >= (e.pointerType === 'mouse' ? 6 : 12)) return;
      this.tap(e);
    }) as EventListener);
    this.on(el, 'pointermove', ((e: PointerEvent) => {
      const fp = this.fp;
      if (fp.on && fp.ptrs.has(e.pointerId)) fp.ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      if (fp.on && fp.pinch) { const [a, b] = [...fp.ptrs.values()]; fp.tzoom = Math.max(1, Math.min(4, (fp.pinch.z * Math.hypot(a[0] - b[0], a[1] - b[1])) / fp.pinch.d)); this.dirty = true; return; }
      if (fp.on && fp.drag) {
        const s = 0.0042 * (this.camera.fov / 60);
        fp.tyaw += (e.clientX - fp.drag[0]) * s;
        fp.tpitch = Math.max(-1.25, Math.min(1.25, fp.tpitch + (e.clientY - fp.drag[1]) * s));
        fp.drag = [e.clientX, e.clientY];
        this.cb.hover(null);
        this.stepRing.visible = false;
        this.dirty = true;
        return;
      }
      if (e.buttons && !fp.on) { this.cb.hover(null); return; }
      this.moveQueued = e;
    }) as EventListener);
    this.on(el, 'pointerleave', () => { this.cb.hover(null); this.stepRing.visible = false; this.hoverPt = null; if (this.tool === 'measure') this.drawDraft(); this.dirty = true; });
    this.on(el, 'dblclick', () => { if (this.tool === 'measure') this.finishDraft(); });
    this.on(el, 'wheel', ((e: WheelEvent) => { if (!this.fp.on) return; e.preventDefault(); this.zoom(e.deltaY > 0 ? 1 / 1.15 : 1.15); }) as EventListener, { passive: false });
    const KEYS: Record<string, string> = { arrowup: 'f', w: 'f', arrowdown: 'b', s: 'b', arrowleft: 'l', arrowright: 'r', q: 'l', e: 'r' };
    this.on(window, 'keydown', ((e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = KEYS[e.key.toLowerCase()];
      if (k && this.fp.on) { this.fp.keys.add(k); this.dirty = true; e.preventDefault(); }
      if (this.tool === 'measure') {
        if (e.key === 'Enter') this.finishDraft();
        else if (e.key === 'Backspace') { this.undoPoint(); e.preventDefault(); }
      }
    }) as EventListener);
    this.on(window, 'keyup', ((e: KeyboardEvent) => { const k = KEYS[e.key.toLowerCase()]; if (k) this.fp.keys.delete(k); }) as EventListener);
    this.on(window, 'blur', () => this.fp.keys.clear());
  }

  private handleMove(e: PointerEvent) {
    const h = this.hit(e, true);
    const surf = h && !('item' in h) && !('run' in h) && !('wire' in h) ? h : null;
    this.stepRing.visible = !!(h && (this.walking || this.tool !== 'select') && (surf || this.tool === 'measure' || this.tool === 'mark'));
    if (this.stepRing.visible && h) {
      this.stepRing.position.copy(h.point);
      if (surf && 'slab' in surf) this.stepRing.position.y = surf.floor.elev + 0.06;
      (this.stepRing.material as THREE.MeshBasicMaterial).color.set(this.tool === 'count' ? this.countColor : this.tool === 'mark' ? this.markColor : 0xffffff);
    }
    if (this.tool === 'measure') {
      this.hoverPt = h && this.draft.length ? (h && ('item' in h || 'run' in h) ? { p: h.point.clone(), snapped: false } : this.snap(h.point)) : null;
      this.drawDraft();
    }
    this.dirty = true;
    if (this.tool !== 'select' || !h) { this.cb.hover(null); this.renderer.domElement.style.cursor = this.tool === 'select' ? 'grab' : 'crosshair'; return; }
    const r = this.host.getBoundingClientRect();
    if ('item' in h || 'run' in h) {
      this.renderer.domElement.style.cursor = 'pointer';
      this.cb.hover({ x: e.clientX - r.left, y: e.clientY - r.top, item: 'item' in h ? h.item : undefined, run: 'run' in h ? h.run : undefined });
    } else if ('wire' in h) {
      this.renderer.domElement.style.cursor = 'pointer';
      this.cb.hover({ x: e.clientX - r.left, y: e.clientY - r.top, wire: h.wire });
    } else if ('door' in h) {
      this.renderer.domElement.style.cursor = 'pointer';
      this.cb.hover({ x: e.clientX - r.left, y: e.clientY - r.top, door: true });
    } else { this.cb.hover(null); this.renderer.domElement.style.cursor = this.walking ? 'grab' : 'grab'; }
  }

  private tap(e: PointerEvent) {
    const h = this.hit(e);
    if (this.tool === 'measure') {
      if (!h) return;
      if (!this.draft.length) this.draftFloor = h.floor;
      const p = 'item' in h || 'run' in h ? h.point.clone() : this.snap(h.point).p;
      this.draft.push(p);
      this.hoverPt = null;
      this.drawDraft();
      return;
    }
    if (this.tool === 'count') {
      if (!h) return;
      let [x, y] = this.feet(h.floor, h.point);
      if ('wall' in h && h.normal) { x += h.normal.x * 0.45; y += h.normal.z * 0.45; }
      this.cb.count({ floor: h.floor.lvl, x, y, z: 0 });
      return;
    }
    if (this.tool === 'mark') {
      if (!h) return;
      const [x, y, z] = this.feet(h.floor, h.point);
      this.cb.mark({ floor: h.floor.lvl, x, y, z: Math.max(0, z) }, 'item' in h ? h.item?.id : undefined);
      return;
    }
    if (!h) { if (!this.walking) this.cb.select(null); return; }
    if ('item' in h && h.item) { this.cb.select(h.item.detId, h.item.id); if (this.fp.on) this.faceTo(h.point); return; }
    if ('wire' in h && h.wire) { this.cb.wire?.(h.wire); return; }
    if ('run' in h && h.run) { this.cb.select(h.run.detId); if (this.fp.on) this.faceTo(h.point); return; }
    if (!this.fp.on) { this.cb.select(null); return; }
    if ('door' in h && h.door) {
      // Through the doorway to the other side.
      const d = h.door, f = h.floor;
      const [px, py] = this.feet(f, this.fp.pos);
      const side = d.dir === 'h' ? Math.sign(py - d.y) || 1 : Math.sign(px - d.x) || 1;
      const nx = d.dir === 'h' ? d.x : d.x - side * 4.5, ny = d.dir === 'h' ? d.y - side * 4.5 : d.y;
      const p = this.V(f, nx, ny, EYE);
      this.goTo(p, p.clone().add(d.dir === 'h' ? new THREE.Vector3(0, 0, -side) : new THREE.Vector3(-side, 0, 0)));
      return;
    }
    if ('wall' in h) { this.cb.toast(this.data.floors.some((f) => f.doors.length) ? 'That is a wall. Tap a glowing doorway to go through it.' : 'Tap the floor to walk there.'); return; }
    const [x, y] = this.feet(h.floor, h.point);
    this.goTo(this.V(h.floor, x, y, EYE));
  }

  /* ------------------------------------------------------------------ loop */
  private resize() {
    const w = Math.max(1, this.host.clientWidth), h = Math.max(1, this.host.clientHeight);
    // Big jobs on high-density screens: cap the pixel ratio so frames stay smooth.
    const heavy = this.data.items.length + this.data.runs.length * 4 > 6000;
    this.renderer.setPixelRatio(Math.min(heavy ? 1.5 : 2, window.devicePixelRatio || 1));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  private tick = (now: number) => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.tick);
    const dt = Math.min(0.05, (now - this.lastT) / 1000);
    this.lastT = now;
    let anim = false;
    if (this.moveQueued) { const e = this.moveQueued; this.moveQueued = null; this.handleMove(e); }
    if (this.fly) {
      const k = Math.min(1, (now - this.fly.s) / this.fly.ms), e = ease(k);
      this.camera.position.lerpVectors(this.fly.p0, this.fly.p1, e);
      this.controls.target.lerpVectors(this.fly.t0, this.fly.t1, e);
      if (this.walking) this.camera.lookAt(this.controls.target);
      if (k >= 1) { const d = this.fly.done; this.fly = null; d?.(); }
      anim = true;
    }
    if (this.fp.on && !this.fly) {
      if (this.fpUpdate(dt)) anim = true;
    } else if (!this.fp.on && !this.walking && this.controls.update()) anim = true;
    const wantFov = this.fp.on ? 68 / this.fp.zoom : 42;
    if (Math.abs(this.camera.fov - wantFov) > 0.05) { this.camera.fov += (wantFov - this.camera.fov) * Math.min(1, dt * (this.fp.on ? 12 : 5)); this.camera.updateProjectionMatrix(); anim = true; }
    if (now < this.pulseUntil && !this.reduce) {
      (this.selPts.material as THREE.PointsMaterial).size = 30 + Math.sin(now / 120) * 8;
      anim = true;
    } else (this.selPts.material as THREE.PointsMaterial).size = 30;
    if (!anim && !this.dirty) return;
    this.dirty = false;
    this.setDetail();
    this.renderer.render(this.scene, this.camera);
    this.placeAnchors();
    if (this.walking) {
      const w = this.where();
      if (w !== this.lastWhere) { this.lastWhere = w; this.emitWalk(); }
    }
  };

  /** The worked-out runs from the circuit chain, as tubes colored by circuit (dashed-looking thin tubes when left open). */
  setCalcRuns(runs: CalcRun[]) {
    this.disposeGroup(this.calcRoot);
    this.calcRoot.clear();
    this.calcRuns = runs;
    const slim = this.walking ? 0.4 : 1;
    this.wireMeshes = [];
    this.wireTris = 0;
    const byKey = new Map<string, { floor: number; color: string; pos: number[]; nor: number[]; dim: boolean; dash: boolean; halo: number[]; haloN: number[]; tris: { start: number; id: string }[]; n: number }>();
    for (const r of runs) {
      const f = this.floor(r.floor);
      if (!f || r.pts.length < 2) continue;
      const key = `${r.floor}|${r.color}|${r.dim ? 1 : 0}|${r.dash ? 1 : 0}`;
      if (!byKey.has(key)) byKey.set(key, { floor: r.floor, color: r.color, pos: [], nor: [], dim: !!r.dim, dash: !!r.dash, halo: [], haloN: [], tris: [], n: 0 });
      const g = byKey.get(key)!;
      // Suggested wiring is dashed inside a soft glow, so it never reads as something the drawing shows. The wide glow is
      // also what a tap lands on.
      g.tris.push({ start: g.n, id: r.id });
      let gap = 0;
      for (let i = 1; i < r.pts.length; i++) {
        const a = this.V(f, ...r.pts[i - 1]), b = this.V(f, ...r.pts[i]);
        g.n += pushTube(g.halo, g.haloN, a, b, Math.max(r.width * 2.4, 0.2));
        if (!r.dash) { pushTube(g.pos, g.nor, a, b, r.width * slim); continue; }
        const len = a.distanceTo(b);
        for (let at = -gap; at < len; at += DASH_FT + GAP_FT) {
          const s = Math.max(0, at), e = Math.min(len, at + DASH_FT);
          if (e > s) pushTube(g.pos, g.nor, a.clone().lerp(b, s / len), a.clone().lerp(b, e / len), r.width * slim);
        }
        gap = (gap + len) % (DASH_FT + GAP_FT);
      }
      // A floating circuit/panel label at the run's midpoint, so a homerun or feeder reads its identity in 3D
      // without clicking — the branch wires in between stay unlabeled so the view doesn't get cluttered.
      if (r.label && !r.dim) {
        const mid = r.pts[Math.floor(r.pts.length / 2)];
        const p = this.V(f, ...mid);
        const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: textTexture(r.label), depthTest: false, transparent: true }));
        sprite.scale.set(3.4, 0.85, 1);
        sprite.position.set(p.x, p.y + 0.6, p.z);
        sprite.userData = { floor: r.floor, name: true };
        sprite.renderOrder = 3;
        this.calcRoot.add(sprite);
      }
    }
    byKey.forEach((g) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(g.pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(g.nor, 3));
      const m = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ color: g.color, emissive: new THREE.Color(g.color), emissiveIntensity: 0.35, transparent: true, opacity: g.dim ? 0.18 : 1 }));
      m.userData = { floor: g.floor, base: g.dim ? 0.18 : 1 };
      this.calcRoot.add(m);
      const hg = new THREE.BufferGeometry();
      hg.setAttribute('position', new THREE.Float32BufferAttribute(g.halo, 3));
      hg.setAttribute('normal', new THREE.Float32BufferAttribute(g.haloN, 3));
      const glow = g.dash && !g.dim ? 0.2 : 0;
      const halo = new THREE.Mesh(hg, new THREE.MeshBasicMaterial({ color: g.color, transparent: true, opacity: glow, depthWrite: false, blending: THREE.AdditiveBlending }));
      halo.userData = { floor: g.floor, wire: true, tris: g.tris, base: glow };
      this.wireMeshes.push(halo);
      this.wireTris += g.n;
      this.calcRoot.add(halo);
    });
    this.dimCalc();
    this.paintFloors();
  }
  /** While one circuit or one device's way back to the panel is picked out, the other wires step back. */
  private dimCalc() {
    const k = this.traceRoot.children.length ? 0.1 : this.near ? 1 : 0.6;
    this.calcRoot.children.forEach((c) => {
      const m = (c as THREE.Mesh).material as THREE.Material;
      const far = (!this.near || this.walking) && (c.userData.wire || c.userData.name);
      m.opacity = far ? 0 : ((c.userData.base as number | undefined) ?? 1) * k;
    });
  }
  /** Picks out some wires in bright white-hot color over everything else: a circuit, or the way from a device to its panel. */
  setTrace(runs: { floor: number; pts: P3[]; color: string }[]) {
    this.disposeGroup(this.traceRoot);
    this.traceRoot.clear();
    const by = new Map<string, { floor: number; color: string; pos: number[]; nor: number[] }>();
    for (const r of runs) {
      const f = this.floor(r.floor);
      if (!f) continue;
      const k = `${r.floor}|${r.color}`;
      const g = by.get(k) ?? { floor: r.floor, color: r.color, pos: [], nor: [] };
      by.set(k, g);
      for (let i = 1; i < r.pts.length; i++) pushTube(g.pos, g.nor, this.V(f, ...r.pts[i - 1]), this.V(f, ...r.pts[i]), 0.16);
    }
    by.forEach((g) => {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(g.pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(g.nor, 3));
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: g.color, transparent: true, opacity: 0.95, depthTest: false }));
      m.renderOrder = 4;
      m.userData = { floor: g.floor };
      this.traceRoot.add(m);
    });
    this.detailStale = true;
    this.dimCalc();
    this.paintFloors();
  }
  showCalcRuns(on: boolean) { this.calcRoot.visible = on; this.dirty = true; }
  /** Rings over model-check issues; the picked one is larger. */
  setMarkers(list: { key: string; floor: number; x: number; y: number; z: number; color: string; big?: boolean }[]) {
    this.disposeGroup(this.markRoot);
    this.markRoot.clear();
    for (const m of list) {
      const f = this.floor(m.floor);
      if (!f) continue;
      const pt = new THREE.Points(new THREE.BufferGeometry().setFromPoints([this.V(f, m.x, m.y, m.z)]),
        new THREE.PointsMaterial({ size: m.big ? 38 : 20, sizeAttenuation: false, map: dotTexture(true), color: m.color, transparent: true, depthTest: false }));
      pt.renderOrder = 23;
      pt.userData = { floor: m.floor };
      this.markRoot.add(pt);
    }
    this.paintFloors();
  }
  /** The camera, to save as a named view and come back to. */
  getView(): { p: [number, number, number]; t: [number, number, number] } {
    const p = this.camera.position, t = this.controls.target;
    return { p: [p.x, p.y, p.z], t: [t.x, t.y, t.z] };
  }
  setView(v: { p: [number, number, number]; t: [number, number, number] }) {
    if (this.walking) this.leaveWalk(false);
    this.flyTo(new THREE.Vector3(...v.p), new THREE.Vector3(...v.t));
  }
  /** Front, side or top, square to the building. */
  axisView(which: 'front' | 'side' | 'top') {
    if (which === 'top') { this.top(); return; }
    if (this.walking) this.leaveWalk(false);
    const { w, h, mid, at } = this.span();
    const d = Math.max(w, h) * 1.25 + 20;
    const t = new THREE.Vector3(at.x, mid, at.z);
    this.flyTo(which === 'front' ? new THREE.Vector3(at.x, mid, at.z + d) : new THREE.Vector3(at.x + d, mid, at.z), t);
  }

  /** A still of the current view, for a note's photo or a report. */
  snapshot() { this.renderer.render(this.scene, this.camera); return this.renderer.domElement.toDataURL('image/jpeg', 0.85); }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.listeners.forEach(([t, ev, fn, o]) => t.removeEventListener(ev, fn, o));
    this.controls.dispose();
    this.disposeGroup(this.scene);
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.draftChip.remove();
  }
}
