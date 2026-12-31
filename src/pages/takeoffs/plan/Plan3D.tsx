import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Box, Eye, EyeOff, Layers } from 'lucide-react';
import type { DetPlan, Inst, Kind, P3, PlanModel, SheetKey } from './model';
import { CEILING, ROOF, WALL_H, wallSegments } from './model';
import type { Focus, Hover } from './Plan2D';

type View = 'iso' | 'top' | 'front' | 'side';
type Walls = 'solid' | 'ghost' | 'off';

const v = (p: P3 | [number, number, number], cx: number, cy: number) => new THREE.Vector3(p[0] - cx, p[2], p[1] - cy);

/** Box size (x, height, y) in feet for each point item, so the model reads at a glance. */
const SIZE: Partial<Record<Kind, [number, number, number]>> = {
  troffer: [2, 0.35, 4], receptacle: [0.55, 0.75, 0.55], gfci: [0.6, 0.8, 0.6], switch: [0.5, 0.8, 0.5], exit: [1.3, 0.8, 0.4],
  panel: [2.4, 3.8, 0.8], junction: [1, 0.5, 1], pullbox: [1.1, 1.1, 1.1], fitting: [0.45, 0.45, 0.45], splice: [0.3, 0.3, 0.3],
};
const RADIUS: Partial<Record<Kind, number>> = { conduit: 0.2, wire: 0.07, mc: 0.12, groundring: 0.16, groundwire: 0.1 };

function cssVar(name: string, fallback: string) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function textSprite(text: string, sub: string) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 160;
  const g = c.getContext('2d')!;
  g.fillStyle = 'rgba(0,0,0,0)';
  g.fillRect(0, 0, 512, 160);
  g.textAlign = 'center';
  g.fillStyle = cssVar('--text-2', '#334155');
  g.font = '600 54px Inter, system-ui, sans-serif';
  g.fillText(text, 256, 70);
  g.font = '500 44px Inter, system-ui, sans-serif';
  g.fillStyle = cssVar('--text-3', '#64748b');
  g.fillText(sub, 256, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  return tex;
}

