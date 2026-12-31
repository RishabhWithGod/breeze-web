import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Detection, DrawingMark, DrawingRun, DrawingSheet } from '@/api/types';
import { pageMapper } from './drawing';
import type { SheetFocus, SheetHover } from './PdfSheet';
import type { Box } from './drawing';

const U = 0.1; // world units per PDF point
const TEX_W = 3072;
type View = 'tilt' | 'top';

/**
 * The real sheet laid flat in 3D with every AI mark standing on it: taller for approved, short for rejected, so what's
 * left to check stands out. Orbit, zoom, hover and click work like the 2D view.
 */
export default function PdfSheet3D({ doc, page, sheet, marks, runs, dets, show, selected, focus, onSelect, onHover }: {
  doc: PDFDocumentProxy; page: number; sheet?: DrawingSheet; marks: DrawingMark[]; runs: DrawingRun[]; dets: Record<string, Detection>;
  show: (detId: string | null, excluded?: string | null) => boolean; selected: string | null; focus?: SheetFocus | null;
  onSelect?: (detId: string | null, box?: Box) => void; onHover?: (h: SheetHover | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const ctl = useRef<{ build: () => void; fly: (b: Box) => void; view: (v: View) => void } | null>(null);
  const props = useRef({ marks, runs, dets, show, selected, onSelect, onHover });
  props.current = { marks, runs, dets, show, selected, onSelect, onHover };
  const [view, setView] = useState<View>('tilt');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const el = host.current!;
    let off = false;
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#5b6474');
    const camera = new THREE.PerspectiveCamera(40, 1, 0.5, 4000);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.maxPolarAngle = Math.PI * 0.48;
    scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.7));
    const sun = new THREE.DirectionalLight(0xffffff, 1.2);
    sun.position.set(-60, 140, -40);
    scene.add(sun);

    let W = 100, H = 70, map: ReturnType<typeof pageMapper> | null = null;
    const sheetGroup = new THREE.Group();
    const markGroup = new THREE.Group();
    scene.add(sheetGroup, markGroup);
    const geo = new THREE.BoxGeometry(1, 1, 1);
    geo.translate(0, 0.5, 0);
    const mats = new Map<string, THREE.MeshStandardMaterial>();
    const mat = (color: string, opacity: number, glow: boolean) => {
      const k = `${color}|${opacity}|${glow}`;
      if (!mats.has(k)) mats.set(k, new THREE.MeshStandardMaterial({ color, transparent: opacity < 1, opacity, emissive: glow ? new THREE.Color(color) : new THREE.Color(0), emissiveIntensity: glow ? 0.45 : 0, roughness: 0.6 }));
      return mats.get(k)!;
    };
    const w = (x: number, y: number) => new THREE.Vector3(x * U - W / 2, 0, y * U - H / 2);

    const build = () => {
      markGroup.children.forEach((c) => { if (c instanceof THREE.Mesh && c.geometry !== geo) c.geometry.dispose(); });
      markGroup.clear();
      if (!map) return;
      const { marks, runs, dets, show, selected } = props.current;
      const anySel = !!selected && marks.some((m) => m.detId === selected);
      for (const m of marks) {
        if (!show(m.detId, m.excluded)) continue;
        const d = m.detId ? dets[m.detId] : undefined;
        const f = m.method === 'manual' ? (x: number, y: number): [number, number] => [x, y] : map.pt;
        const a = f(m.box[0], m.box[1]), b = f(m.box[2], m.box[3]);
        const sel = !!selected && m.detId === selected;
        const status = d?.status ?? 'pending';
        const h = m.excluded ? 0.25 : status === 'approved' ? 2.4 : status === 'rejected' ? 0.35 : 1.4;
        const mesh = new THREE.Mesh(geo, mat(m.excluded ? '#94a3b8' : status === 'rejected' ? '#dc2626' : d?.color ?? '#64748b', anySel && !sel ? 0.25 : m.excluded ? 0.5 : 0.92, sel));
        const c = w((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
        mesh.position.copy(c);
        mesh.scale.set(Math.max(0.8, Math.abs(b[0] - a[0]) * U), h * (sel ? 1.8 : 1), Math.max(0.8, Math.abs(b[1] - a[1]) * U));
        mesh.userData = { mark: m };
        markGroup.add(mesh);
      }
      for (const r of runs) {
        if (!show(r.detId) || r.path.length < 2) continue;
        const d = r.detId ? dets[r.detId] : undefined;
        const f = (r as { method?: string }).method === 'manual' ? (x: number, y: number): [number, number] => [x, y] : map.pt;
        const path = new THREE.CurvePath<THREE.Vector3>();
        const pts = r.path.map(([x, y]) => { const p = f(x, y); return w(p[0], p[1]).setY(0.35); });
        for (let i = 1; i < pts.length; i++) path.add(new THREE.LineCurve3(pts[i - 1], pts[i]));
        const sel = !!selected && r.detId === selected;
        const mesh = new THREE.Mesh(new THREE.TubeGeometry(path, Math.max(8, pts.length * 4), sel ? 0.45 : 0.28, 6, false), mat(d?.color ?? '#64748b', anySel && !sel ? 0.25 : 0.9, sel));
        mesh.userData = { run: r };
        markGroup.add(mesh);
      }
    };

    const fly = (b: Box) => {
      if (!map) return;
      const a = map.pt(b[0], b[1]), c = map.pt(b[2], b[3]);
      const target = w((a[0] + c[0]) / 2, (a[1] + c[1]) / 2);
      const span = Math.max(Math.abs(c[0] - a[0]), Math.abs(c[1] - a[1]), 60) * U * 4;
      const dir = camera.position.clone().sub(controls.target).normalize();
      controls.target.copy(target);
      camera.position.copy(target.clone().add(dir.multiplyScalar(span)));
    };
    const setCam = (v: View) => {
      controls.target.set(0, 0, 0);
      // Back off far enough that the whole sheet fits the view's width and height.
      const vt = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      const d = Math.max((W / 2) / (vt * camera.aspect), (H / 2) / vt) * 1.12;
      if (v === 'top') camera.position.set(0, d, 0.01);
      else { const dir = new THREE.Vector3(-0.08, 0.78, 0.62).normalize(); camera.position.copy(dir.multiplyScalar(d * 1.08)); }
    };
    ctl.current = { build, fly, view: setCam };

    doc.getPage(page).then(async (p) => {
      if (off) return;
      map = pageMapper(p, sheet);
      W = map.w * U; H = map.h * U;
      const s = Math.min(TEX_W / map.w, 4);
      const vp = p.getViewport({ scale: s });
      const c = document.createElement('canvas');
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      const g = c.getContext('2d')!;
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      await p.render({ canvasContext: g, viewport: vp }).promise.catch(() => undefined);
      if (off) return;
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      const paper = new THREE.Mesh(new THREE.PlaneGeometry(W, H), new THREE.MeshBasicMaterial({ map: tex }));
      paper.rotation.x = -Math.PI / 2;
      const base = new THREE.Mesh(new THREE.BoxGeometry(W + 1.2, 0.6, H + 1.2), new THREE.MeshStandardMaterial({ color: 0x2f3640 }));
      base.position.y = -0.4;
      sheetGroup.add(base, paper);
      controls.maxDistance = Math.max(W, H) * 3;
      controls.minDistance = 3;
      setCam('tilt');
      build();
      setLoading(false);
    });

    const resize = () => {
      const { clientWidth: cw, clientHeight: ch } = el;
      renderer.setSize(cw, ch);
      camera.aspect = cw / Math.max(1, ch);
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();

    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const pick = (e: PointerEvent) => {
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      return ray.intersectObjects(markGroup.children, false)[0]?.object.userData as { mark?: DrawingMark; run?: DrawingRun } | undefined;
    };
    let downAt: [number, number] | null = null;
    const onMove = (e: PointerEvent) => {
      const hit = pick(e);
      renderer.domElement.style.cursor = hit ? 'pointer' : 'grab';
      props.current.onHover?.(hit ? { detId: hit.mark?.detId ?? hit.run?.detId ?? null, cx: e.clientX, cy: e.clientY, ...hit } : null);
    };
    const onDown = (e: PointerEvent) => { downAt = [e.clientX, e.clientY]; };
    const onUp = (e: PointerEvent) => {
      if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 5) return;
      const hit = pick(e);
      if (hit?.mark) props.current.onSelect?.(hit.mark.detId, hit.mark.box);
      else if (hit?.run) { const xs = hit.run.path.map((p) => p[0]), ys = hit.run.path.map((p) => p[1]); props.current.onSelect?.(hit.run.detId, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]); }
      else props.current.onSelect?.(null);
    };
    const onLeave = () => props.current.onHover?.(null);
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('pointerleave', onLeave);

    let raf = 0;
    const loop = () => { raf = requestAnimationFrame(loop); controls.update(); renderer.render(scene, camera); };
    loop();
    return () => {
      off = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      markGroup.children.forEach((c) => { if (c instanceof THREE.Mesh && c.geometry !== geo) c.geometry.dispose(); });
      sheetGroup.children.forEach((c) => { if (c instanceof THREE.Mesh) { c.geometry.dispose(); const m = c.material as THREE.MeshBasicMaterial; m.map?.dispose(); m.dispose(); } });
      geo.dispose();
      mats.forEach((m) => m.dispose());
      renderer.dispose();
      el.removeChild(renderer.domElement);
    };
  }, [doc, page, sheet]);

  useEffect(() => { ctl.current?.build(); }, [marks, runs, dets, show, selected]);
  useEffect(() => { if (focus && focus.page === page) ctl.current?.fly(focus.box); }, [focus?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="plan3d" ref={host}>
      <div className="plan-tools">
        <div className="seg" role="group" aria-label="Camera">
          <button className={view === 'tilt' ? 'on' : ''} onClick={() => { setView('tilt'); ctl.current?.view('tilt'); }}>Tilted</button>
          <button className={view === 'top' ? 'on' : ''} onClick={() => { setView('top'); ctl.current?.view('top'); }}>Top</button>
        </div>
        <span className="muted small hide-sm">Taller = approved · short red = rejected</span>
      </div>
      {loading && <div className="pdfsheet-loading">Building the 3D sheet…</div>}
    </div>
  );
}