export default function Plan3D({ model, sheet, visible, selected, focus, flagLow, onHover, onSelect }: {
  model: PlanModel; sheet: SheetKey; visible: (p: DetPlan) => boolean; selected: string | null; focus?: Focus | null; flagLow?: boolean;
  onHover?: (h: Hover | null) => void; onSelect?: (detId: string | null, inst?: Inst) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const api = useRef<{
    setView: (v: View) => void; setWalls: (w: Walls) => void; update: () => void; fly: (b: [number, number, number, number]) => void; setRoof: (on: boolean) => void;
  } | null>(null);
  const props = useRef({ visible, selected, sheet, flagLow, onHover, onSelect });
  props.current = { visible, selected, sheet, flagLow, onHover, onSelect };
  const [walls, setWalls] = useState<Walls>('ghost');
  const [view, setView] = useState<View>('iso');
  const [roof, setRoof] = useState(false);

  useEffect(() => {
    const el = host.current!;
    const cx = model.W / 2, cy = model.H / 2;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, 1, 0.5, 2000);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.maxPolarAngle = Math.PI * 0.495;
    controls.minDistance = 8;
    controls.maxDistance = 420;

    scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(-80, 160, -60);
    scene.add(sun);

    // Site, slab, walls
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(260, 200), new THREE.MeshStandardMaterial({ color: 0x9aa7b8, transparent: true, opacity: 0.35, depthWrite: false }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.01;
    scene.add(ground);
    const grid = new THREE.GridHelper(240, 30, 0x94a3b8, 0x94a3b8);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.18;
    grid.position.y = 0.02;
    scene.add(grid);
    const slab = new THREE.Mesh(new THREE.BoxGeometry(model.W, 0.5, model.H), new THREE.MeshStandardMaterial({ color: 0xe2e8f0 }));
    slab.position.y = -0.25;
    scene.add(slab);

    const wallMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, transparent: true, opacity: 0.28, depthWrite: false });
    const wallGroup = new THREE.Group();
    for (const s of wallSegments()) {
      const a = v([s.a[0], s.a[1], 0], cx, cy), b = v([s.b[0], s.b[1], 0], cx, cy);
      const length = a.distanceTo(b);
      const t = s.exterior ? 0.8 : 0.45;
      const m = new THREE.Mesh(new THREE.BoxGeometry(length + t, WALL_H, t), wallMat);
      m.position.set((a.x + b.x) / 2, WALL_H / 2, (a.z + b.z) / 2);
      m.rotation.y = -Math.atan2(b.z - a.z, b.x - a.x);
      wallGroup.add(m);
    }
    for (const d of model.doors) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(d.dir === 'h' ? d.w : 0.45, WALL_H - 7.2, d.dir === 'h' ? 0.45 : d.w), wallMat);
      m.position.copy(v([d.x, d.y, 7.2 + (WALL_H - 7.2) / 2], cx, cy));
      wallGroup.add(m);
    }
    scene.add(wallGroup);
    const outline = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(model.W, WALL_H, model.H)), new THREE.LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.5 }));
    outline.position.y = WALL_H / 2;
    scene.add(outline);
    const roofMesh = new THREE.Mesh(new THREE.BoxGeometry(model.W + 1, 0.4, model.H + 1), new THREE.MeshStandardMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.25, depthWrite: false }));
    roofMesh.position.y = ROOF - 0.4;
    roofMesh.visible = false;
    scene.add(roofMesh);

    const labels: THREE.Mesh[] = [];
    for (const r of model.rooms) {
      const mat = new THREE.MeshBasicMaterial({ map: textSprite(r.name.toUpperCase(), r.no), transparent: true, depthWrite: false });
      const w = Math.min(r.w * 0.8, 16);
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, w * (160 / 512)), mat);
      m.rotation.x = -Math.PI / 2;
      m.position.copy(v([r.x + r.w / 2, r.y + r.h / 2 + (r.h > 20 ? 6 : 0), 0.06], cx, cy));
      scene.add(m);
      labels.push(m);
    }

    // Detected items
    type Entry = { item: DetPlan; objs: THREE.Object3D[]; mats: THREE.MeshStandardMaterial[]; halo: THREE.Object3D[] };
    const entries: Entry[] = [];
    const pickables: THREE.Object3D[] = [];
    const dummy = new THREE.Object3D();
    for (const item of model.items) {
      const color = new THREE.Color(item.det.color);
      const mat = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: item.kind === 'troffer' || item.kind === 'exit' ? 0.55 : 0.18, roughness: 0.5, metalness: item.kind === 'conduit' ? 0.5 : 0.1, transparent: true });
      const e: Entry = { item, objs: [], mats: [mat], halo: [] };
      const pts = item.kind === 'breaker' ? [] : item.insts;
      if (pts.length) {
        let geo: THREE.BufferGeometry;
        if (item.kind === 'groundrod') geo = new THREE.CylinderGeometry(0.16, 0.16, 8, 8).translate(0, -4, 0);
        else if (item.kind === 'lightningrod') geo = new THREE.ConeGeometry(0.25, 2.4, 10).translate(0, 1.2, 0);
        else if (item.kind === 'fitting' || item.kind === 'splice') geo = new THREE.SphereGeometry((SIZE[item.kind] ?? [0.4])[0] / 2, 10, 8);
        else { const s = SIZE[item.kind] ?? [0.8, 0.8, 0.8]; geo = new THREE.BoxGeometry(s[0], s[1], s[2]); }
        const im = new THREE.InstancedMesh(geo, mat, pts.length);
        pts.forEach((p, i) => { dummy.position.copy(v([p.x, p.y, p.z], cx, cy)); dummy.updateMatrix(); im.setMatrixAt(i, dummy.matrix); });
        im.userData = { detId: item.det.id, insts: pts };
        e.objs.push(im);
        pickables.push(im);
        scene.add(im);
        const lowMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false });
        const ring = new THREE.InstancedMesh(new THREE.RingGeometry(1.3, 1.6, 24).rotateX(-Math.PI / 2), lowMat, pts.length);
        pts.forEach((p, i) => { dummy.position.copy(v([p.x, p.y, p.z], cx, cy)); dummy.updateMatrix(); ring.setMatrixAt(i, dummy.matrix); });
        ring.userData.low = true;
        e.halo.push(ring);
        scene.add(ring);
      }
      for (const r of item.runs) {
        const path = new THREE.CurvePath<THREE.Vector3>();
        for (let i = 1; i < r.pts.length; i++) path.add(new THREE.LineCurve3(v(r.pts[i - 1], cx, cy), v(r.pts[i], cx, cy)));
        const segs = Math.max(8, Math.round(r.length));
        const tube = new THREE.Mesh(new THREE.TubeGeometry(path, segs, RADIUS[item.kind] ?? 0.1, 8, false), mat);
        tube.userData = { detId: item.det.id, run: r };
        e.objs.push(tube);
        pickables.push(tube);
        scene.add(tube);
        const glow = new THREE.Mesh(new THREE.TubeGeometry(path, segs, (RADIUS[item.kind] ?? 0.1) + 0.5, 8, false), new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.22, depthWrite: false }));
        glow.userData.low = true;
        e.halo.push(glow);
        scene.add(glow);
      }
      entries.push(e);
    }

    // Camera
    const target = new THREE.Vector3(0, 3, 0);
    const views: Record<View, THREE.Vector3> = {
      iso: new THREE.Vector3(-95, 90, 105), top: new THREE.Vector3(0, 175, 0.01), front: new THREE.Vector3(0, 20, 130), side: new THREE.Vector3(150, 24, 0),
    };
    let anim: { from: THREE.Vector3; to: THREE.Vector3; tFrom: THREE.Vector3; tTo: THREE.Vector3; start: number } | null = null;
    const animateTo = (pos: THREE.Vector3, tgt: THREE.Vector3) => { anim = { from: camera.position.clone(), to: pos, tFrom: controls.target.clone(), tTo: tgt, start: performance.now() }; };
    camera.position.copy(views.iso);
    controls.target.copy(target);

    const update = () => {
      const { visible: vis, selected: sel, sheet: sh, flagLow: low } = props.current;
      for (const e of entries) {
        const on = (sh === 'all' || e.item.sheet === sh) && vis(e.item);
        const dim = sel != null && sel !== e.item.det.id;
        const rejected = e.item.det.status === 'rejected';
        e.objs.forEach((o) => { o.visible = on; });
        e.mats.forEach((m) => { m.opacity = dim ? 0.12 : rejected ? 0.35 : 1; m.depthWrite = !dim; m.emissiveIntensity = sel === e.item.det.id ? 0.9 : e.item.kind === 'troffer' || e.item.kind === 'exit' ? 0.55 : 0.18; });
        e.halo.forEach((h) => { h.visible = on && !!low && e.item.det.confidence < 0.8 && !dim; });
      }
    };

    const applyTheme = () => {
      const dark = document.documentElement.dataset.theme === 'dark';
      scene.background = new THREE.Color(dark ? 0x0b1530 : 0xeef2f7);
      slab.material.color.set(dark ? 0x1e2a4a : 0xe2e8f0);
      wallMat.color.set(dark ? 0x475569 : 0xcbd5e1);
      ground.material.color.set(dark ? 0x1e293b : 0x9aa7b8);
      labels.forEach((l, i) => { const r = model.rooms[i]; (l.material as THREE.MeshBasicMaterial).map?.dispose(); (l.material as THREE.MeshBasicMaterial).map = textSprite(r.name.toUpperCase(), r.no); (l.material as THREE.MeshBasicMaterial).needsUpdate = true; });
    };
    applyTheme();
    const themeObs = new MutationObserver(applyTheme);
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    api.current = {
      update,
      setView: (k) => animateTo(views[k].clone(), target.clone()),
      setWalls: (w) => { wallGroup.visible = w !== 'off'; wallMat.opacity = w === 'solid' ? 1 : 0.28; wallMat.depthWrite = w === 'solid'; wallMat.transparent = w !== 'solid'; wallMat.needsUpdate = true; },
      setRoof: (on) => { roofMesh.visible = on; },
      fly: ([x0, y0, x1, y1]) => {
        const zMid = (() => { const it = model.items.find((i) => i.det.id === props.current.selected); const zs = it ? [...it.insts.map((i) => i.z), ...it.runs.flatMap((r) => r.pts.map((p) => p[2]))] : [3]; return zs.reduce((a, b) => a + b, 0) / (zs.length || 1); })();
        const c = v([(x0 + x1) / 2, (y0 + y1) / 2, zMid], cx, cy);
        const span = Math.max(24, Math.hypot(x1 - x0, y1 - y0) * 1.1);
        animateTo(c.clone().add(new THREE.Vector3(-0.55, 0.75, 0.75).normalize().multiplyScalar(span * 1.4)), c);
      },
    };
    update();

    // Picking
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let downAt: { x: number; y: number } | null = null;
    const pick = (e: PointerEvent) => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObjects(pickables.filter((o) => o.visible), false).find((h) => {
        const m = (h.object as THREE.Mesh).material as THREE.MeshStandardMaterial;
        return m.opacity > 0.3;
      });
      if (!hit) return null;
      const ud = hit.object.userData as { detId: string; insts?: Inst[]; run?: never };
      return { detId: ud.detId, inst: hit.instanceId != null ? ud.insts?.[hit.instanceId] : undefined, run: hit.object.userData.run };
    };
    let raf = 0;
    const onMove = (e: PointerEvent) => {
      if (e.buttons) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const h = pick(e);
        renderer.domElement.style.cursor = h ? 'pointer' : 'grab';
        props.current.onHover?.(h ? { ...h, cx: e.clientX, cy: e.clientY } : null);
      });
    };
    const onDown = (e: PointerEvent) => { downAt = { x: e.clientX, y: e.clientY }; props.current.onHover?.(null); };
    const onUp = (e: PointerEvent) => {
      if (!downAt || Math.abs(e.clientX - downAt.x) + Math.abs(e.clientY - downAt.y) > 5) return;
      const h = pick(e);
      props.current.onSelect?.(h?.detId ?? null, h?.inst);
    };
    const onLeave = () => props.current.onHover?.(null);
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('pointerleave', onLeave);

    const resize = () => {
      const w = el.clientWidth, h = el.clientHeight;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = '100%';
      renderer.domElement.style.height = '100%';
      camera.aspect = w / Math.max(1, h);
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();

    let frame = 0;
    const loop = () => {
      frame = requestAnimationFrame(loop);
      if (anim) {
        const k = Math.min(1, (performance.now() - anim.start) / 650);
        const ease = 1 - Math.pow(1 - k, 3);
        camera.position.lerpVectors(anim.from, anim.to, ease);
        controls.target.lerpVectors(anim.tFrom, anim.tTo, ease);
        if (k >= 1) anim = null;
      }
      controls.update();
      renderer.render(scene, camera);
    };
    loop();

    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(raf);
      ro.disconnect();
      themeObs.disconnect();
      controls.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
        mats.forEach((x) => { (x as THREE.MeshBasicMaterial).map?.dispose(); x.dispose(); });
      });
      renderer.dispose();
      renderer.domElement.remove();
      api.current = null;
    };
  }, [model]);

  useEffect(() => { api.current?.update(); }, [visible, selected, sheet, flagLow]);
  useEffect(() => { api.current?.setWalls(walls); }, [walls]);
  useEffect(() => { api.current?.setRoof(roof); }, [roof]);
  useEffect(() => { if (focus) api.current?.fly(focus.bounds); }, [focus]);

  return (
    <div className="plan3d">
      <div ref={host} className="plan3d-canvas" />
      <div className="plan-tools">
        {(['iso', 'top', 'front', 'side'] as View[]).map((k) => (
          <button key={k} className={`btn btn-sm ${view === k ? 'btn-primary' : 'btn-secondary'}`} onClick={() => { setView(k); api.current?.setView(k); }}>{k === 'iso' ? '3D' : k[0].toUpperCase() + k.slice(1)}</button>
        ))}
        <span className="plan-tools-sep" />
        <button className="btn btn-sm btn-secondary" onClick={() => setWalls((w) => (w === 'ghost' ? 'solid' : w === 'solid' ? 'off' : 'ghost'))} title="Walls: see-through, solid or hidden">
          {walls === 'off' ? <EyeOff size={14} /> : walls === 'solid' ? <Box size={14} /> : <Eye size={14} />}Walls: {walls === 'ghost' ? 'see-through' : walls}
        </button>
        <button className={`btn btn-sm ${roof ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setRoof((r) => !r)} title="Show the roof plane"><Layers size={14} />Roof</button>
      </div>
      <div className="plan-hint">Drag to orbit · right-drag to pan · scroll to zoom · ceiling {CEILING}′-0″</div>
    </div>
  );
}
