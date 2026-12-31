// The Building view: the whole job as a see-through 3D building. Reviewers fly over it or walk inside, keep or remove
// what the AI found, and measure, count and pin notes (with photos) that save to the takeoff and flow into the estimate.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { analyze, isCircuitDevice, legTo, pathToPanel, r1, reviewIssue, spotId, TBD, wiresIn, settingsOf, type Issue, type Route } from '@/api/electrical';
import { acceptedRoutes, buildNeeds, circuitName, decide, signalPaths, type Need } from '@/api/needs';
import { NeedsPanel, WireCard, type NeedActions } from './NeedsPanel';
import { useRole } from '@/lib/role';
import { downloadText } from '@/lib/quickbooks';
import { toDxf, toObj, toRunsCsv } from './exportModel';
import documentsApi from '@/api/documents';
import type { RefModel, RefTrade } from '@/api/types';
import { formatOf, modelClashes, TRADES, TRADE_COLOR } from './refModels';
import { primeModel, readModelFile, useRefModels } from './useRefModels';
import { RefModelsPanel } from './RefModelsPanel';
import { ChecksPanel, ItemProperties, ViewsPanel, issueColor, RoomsPanel } from './ModelPanels';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  Box, Camera, Check, ChevronDown, ChevronUp, Crosshair, DoorOpen, Eye, EyeOff, Footprints, Hash, Layers, MoreHorizontal, Palette, LogOut, MapPin, Minus, MousePointer2, Plus,
  AlertCircle, ListChecks, ShieldCheck, Video, Building2, RotateCcw, Ruler, Search, Send, Settings2, Trash2, Undo2, X, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Columns2, Image as ImageIcon,
} from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import type { BuildingData, BuildingView3D, ElectricalData, BuildingDim, BuildingNote, Detection, Measure, MeasureMark, Photo, Takeoff } from '@/api/types';
import { measureQty } from '@/api';
import { num } from '@/lib/format';
import type { Kind, P3, PlanModel } from '../plan/model';
import { sheetLabel, type Drawing } from '../pdf/drawing';
import { demoScene } from './demo';
import { isDemoTakeoff, resetDemoTakeoff } from '@/api/demoTakeoff';
import { BuildingEngine, type ColorMode, type FloorSel, type HoverInfo, type Spot, type Tool, type WalkInfo, type WallMode } from './engine';
import {
  colorOf, floorName, NOT_A_FLOOR, fromPlan, ftIn, withCounted, withHandSpots, withPanels, kindLabel, LAYER_LABEL, mountZ, pageFloor, planPages, TYPE_COLOR,
  type BFloor, type BItem, type BScene, type Layer, roomLabel, type BRoom } from './scene';
import { usePdfScene } from './useScene';
import './building.css';
import { floorWords } from '@/api/rooms';

export type BuildingSource = { kind: 'pdf'; drawing: Drawing } | { kind: 'sample'; model: PlanModel };

const COUNT_KINDS: { key: string; label: string; kind: Kind; match: RegExp }[] = [
  { key: 'recep', label: 'Receptacle', kind: 'receptacle', match: /^(?!.*gfci).*(duplex|receptacle)/i },
  { key: 'gfci', label: 'GFCI', kind: 'gfci', match: /gfci (duplex )?receptacle|receptacle.*gfci/i },
  { key: 'switch', label: 'Switch', kind: 'switch', match: /^(?!.*(disconnect|transfer)).*switch/i },
  { key: 'light', label: 'Light', kind: 'troffer', match: /troffer|fixture|light/i },
  { key: 'jbox', label: 'Junction box', kind: 'junction', match: /junction|j-box|4" ?sq/i },
  { key: 'exit', label: 'Exit sign', kind: 'exit', match: /exit/i },
];
const MARK_TYPES: Record<BuildingNote['type'], { label: string; color: string }> = {
  issue: { label: 'Problem', color: '#ff5468' }, missing: { label: 'Missing item', color: '#ffb547' }, note: { label: 'Note', color: '#5fe3ff' }, ok: { label: 'Looks good', color: '#5cff7a' },
};
const DIM_COLORS = ['#ff6b6b', '#ffd166', '#06d6a0', '#4cc9f0', '#c77dff', '#ff9f1c'];
const STATUS_TXT: Record<Detection['status'], string> = { pending: 'To check', approved: 'Kept', rejected: 'Removed' };
const WIRE_NAME = 'Wire run (Building view)';
const uid = () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
const len3 = (pts: P3[]) => pts.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1], p[2] - pts[i][2]), 0);
const when = (iso?: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '');

/** Shrinks a phone photo before it's saved, so notes stay quick to load on site. */
async function shrinkPhoto(file: File): Promise<string> {
  try {
    const img = await createImageBitmap(file);
    const s = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.8);
  } catch {
    return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(file); });
  }
}

/** Search like a person asks: "receptacles in 102", "to check on level 2", "homeruns", "removed lights". */
const WORDS: [RegExp, (i: { kind: Kind; layer: Layer }) => boolean][] = [
  [/^(receptacles?|outlets?|plugs?|recep)$/, (i) => i.kind === 'receptacle' || i.kind === 'gfci'],
  [/^gfcis?$/, (i) => i.kind === 'gfci'],
  [/^(lights?|fixtures?|troffers?|lighting)$/, (i) => i.kind === 'troffer'],
  [/^switch(es)?$/, (i) => i.kind === 'switch'],
  [/^exits?$/, (i) => i.kind === 'exit'],
  [/^panels?$/, (i) => i.kind === 'panel' || i.kind === 'breaker'],
  [/^(boxes|box|jbox|junction|connectors?|splices?|fittings?)$/, (i) => i.layer === 'boxes'],
  [/^(wires?|wiring|branch)$/, (i) => i.layer === 'wires' || i.layer === 'homeruns'],
  [/^conduits?$/, (i) => i.kind === 'conduit'],
  [/^(homeruns?|feeders?)$/, (i) => i.layer === 'homeruns'],
  [/^(ground|grounding)$/, (i) => ['groundrod', 'groundring', 'groundwire'].includes(i.kind)],
];
interface Found { detId: string; name: string; n: number; floors: number[]; ids: string[] }
function runSearch(q: string, scene: BScene, dets: Record<string, Detection>): { found: Found[]; why: string } {
  let s = ` ${q.toLowerCase().trim()} `;
  if (!s.trim()) return { found: [], why: '' };
  let floor: number | null = null, room: string | null = null, status: Detection['status'] | null = null;
  s = s.replace(/\b(?:on\s+)?(?:level|floor|lvl|l)\s*(\d+)\b/, (_, n) => { floor = +n; return ' '; });
  s = s.replace(/\bbasement\b/, () => { floor = 0; return ' '; });
  s = s.replace(/\b(?:in|room|rm)\s+([a-z0-9-]+)\b/, (_, r) => { room = r; return ' '; });
  s = s.replace(/\b(to check|to review|pending|unchecked|review)\b/, () => { status = 'pending'; return ' '; });
  s = s.replace(/\b(kept|approved|keep)\b/, () => { status = 'approved'; return ' '; });
  s = s.replace(/\b(removed|rejected|remove)\b/, () => { status = 'rejected'; return ' '; });
  const words = s.split(/\s+/).filter((w) => w && !['the', 'all', 'show', 'me', 'on', 'of', 'and', 'in', 'find'].includes(w));
  const kindTests = words.map((w) => WORDS.find(([re]) => re.test(w))?.[1]);
  const rest = words.filter((_, i) => !kindTests[i]);
  const tests = kindTests.filter(Boolean) as ((i: { kind: Kind; layer: Layer }) => boolean)[];
  const by = new Map<string, Found>();
  const take = (detId: string | null, x: { kind: Kind; layer: Layer; floor: number; room?: string; id: string }) => {
    if (!detId) return;
    const d = dets[detId];
    if (!d) return;
    if (floor !== null && x.floor !== floor) return;
    if (status && d.status !== status) return;
    if (room && !(x.room ?? '').toLowerCase().includes(room)) return;
    if (tests.length && !tests.some((t) => t(x))) return;
    if (rest.length && !rest.every((w) => d.name.toLowerCase().includes(w) || kindLabel(x.kind).toLowerCase().includes(w))) return;
    const f = by.get(detId) ?? { detId, name: d.name, n: 0, floors: [], ids: [] };
    f.n++;
    f.ids.push(x.id);
    if (!f.floors.includes(x.floor)) f.floors.push(x.floor);
    by.set(detId, f);
  };
  scene.items.forEach((i) => take(i.detId, i));
  scene.runs.forEach((r) => take(r.detId, { ...r, room: undefined }));
  const bits = [status ? STATUS_TXT[status as Detection['status']].toLowerCase() : '', floor !== null ? floorName(floor) : '', room ? `room ${room}` : ''].filter(Boolean);
  return { found: [...by.values()].sort((a, b) => b.n - a.n), why: bits.join(' · ') };
}

/** Pins an HTML label to a point in the model; the engine keeps it in place as the camera moves. */
function Anchor({ eng, k, at, className, always, children, onClick, title }: { eng: BuildingEngine | null; k: string; at: Spot; className: string; always?: boolean; children: ReactNode; onClick?: () => void; title?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!eng) return;
    eng.anchor(k, ref.current, at, always);
    return () => eng.anchor(k, null);
  }, [eng, k, at.floor, at.x, at.y, at.z, always]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div ref={ref} className={`bv-anchor ${className}`} style={{ visibility: 'hidden' }} onClick={onClick} title={title} role={onClick ? 'button' : undefined}>{children}</div>;
}

async function renderSheet(doc: PDFDocumentProxy, page: number, maxPx: number) {
  const p = await doc.getPage(page);
  const vp1 = p.getViewport({ scale: 1 });
  const s = Math.min(maxPx / Math.max(vp1.width, vp1.height), 4);
  const vp = p.getViewport({ scale: s });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  await p.render({ canvasContext: g, viewport: vp }).promise.catch(() => undefined);
  // Dim and tint the sheet so the model's colors stay the brightest thing on screen.
  g.globalCompositeOperation = 'multiply';
  g.fillStyle = '#86a6be';
  g.fillRect(0, 0, c.width, c.height);
  return c;
}

type Undo = { label: string; run: () => void | Promise<unknown> };

export default function BuildingView({ t, source, selected, onSelect, onStatus, onNext, onDetails, locked, page, onPage, split, onSplit }: {
  t: Takeoff; source: BuildingSource; selected: string | null; onSelect: (detId: string | null) => void;
  onStatus: (s: Detection['status']) => void; onNext: () => void; locked: boolean;
  /** Opens the line in the sheet view, where its quantity and price match are edited. */
  onDetails?: () => void;
  /** Linked with the sheet view: the floor follows the sheet, and picking a floor turns to its sheet. */
  page?: number; onPage?: (p: number) => void; split?: boolean; onSplit?: (on: boolean) => void;
}) {
  const account = useAccount().data;
  const me = account?.user.name ?? 'You';
  const commodities = useList('commodities').data;
  const saveB = useAction(api.takeoffs.saveBuilding, { silentError: true });
  const saveM = useAction(api.takeoffs.saveMeasures, { silentError: true });
  const push = useAction(api.takeoffs.pushMeasures, { success: (n) => `Sent ${n} item${n === 1 ? '' : 's'} to the takeoff` });
  const updDet = useAction(api.takeoffs.updateDetection);
  const resetDemo = useAction(resetDemoTakeoff, { success: 'The demo is back to the start' });
  const [resetArmed, setResetArmed] = useState(false);
  useEffect(() => { if (!resetArmed) return; const k = setTimeout(() => setResetArmed(false), 3500); return () => clearTimeout(k); }, [resetArmed]);

  const dets = useMemo(() => Object.fromEntries(t.detections.map((d) => [d.id, d])), [t.detections]);
  const [building, setBuilding] = useState<BuildingData>(t.building ?? {});
  const [measures, setMeasures] = useState<Measure[]>(t.measures ?? []);
  const pendingB = useRef(0), pendingM = useRef(0);
  useEffect(() => { if (!pendingB.current) setBuilding(t.building ?? {}); }, [t.building]);
  useEffect(() => { if (!pendingM.current) setMeasures(t.measures ?? []); }, [t.measures]);
  const [saving, setSaving] = useState<'saving' | 'saved' | 'error' | null>(null);

  const pdfScene = usePdfScene(t, source.kind === 'pdf' ? source.drawing : null, dets, building);
  const sampleModel = source.kind === 'sample' ? source.model : null;
  const demo = isDemoTakeoff(t.id);
  const sampleScene = useMemo(() => (sampleModel ? withHandSpots(demo ? demoScene(building.ceilings) : fromPlan(sampleModel, building), t, building) : null), [sampleModel, demo, building.ceilings, building.takenOut, t.measures, t.detections]); // eslint-disable-line react-hooks/exhaustive-deps
  const drawnScene = source.kind === 'pdf' ? pdfScene : sampleScene;
  // Panels the estimator put in place stand in the model like any other.
  const scene = useMemo(() => (drawnScene ? withPanels(drawnScene, t.electrical) : null), [drawnScene, t.electrical?.nodes]); // eslint-disable-line react-hooks/exhaustive-deps
  // The circuit chain on this model: worked-out runs to draw, and the model check (with the coordination checks).
  const sched = useQuery({ queryKey: ['panelSchedules', t.id], queryFn: () => api.takeoffs.panelSchedules(t.id) });
  const elec = useMemo(() => (scene ? analyze(withCounted(scene, measures), t.electrical, sched.data ?? [], t.detections) : null), [scene, measures, t.electrical, sched.data, t.detections]);
  const saveElec = useAction(api.takeoffs.saveElectrical, { success: 'Saved' });
  const saveWiring = useAction(api.takeoffs.saveElectrical);
  const spots = useAction(api.takeoffs.reviewMarks);
  const needs = useMemo(() => (elec ? buildNeeds(elec.net, elec.data, elec.routes, t.detections, { sized: elec.sized, offPlan: scene?.offPlan, offRuns: scene?.offRuns, sheetName: (p) => (source.kind === 'pdf' ? sheetLabel(p, source.drawing.sheets.get(p)) : `page ${p}`) }) : []), [elec, t.detections, scene?.offPlan, scene?.offRuns]); // eslint-disable-line react-hooks/exhaustive-deps
  const floorsSorted = useMemo(() => [...(scene?.floors ?? [])].sort((a, b) => b.lvl - a.lvl), [scene]);
  const floorBy = useCallback((l: number) => scene?.floors.find((f) => f.lvl === l), [scene]);

  const host = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const [eng, setEng] = useState<BuildingEngine | null>(null);
  const [tool, setToolS] = useState<Tool>('select');
  const [colorMode, setColorMode] = useState<ColorMode>('type');
  const [floor, setFloor] = useState<FloorSel>('all');
  const [layers, setLayers] = useState<Record<Layer, boolean>>({ existing: true, signal: true, devices: true, boxes: true, wires: true, homeruns: true });
  const [walls, setWalls] = useState<WallMode>('ghost');
  const [added, setAdded] = useState(true);
  const [showRemoved, setShowRemoved] = useState(false);
  const [only, setOnly] = useState<Set<string> | null>(null);
  const [isolate, setIsolate] = useState(false);
  const [q, setQ] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [walk, setWalk] = useState<WalkInfo>({ walking: false, floor: -1, zoom: 1, where: '' });
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const [panel, setPanel] = useState<'added' | 'setup' | 'layers' | 'checks' | 'views' | 'trades' | 'rooms' | 'needs' | null>(null);
  const [more, setMore] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [pickedNeed, setPickedNeed] = useState<string | null>(null);
  const [pickedWire, setPickedWire] = useState<string | null>(null);
  // What the next tap on the model does, when a fix asks for a spot or an item.
  const [placing, setPlacing] = useState<{ kind: 'spot' | 'one'; detId: string } | { kind: 'out'; detId: string } | { kind: 'panel'; nodeId: string; name: string } | { kind: 'end'; key: string } | null>(null);
  const [pickedIssue, setPickedIssue] = useState<string | null>(null);
  const [selItemId, setSelItemId] = useState<string | null>(null);
  const [showCalc, setShowCalc] = useState(true);
  const navTo = useNavigate();
  const [toast, setToast] = useState<string | null>(null);
  const [countKind, setCountKind] = useState(COUNT_KINDS[0].key);
  const [markType, setMarkType] = useState<BuildingNote['type']>('issue');
  const [markText, setMarkText] = useState('');
  const [markPhotos, setMarkPhotos] = useState<Photo[]>([]);
  const [draftPts, setDraftPts] = useState<{ floor: number; pts: P3[] } | null>(null);
  const [wireTarget, setWireTarget] = useState<string>('new');
  const [openNote, setOpenNote] = useState<string | null>(null);
  const [bigPhoto, setBigPhoto] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [undo, setUndo] = useState<Undo[]>([]);
  const undoing = useRef(false);
  const selFrom3d = useRef(false);

  const flash = useCallback((m: string) => { setToast(m); window.clearTimeout((flash as unknown as { h?: number }).h); (flash as unknown as { h?: number }).h = window.setTimeout(() => setToast(null), 2800); }, []);

  /* ------------------------------------------------------------ saving + undo */
  const buildingNow = useRef(building);
  buildingNow.current = building;
  const saveBuilding = useCallback((next: BuildingData, label?: string) => {
    if (locked) { flash('This takeoff is signed off. The Building view is read-only.'); return; }
    const prev = buildingNow.current;
    if (label && !undoing.current) setUndo((u) => [...u.slice(-49), { label, run: () => saveBuilding(prev) }]);
    buildingNow.current = next;
    setBuilding(next);
    pendingB.current++;
    setSaving('saving');
    window.clearTimeout((saveBuilding as unknown as { h?: number }).h);
    (saveBuilding as unknown as { h?: number }).h = window.setTimeout(() => {
      saveB.run(t.id, next).then(() => setSaving('saved'), () => { setSaving('error'); flash('Couldn\'t save. Check your connection; your work is still here.'); }).finally(() => { pendingB.current = 0; });
    }, 600);
  }, [locked, t.id, saveB, flash]);
  const measuresNow = useRef(measures);
  measuresNow.current = measures;
  const saveMeasures = useCallback((next: Measure[], label?: string) => {
    if (locked) { flash('This takeoff is signed off. Measurements are locked.'); return; }
    const prev = measuresNow.current;
    if (label && !undoing.current) setUndo((u) => [...u.slice(-49), { label, run: () => saveMeasures(prev) }]);
    measuresNow.current = next;
    setMeasures(next);
    pendingM.current++;
    setSaving('saving');
    window.clearTimeout((saveMeasures as unknown as { h?: number }).h);
    (saveMeasures as unknown as { h?: number }).h = window.setTimeout(() => {
      saveM.run(t.id, next, t.scales ?? {}).then(() => setSaving('saved'), () => { setSaving('error'); flash('Couldn\'t save. Check your connection; your work is still here.'); }).finally(() => { pendingM.current = 0; });
    }, 600);
  }, [locked, t.id, t.scales, saveM, flash]);

  // Every Keep / Remove, wherever it was made (here, the sheet view, or a shortcut), can be undone.
  const lastStatus = useRef<Record<string, Detection['status']>>({});
  useEffect(() => {
    const prev = lastStatus.current;
    const now: Record<string, Detection['status']> = {};
    const changes: Undo[] = [];
    for (const d of t.detections) {
      now[d.id] = d.status;
      const was = prev[d.id];
      if (was && was !== d.status && !undoing.current) changes.push({ label: `${d.status === 'approved' ? 'Keep' : d.status === 'rejected' ? 'Remove' : 'Reset'}: ${d.name}`, run: () => updDet.run(t.id, d.id, { status: was }) });
    }
    lastStatus.current = now;
    if (changes.length) setUndo((u) => [...u.slice(-49), ...changes]);
  }, [t.detections]); // eslint-disable-line react-hooks/exhaustive-deps

  const doUndo = useCallback(async () => {
    const last = undo[undo.length - 1];
    if (!last) return;
    setUndo((u) => u.slice(0, -1));
    undoing.current = true;
    try { await last.run(); } finally { window.setTimeout(() => { undoing.current = false; }, 50); }
    flash(`Undid ${last.label.charAt(0).toLowerCase()}${last.label.slice(1)}`);
  }, [undo, flash]);

  /* ------------------------------------------------------------ engine */
  const cb = useRef({
    select: (detId: string | null, itemId?: string) => { void detId; void itemId; },
    measured: (_f: number, _p: P3[]) => {},
    count: (_s: Spot) => {},
    mark: (_s: Spot, _i?: string) => {},
    wire: (_r: string) => {},
  });
  useEffect(() => {
    const e = new BuildingEngine(host.current!, overlay.current!, {
      select: (d, itemId) => cb.current.select(d, itemId),
      hover: (h) => setHover(h),
      measured: (f, p) => cb.current.measured(f, p),
      count: (s) => cb.current.count(s),
      mark: (s, i) => cb.current.mark(s, i),
      wire: (r) => cb.current.wire(r),
      walk: (w) => setWalk(w),
      toast: (m) => flash(m),
    });
    setEng(e);
    (window as unknown as { __building?: BuildingEngine }).__building = e;
    return () => { e.dispose(); setEng(null); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (eng && scene) eng.setData(scene); }, [eng, scene]);
  // Each floor's sheet is drawn on its slab (PDF jobs).
  const texKey = scene?.floors.map((f) => `${f.lvl}:${f.page}`).join('|');
  useEffect(() => {
    if (!eng || !scene || source.kind !== 'pdf' || !source.drawing.doc) return;
    let off = false;
    const doc = source.drawing.doc;
    const max = scene.floors.length > 4 ? 2048 : 3072;
    (async () => {
      for (const f of scene.floors) {
        if (off || !f.page) continue;
        const c = await renderSheet(doc, f.page, max).catch(() => null);
        if (!off) eng.setTexture(f.lvl, c);
      }
    })();
    return () => { off = true; };
  }, [eng, texKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const status = useMemo(() => Object.fromEntries(t.detections.map((d) => [d.id, d.status])), [t.detections]);
  const lineColor = useMemo(() => Object.fromEntries(t.detections.map((d) => [d.id, d.color])), [t.detections]);
  const onlySet = useMemo(() => (isolate && selected && scene ? new Set([...scene.items, ...scene.runs].filter((x) => x.detId === selected).map((x) => x.id)) : only), [isolate, selected, only, scene]);

  // Selection from anywhere (Next, the sheet view, the list) flies the camera to it.
  useEffect(() => {
    if (!eng || !selected || !scene) return;
    if (selFrom3d.current) { selFrom3d.current = false; return; }
    const lvl = eng.floorOfDet(selected);
    if (lvl !== null && floor !== 'all' && floor !== lvl) setFloor(lvl);
    eng.focus(selected);
  }, [eng, selected, scene]); // eslint-disable-line react-hooks/exhaustive-deps

  // Linked with the sheet: the floor follows the sheet shown beside it.
  useEffect(() => {
    if (!split || !page || source.kind !== 'pdf' || !scene) return;
    const f = scene.floors.find((x) => x.pages.includes(page));
    if (f && floor !== f.lvl) setFloor(f.lvl);
  }, [page, split, scene]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickFloor = (v: FloorSel) => {
    setFloor(v);
    if (v !== 'all' && onPage) { const f = floorBy(v); if (f?.page && f.page !== page) onPage(f.page); }
    window.setTimeout(() => eng?.earth(900), 0);
  };

  const setTool = useCallback((x: Tool) => { setToolS(x); eng?.setTool(x); setDraftPts(null); setPlacing(null); }, [eng]);
  const ck = COUNT_KINDS.find((c) => c.key === countKind)!;
  useEffect(() => { if (eng) eng.countColor = TYPE_COLOR[ck.kind]; }, [eng, ck]);
  useEffect(() => { if (eng) eng.markColor = placing ? (placing.kind === 'out' ? '#ff5468' : '#5fe3ff') : MARK_TYPES[markType].color; }, [eng, markType, placing]);

  const spotPage = (f: BFloor | undefined, x: number, y: number): { page: number; pt: [number, number] } => ({ page: f?.page ?? page ?? 1, pt: [Math.round(x * (f?.ppf ?? 1) * 100) / 100, Math.round(y * (f?.ppf ?? 1) * 100) / 100] });
  const commodityFor = (re: RegExp) => commodities.find((c) => re.test(c.name))?.id ?? null;

  cb.current.select = (d, itemId) => { selFrom3d.current = !!d; setSelItemId(itemId ?? null); onSelect(d); setOpenNote(null); setPickedWire(null); if (panel === 'needs' && d) setPickedNeed(null); };
  cb.current.wire = (r) => { setPickedWire(r); onSelect(null); setSelItemId(null); setOpenNote(null); setPickedNeed(null); };

  /* ------------------------------------------------------------ circuit runs, model check, views */
  const circuitColor = useCallback((cid: string | null) => {
    const PAL = ['#4cc9f0', '#ffd166', '#7ae582', '#ff8fab', '#b388ff', '#ff9a5c', '#2ec4b6', '#f4a261', '#c3c9ff', '#ff5d5d'];
    const i = elec ? elec.data.circuits.findIndex((c) => c.id === cid) : -1;
    return i < 0 ? '#e2e8f0' : PAL[i % PAL.length];
  }, [elec]);
  // Panel-circuit (or feeder destination) for a homerun/feeder, same "Panel-Circuit" convention as the Circuits page,
  // so the wire reads its identity in 3D without a click. Branch wire stays unlabeled to keep the view uncluttered.
  const routeLabel = useCallback((r: Route): string | undefined => {
    if (!elec || r.kind === 'branch') return undefined;
    if (r.kind === 'feeder') return elec.data.nodes.find((n) => n.id === r.nodeId)?.name;
    const c = elec.data.circuits.find((c) => c.id === r.circuitId);
    if (!c) return undefined;
    const panel = elec.data.nodes.find((n) => n.id === c.nodeId)?.name ?? '?';
    return `${panel}-${c.ckt}`;
  }, [elec]);
  useEffect(() => {
    if (!eng || !elec) return;
    // Solid: drawn on the sheets or accepted. Dashed: suggested. Nothing on a circuit is left without its wire.
    const settled = new Set(acceptedRoutes(elec.routes, elec.data).map((r) => r.id));
    const nameOf = (id: string | null) => t.detections.find((d) => d.id === id)?.name ?? '';
    eng.setCalcRuns([
      ...elec.routes.map((r) => ({ id: r.id, floor: r.floor, pts: r.pts, color: r.kind === 'feeder' ? '#ff4fd8' : circuitColor(r.circuitId), width: r.kind === 'whip' ? 0.05 : r.kind === 'branch' ? 0.07 : 0.13, dim: r.status === 'open' || r.status === 'proposed', dash: r.status === 'suggested' && r.basis === 'calculated' && !settled.has(r.id), label: r.kind === 'whip' ? undefined : routeLabel(r) })),
      ...needs.filter((n) => n.end?.to && n.end.sure).map((n) => ({ id: `join:${n.end!.key}`, floor: n.end!.run.floor, pts: legTo(n.end!.at, n.end!.to!), color: '#ffb547', width: 0.13, dash: true })),
      ...(layers.signal ? signalPaths(elec.net, nameOf).map((p) => ({ id: p.id, floor: p.floor, pts: p.pts, color: p.system === 'fire alarm' ? '#ff5d5d' : '#5eead4', width: 0.045 })) : []),
    ]);
  }, [eng, elec, needs, circuitColor, routeLabel, scene, layers.signal]); // eslint-disable-line react-hooks/exhaustive-deps
  // The picked device's way back to its panel, or every wire of the picked circuit, stands out from the rest.
  const traced = useMemo<Route[]>(() => {
    if (!elec) return [];
    if (selItemId && selected) return pathToPanel(elec.routes, selItemId);
    const cid = pickedWire ? elec.routes.find((r) => r.id === pickedWire)?.circuitId : panel === 'needs' ? needs.find((n) => n.key === pickedNeed)?.circuitId : null;
    if (cid) return elec.routes.filter((r) => r.circuitId === cid);
    return pickedWire ? elec.routes.filter((r) => r.id === pickedWire) : [];
  }, [elec, needs, selItemId, selected, pickedWire, pickedNeed, panel]);
  useEffect(() => { eng?.setTrace(traced.map((r) => ({ floor: r.floor, pts: r.pts, color: r.kind === 'feeder' ? '#ff8ae6' : '#ffffff' }))); }, [eng, traced, scene]);
  // While one suggestion is open, the devices it isn't about step back.
  const lit = useMemo(() => { if (onlySet || panel !== 'needs' || placing) return onlySet; const n = needs.find((x) => x.key === pickedNeed); return n?.itemIds.length ? new Set(n.itemIds) : onlySet; }, [onlySet, panel, placing, needs, pickedNeed]);
  useEffect(() => { eng?.setState({ status, lineColor, colorMode, floor, layers, walls, added, showRemoved, selected, only: lit }); }, [eng, scene, status, lineColor, colorMode, floor, layers, walls, added, showRemoved, selected, lit]);
  useEffect(() => { eng?.showCalcRuns(showCalc); }, [eng, showCalc]);
  /* ------------------------------------------------------------ models from other trades */
  const refModels = useMemo(() => building.refModels ?? [], [building.refModels]);
  const { placed: refMeshes, state: refState } = useRefModels(refModels);
  const [trades, setTrades] = useState<Record<RefTrade, boolean>>(() => Object.fromEntries(TRADES.map((x) => [x, true])) as Record<RefTrade, boolean>);
  const [addingRef, setAddingRef] = useState(false);
  useEffect(() => { eng?.setRefModels(refMeshes.map((m) => ({ ...m, color: TRADE_COLOR[m.trade] })), trades); }, [eng, scene, refMeshes]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { eng?.showTrades(trades); }, [eng, trades]);
  const tradeCounts = useMemo(() => Object.fromEntries(TRADES.map((x) => [x, refMeshes.filter((m) => m.trade === x).length])) as Record<RefTrade, number>, [refMeshes]);
  // Runs through a beam, duct or pipe of a model that's shown.
  const clashIssues = useMemo<Issue[]>(() => {
    if (!elec || !refMeshes.length) return [];
    const shownMeshes = refMeshes.filter((m) => trades[m.trade]);
    const ox = (l: number) => floorBy(l)?.dx ?? 0, oy = (l: number) => floorBy(l)?.dy ?? 0;
    return modelClashes(elec.routes.map((r) => (ox(r.floor) || oy(r.floor) ? { ...r, pts: r.pts.map((p) => [p[0] + ox(r.floor), p[1] + oy(r.floor), p[2]] as P3) } : r)), (l) => floorBy(l)?.elev ?? 0, shownMeshes).map((c) => ({
      key: c.key, kind: 'model_clash', level: 'warning', title: 'Run hits another trade\'s model',
      detail: `Passes through ${c.object} (${c.trade}). Check it on site or move the run; the check uses each object's box, so a round duct or sloped pipe may only be close.`,
      refs: [c.routeId, ...(c.circuitId ? [c.circuitId] : [])], floor: c.floor, at: [c.at[0] - ox(c.floor), c.at[1] - oy(c.floor), c.at[2]],
    }));
  }, [elec, refMeshes, trades, floorBy]);
  const allIssues = useMemo(() => (elec ? [...elec.issues, ...clashIssues] : []), [elec, clashIssues]);
  const addRefModel = async (file: File, trade: RefTrade, units: RefModel['units']) => {
    const format = formatOf(file.name);
    if (!format) { flash('Pick an IFC, GLB, glTF or OBJ file'); return; }
    setAddingRef(true);
    try {
      // Read it first, so a file that can't be read is never stored.
      const raw = await readModelFile(format, file);
      if (!raw.length) { flash('No 3D objects were found in that file'); return; }
      const doc = await documentsApi.upload({ file, fileName: file.name, projectId: isDemoTakeoff(t.id) ? undefined : t.projectId, name: file.name.replace(/\.[^.]+$/, ''), note: 'Model from another trade, shown in the Building view' });
      primeModel(doc.id, format, raw);
      const m: RefModel = { id: uid(), name: doc.name, fileName: file.name, format, documentId: doc.id, trade, units: format === 'obj' ? units : 'm', offset: [0, 0, 0], rotateDeg: 0, visible: true, objects: raw.length, by: me, at: new Date().toISOString() };
      saveBuilding({ ...building, refModels: [...refModels, m] }, `Add model ${m.name}`);
      flash(`Added ${m.name}: ${raw.length} objects`);
    } catch (e) {
      flash(`Couldn't read that model: ${e instanceof Error ? e.message : 'unknown error'}`);
    } finally { setAddingRef(false); }
  };
  const issueState = (k: string) => elec?.data.issues?.[k]?.status ?? 'open';
  useEffect(() => {
    if (!eng || !elec) return;
    const list = panel === 'checks' ? allIssues.filter((i) => i.at && i.floor != null && (issueState(i.key) === 'open' || i.key === pickedIssue)) : allIssues.filter((i) => i.key === pickedIssue && i.at && i.floor != null);
    const asks = needs.filter((n) => n.at && n.floor != null && (n.key === pickedNeed || (n.choose && n.kind !== 'wiring' && panel === 'needs')));
    eng.setMarkers([...list.map((i) => ({ key: i.key, floor: i.floor!, x: i.at![0], y: i.at![1], z: i.at![2], color: issueColor(i), big: i.key === pickedIssue })),
      ...asks.map((n) => ({ key: n.key, floor: n.floor!, x: n.at![0], y: n.at![1], z: n.at![2], color: n.choose ? '#ffb547' : '#5fe3ff', big: n.key === pickedNeed }))]);
  }, [eng, elec, allIssues, needs, pickedNeed, panel, pickedIssue, scene]); // eslint-disable-line react-hooks/exhaustive-deps
  /* ------------------------------------------------------------ what needs attention */
  const saveWires = (next: ElectricalData, label: string, after?: string) => {
    if (!elec || locked) return;
    const was = structuredClone(t.electrical ?? { nodes: [], circuits: [], links: {} }) as ElectricalData;
    void saveWiring.run(t.id, next).then(() => {
      if (!undoing.current) setUndo((u) => [...u.slice(-49), { label, run: () => saveWiring.run(t.id, was) }]);
      if (after) flash(after);
    }, () => undefined);
  };
  const stamp = () => new Date().toISOString();
  const pickNeed = (n: Need) => {
    setPickedNeed(n.key); setPickedWire(null); onSelect(null); setSelItemId(null);
    // One floor at a time, so the floor above doesn't cover what it is about.
    if (n.floor != null && floor !== n.floor && (scene?.floors.length ?? 1) > 1) setFloor(n.floor);
    if (n.floor == null || !n.at) return;
    // Far enough back to take in everything it is about.
    const its = (scene?.items ?? []).filter((i) => n.itemIds.includes(i.id) && i.floor === n.floor);
    const xs = [...its.map((i) => i.x), n.at[0]], ys = [...its.map((i) => i.y), n.at[1]];
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    eng?.focusSpot(n.kind === 'wiring' || n.kind === 'end' ? { floor: n.floor, x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: n.at[2] } : { floor: n.floor, x: n.at[0], y: n.at[1], z: n.at[2] }, Math.max(26, Math.hypot(x1 - x0, y1 - y0) * 1.3), window.innerWidth > 1100 ? 430 : 0);
  };
  const begin = (p: NonNullable<typeof placing>, lvl?: number | null) => { if (locked) return; if (floor === 'all' && scene && scene.floors.length > 1) setFloor(lvl ?? scene.floors[0].lvl); setTool('mark'); setPlacing(p); setPanel(null); if (walk.walking === false) window.setTimeout(() => eng?.top(), 0); };
  const act: NeedActions = {
    accept: (ids) => elec && saveWires(decide(elec.data, ids, 'accepted', me, stamp()), `Accept wiring on ${ids.length} circuit${ids.length === 1 ? '' : 's'}`, ids.length === 1 ? 'Accepted. Its wires are now solid.' : `Accepted ${ids.length} circuits.`),
    ignore: (ids) => elec && saveWires(decide(elec.data, ids, 'ignored', me, stamp()), 'Ignore suggested wiring', 'Left out. It won\'t be priced.'),
    reset: (ids) => elec && saveWires(decide(elec.data, ids, null, me, stamp()), 'Back to a suggestion'),
    change: (cid, x) => {
      if (!elec) return;
      const s = settingsOf(elec.data);
      saveWires({ ...elec.data, approved: null, circuits: elec.data.circuits.map((c) => {
        if (c.id !== cid) return c;
        const { wires: _w, wire: _s, decision: _d, ...rest } = c; void _w; void _s; void _d;
        return { ...rest, nodeId: x.nodeId, ckt: x.ckt, source: 'manual' as const, ...(x.wires !== wiresIn({ poles: c.poles }, s) ? { wires: x.wires } : {}), ...(x.wire !== s.branchWire ? { wire: x.wire } : {}), decision: { status: 'accepted' as const, by: me, at: stamp() } };
      }) }, 'Change wiring', 'Changed and accepted.');
    },
    joinEnd: (n, itemId) => { if (elec && n.end) saveWires({ ...elec.data, approved: null, joins: { ...(elec.data.joins ?? {}), [n.end.key]: { to: itemId, by: me, at: stamp() } } }, itemId ? 'Connect a wire' : 'Leave a wire end open', itemId ? 'Connected.' : 'Left as it is.'); },
    pickEnd: (n) => n.end && begin({ kind: 'end', key: n.end.key }, n.floor),
    place: (n) => n.detId && begin({ kind: 'spot', detId: n.detId }, n.floor),
    takeOut: (n) => { if (!n.detId) return; begin({ kind: 'out', detId: n.detId }, n.floor); setOnly(new Set(n.itemIds)); },
    matchTable: (n) => {
      const d = n.detId ? dets[n.detId] : undefined;
      if (!d) return;
      const was = d.qty, qty = Math.max(0, n.kind === 'place' ? d.qty - n.n : d.qty + n.n);
      void updDet.run(t.id, d.id, { qty }).then(() => { setUndo((u) => [...u.slice(-49), { label: `Quantity of ${d.name}`, run: () => updDet.run(t.id, d.id, { qty: was }) }]); flash(`The table now says ${qty}.`); }, () => undefined);
    },
    placePanel: (n) => { if (!n.nodeId) return; const nm = elec?.data.nodes.find((x) => x.id === n.nodeId)?.name ?? ''; begin({ kind: 'panel', nodeId: n.nodeId, name: n.nodeId === TBD && nm === 'TBD' ? 'LP-1' : nm }, n.floor); },
    feed: (nodeId, from) => {
      if (!elec) return;
      for (let at = from, k = 0; at && k < 500; k++) { if (at === nodeId) { flash('That panel is already fed from this one.'); return; } at = elec.data.nodes.find((x) => x.id === at)?.fedFrom ?? null; }
      saveWires({ ...elec.data, approved: null, nodes: elec.data.nodes.map((x) => (x.id === nodeId ? { ...x, fedFrom: from, fedFromSource: 'manual' as const } : x)) }, 'Set what feeds a panel', 'Saved.');
    },
  };
  /** Takes one mark out of the model: it isn't really there. The count follows when the mark was part of it. */
  const takeOut = (it: { id: string; detId: string | null }, countToo: boolean) => {
    const hand = measures.find((m) => m.space === '3d' && m.marks.some((k) => k.id === it.id));
    const d = it.detId ? dets[it.detId] : undefined;
    if (hand) removeMark(hand.id, it.id);
    else saveBuilding({ ...building, takenOut: [...(building.takenOut ?? []), it.id] }, countToo ? undefined : `Take out ${d?.name ?? 'an item'}`);
    if (!countToo || !d || d.qty <= 0) return;
    const was = d.qty, before = building;
    void updDet.run(t.id, d.id, { qty: was - 1 }).then(() => { if (!hand) setUndo((u) => [...u.slice(-49), { label: `Take out ${d.name}`, run: async () => { saveBuilding(before); await updDet.run(t.id, d.id, { qty: was }); } }]); }, () => undefined);
    flash(`Taken out. The table now says ${was - 1}.`);
  };
  /** The item meant by a tap that landed on the wall or floor just beside it. */
  const nearBy = (s: Spot, want: (i: BItem) => boolean) => (scene?.items ?? []).filter((i) => i.floor === s.floor && want(i)).map((i) => ({ i, d: Math.hypot(i.x - s.x, i.y - s.y) })).filter((x) => x.d < 4).sort((a, b) => a.d - b.d)[0]?.i;
  /** A tap while a fix is waiting for a spot or an item. */
  const placeTap = (s: Spot, itemId?: string) => {
    if (!placing || !elec) return;
    const f = floorBy(s.floor);
    if (placing.kind === 'spot' || placing.kind === 'one') {
      const d = dets[placing.detId];
      if (!d || spots.pending) return;
      const pg = f?.page ?? Math.max(1, s.floor), ppf = f?.page ? f.ppf : 1, had = new Set((t.measures ?? []).flatMap((m) => m.marks.map((k) => k.id)));
      void spots.run(t.id, { op: 'add', detId: d.id, page: pg, points: [[s.x * ppf, s.y * ppf]], adds: placing.kind === 'one' }).then((next) => {
        const mk = (next as Takeoff | undefined)?.measures?.flatMap((m) => m.marks).find((k) => !had.has(k.id));
        if (mk) setUndo((u) => [...u.slice(-49), { label: `Place ${d.name}`, run: () => spots.run(t.id, { op: 'remove', detId: d.id, markId: mk.id }) }]);
      }, () => undefined);
      const left = placing.kind === 'spot' ? (needs.find((n) => n.key === `place:${d.id}`)?.n ?? 1) - 1 : 0;
      flash(placing.kind === 'one' ? `Added. The table now says ${d.qty + 1}.` : left > 0 ? `Placed. ${left} more to go.` : 'Placed. The 3D matches the table.');
      if (left <= 0) { setTool('select'); setPanel('needs'); }
      return;
    }
    if (placing.kind === 'out') {
      const hit = scene?.items.find((i) => i.id === itemId) ?? elec.net.items.find((i) => i.id === itemId);
      const it = hit?.detId === placing.detId ? hit : nearBy(s, (i) => i.detId === placing.detId);
      if (!it) { flash('Tap one of the bright items.'); return; }
      takeOut(it, false);
      const left = (needs.find((n) => n.key === `extra:${placing.detId}`)?.n ?? 1) - 1;
      flash(left > 0 ? `Taken out. ${left} more to go.` : 'Taken out. The 3D matches the table.');
      if (left <= 0) { setTool('select'); setOnly(null); setPanel('needs'); }
      return;
    }
    if (placing.kind === 'panel') {
      const name = placing.name.trim().toUpperCase();
      if (!name) { flash('Give the panel a name first.'); return; }
      if (elec.data.nodes.some((n) => n.id !== placing.nodeId && n.name === name)) { flash(`There is already a panel ${name}.`); return; }
      saveWires({ ...elec.data, approved: null, nodes: elec.data.nodes.map((n) => (n.id === placing.nodeId ? { ...n, name, source: 'manual' as const, itemId: spotId(n.id), floor: s.floor, spot: { floor: s.floor, x: r1(s.x), y: r1(s.y) } } : n)) }, `Place panel ${name}`, `Panel ${name} is in place. Its wires run to it now.`);
      setTool('select'); setPanel('needs');
      return;
    }
    const it = elec.net.items.find((i) => i.id === itemId) ?? nearBy(s, (i) => isCircuitDevice(i.kind) || i.kind === 'panel');
    const key = placing.kind === 'end' ? placing.key : '';
    const n = needs.find((x) => x.end?.key === key);
    if (!it || !n) { flash('Tap the device, box or panel the wire goes to.'); return; }
    act.joinEnd(n, it.id);
    setTool('select'); setPanel('needs');
  };
  const pickIssue = (i: Issue) => {
    setPickedIssue(i.key);
    if (i.floor != null && floor !== 'all' && floor !== i.floor) setFloor(i.floor);
    if (i.at && i.floor != null) eng?.focusSpot({ floor: i.floor, x: i.at[0], y: i.at[1], z: i.at[2] }, 18);
  };
  const setIssue = (key: string, status: 'open' | 'resolved' | 'accepted', note?: string) => {
    if (!elec || locked) return;
    const next: ElectricalData = { ...structuredClone(elec.data), issues: reviewIssue(elec.data.issues, key, { status, note }, me, new Date().toISOString()) };
    void saveElec.run(t.id, next);
  };
  const assignIssue = (key: string, assignee: string) => {
    if (!elec || locked) return;
    void saveElec.run(t.id, { ...structuredClone(elec.data), issues: reviewIssue(elec.data.issues, key, { assignee }, me, new Date().toISOString()) });
  };
  const myId = useRole().me?.id ?? '';
  const people = useList('members').data.filter((m) => m.status === 'Active').map((m) => ({ id: m.id, name: m.name }));
  const views = building.views ?? [];
  const saveView = (name: string) => { if (!eng) return; const v = eng.getView(); saveBuilding({ ...building, views: [...views, { id: uid(), name, p: v.p, t: v.t, floor, by: me, at: new Date().toISOString() } as BuildingView3D] }, `Save view ${name}`); };
  const goView = (v: BuildingView3D) => { if (v.floor !== undefined && v.floor !== floor) setFloor(v.floor); eng?.setView(v); };
  const exportModel = (fmt: 'obj' | 'dxf' | 'csv') => {
    if (!scene) return;
    const input = { scene, routes: elec?.routes ?? [], name: `${t.fileName}${t.revision ? ` rev ${t.revision}` : ''}` };
    const base = t.fileName.replace(/\.pdf$/i, '').replace(/[^\w.-]+/g, '-');
    if (fmt === 'obj') downloadText(`${base}-model.obj`, toObj(input), 'model/obj');
    else if (fmt === 'dxf') downloadText(`${base}-model.dxf`, toDxf(input), 'application/dxf');
    else downloadText(`${base}-runs.csv`, toRunsCsv(input));
  };
  /** A picture of the view with a stamp: project, drawing, revision, run approval and open checks, for sharing or printing. */
  const snapshotView = () => {
    if (!eng || !elec) return;
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height + 64;
      const g = c.getContext('2d')!;
      g.drawImage(img, 0, 0);
      g.fillStyle = '#fff'; g.fillRect(0, img.height, c.width, 64);
      g.fillStyle = '#111'; g.font = 'bold 18px Arial'; g.fillText(`${t.fileName}${t.revision ? ` (${t.revision})` : ''} · ${floor === 'all' ? 'All floors' : floorName(floor)}`, 14, img.height + 26);
      const open = elec.issues.filter((i) => i.level === 'critical' && issueState(i.key) === 'open').length;
      g.font = '15px Arial';
      g.fillText(`${new Date().toLocaleString()} · ${elec.data.approved ? 'Runs approved' : 'Runs not approved yet'} · ${open} serious check${open === 1 ? '' : 's'} open · lines are worked-out runs colored by circuit, magenta is a feeder`, 14, img.height + 50);
      const a = document.createElement('a');
      a.href = c.toDataURL('image/png'); a.download = `${t.fileName.replace(/\.pdf$/i, '')}-3d-view.png`; a.click();
    };
    img.src = eng.snapshot();
  };
  cb.current.measured = (f, pts) => setDraftPts({ floor: f, pts });
  cb.current.count = (s) => {
    const f = floorBy(s.floor);
    const z = mountZ(ck.kind, f?.ceiling ?? 9);
    const name = `${ck.label} (counted in Building view)`;
    const { page: pg, pt } = spotPage(f, s.x, s.y);
    const mark: MeasureMark = { id: uid(), page: pg, points: [pt], z: [z], floor: s.floor, by: me, at: new Date().toISOString() };
    const ex = measures.find((m) => m.space === '3d' && m.kind === 'count' && m.name === name);
    const next = ex ? measures.map((m) => (m === ex ? { ...m, marks: [...m.marks, mark] } : m))
      : [...measures, { id: uid(), name, kind: 'count' as const, color: TYPE_COLOR[ck.kind], commodityId: commodityFor(ck.match), wastePct: 0, marks: [mark], space: '3d' as const }];
    saveMeasures(next, `Count: ${ck.label}`);
    const n = (ex?.marks.length ?? 0) + 1;
    flash(`+1 ${ck.label}. ${n} counted on the model.`);
  };
  cb.current.mark = (s, itemId) => {
    if (placing) { placeTap(s, itemId); return; }
    const f = floorBy(s.floor);
    const note: BuildingNote = { id: uid(), type: markType, text: markText.trim(), floor: s.floor, pos: [s.x, s.y, s.z], page: f?.page ?? undefined, photos: markPhotos, by: me, at: new Date().toISOString() };
    saveBuilding({ ...building, notes: [...(building.notes ?? []), note] }, `Note: ${MARK_TYPES[markType].label}`);
    setMarkText('');
    setMarkPhotos([]);
    setOpenNote(note.id);
    flash(`${MARK_TYPES[markType].label} pinned on ${f?.name ?? 'the model'}.`);
  };

  const keepDim = () => {
    if (!draftPts) return;
    const dims = building.dims ?? [];
    const d: BuildingDim = { id: uid(), floor: draftPts.floor, pts: draftPts.pts, color: DIM_COLORS[dims.length % DIM_COLORS.length], by: me, at: new Date().toISOString() };
    saveBuilding({ ...building, dims: [...dims, d] }, 'Dimension');
    flash(`Dimension saved on the model: ${ftIn(len3(draftPts.pts))}.`);
    setDraftPts(null);
  };
  const wireMeasures = measures.filter((m) => m.space === '3d' && m.kind === 'length');
  const addWire = () => {
    if (!draftPts) return;
    const f = floorBy(draftPts.floor);
    const pp = draftPts.pts.map(([x, y]) => spotPage(f, x, y));
    const mark: MeasureMark = { id: uid(), page: pp[0].page, points: pp.map((p) => p.pt), z: draftPts.pts.map((p) => Math.round(p[2] * 1000) / 1000), lenFt: Math.round(len3(draftPts.pts) * 100) / 100, floor: draftPts.floor, by: me, at: new Date().toISOString() };
    const target = wireMeasures.find((m) => m.id === wireTarget);
    const next = target ? measures.map((m) => (m === target ? { ...m, marks: [...m.marks, mark] } : m))
      : [...measures, { id: uid(), name: wireMeasures.length ? `${WIRE_NAME} ${wireMeasures.length + 1}` : WIRE_NAME, kind: 'length' as const, color: '#7ae582', commodityId: commodityFor(/thhn|#12|wire|conductor/i), wastePct: 10, dropFt: 3, marks: [mark], space: '3d' as const }];
    saveMeasures(next, 'Wire run');
    flash(`${Math.round(mark.lenFt!)} ft run added to ${target?.name ?? 'a new wire item'}. Allowances are in the Added list.`);
    setDraftPts(null);
  };

  /* ------------------------------------------------------------ what's added */
  const dimShapes = useMemo(() => (building.dims ?? []).map((d) => ({ id: d.id, floor: d.floor, pts: d.pts, color: d.color })), [building.dims]);
  const wireShapes = useMemo(() => measures.filter((m) => m.space === '3d' && m.kind === 'length').flatMap((m) => m.marks.map((k) => {
    const f = floorBy(k.floor ?? 1);
    const ppf = f?.ppf ?? 1;
    return { id: k.id, floor: k.floor ?? 1, pts: k.points.map((p, i) => [p[0] / ppf, p[1] / ppf, k.z?.[i] ?? 0] as P3), color: m.color, wire: true, name: m.name, by: k.by, at: k.at, lenFt: k.lenFt ?? 0, mid: m.id };
  })), [measures, floorBy]);
  const countDots = useMemo(() => measures.filter((m) => m.space === '3d' && m.kind === 'count').flatMap((m) => m.marks.map((k) => {
    const f = floorBy(k.floor ?? 1);
    const ppf = f?.ppf ?? 1;
    return { id: k.id, floor: k.floor ?? 1, x: k.points[0][0] / ppf, y: k.points[0][1] / ppf, z: k.z?.[0] ?? 1.5, color: m.color, mid: m.id, name: m.name, by: k.by, at: k.at };
  })), [measures, floorBy]);
  const notes = building.notes ?? [];
  useEffect(() => {
    if (!eng || !scene) return;
    eng.setAdded([...dimShapes, ...wireShapes], countDots, notes.map((n) => ({ id: n.id, floor: n.floor, x: n.pos[0], y: n.pos[1], z: n.pos[2], color: MARK_TYPES[n.type].color })));
  }, [eng, scene, dimShapes, wireShapes, countDots, notes]);

  const removeDim = (id: string) => saveBuilding({ ...building, dims: (building.dims ?? []).filter((d) => d.id !== id) }, 'Delete dimension');
  const removeNote = (id: string) => { saveBuilding({ ...building, notes: notes.filter((n) => n.id !== id) }, 'Delete note'); setOpenNote(null); };
  const removeMark = (mid: string, kid: string) => saveMeasures(measures.map((m) => (m.id === mid ? { ...m, marks: m.marks.filter((k) => k.id !== kid) } : m)).filter((m) => m.space !== '3d' || m.marks.length || m.detectionId), 'Delete');
  const patchMeasure = (mid: string, p: Partial<Measure>) => saveMeasures(measures.map((m) => (m.id === mid ? { ...m, ...p } : m)), 'Change allowance');
  const clear = (what: 'dims' | 'counts' | 'wires' | 'notes' | 'all') => {
    if (confirm !== what) { setConfirm(what); window.setTimeout(() => setConfirm((c) => (c === what ? null : c)), 3000); return; }
    setConfirm(null);
    if (what === 'dims' || what === 'all') saveBuilding({ ...building, dims: [], ...(what === 'all' ? { notes: [] } : {}) }, what === 'all' ? 'Clear notes and dimensions' : 'Clear dimensions');
    if (what === 'notes') saveBuilding({ ...building, notes: [] }, 'Clear notes');
    if (what === 'counts' || what === 'wires' || what === 'all') {
      const kill = (m: Measure) => m.space === '3d' && (what === 'all' || (what === 'counts' ? m.kind === 'count' : m.kind === 'length'));
      saveMeasures(measures.map((m) => (kill(m) ? { ...m, marks: [] } : m)).filter((m) => !kill(m) || m.detectionId), what === 'all' ? 'Clear counts and runs' : what === 'counts' ? 'Clear counts' : 'Clear wire runs');
    }
    flash('Cleared. Undo brings it back.');
  };
  const sendToTakeoff = async () => {
    window.clearTimeout((saveMeasures as unknown as { h?: number }).h);
    await saveM.run(t.id, measures, t.scales ?? {});
    pendingM.current = 0;
    await push.run(t.id).catch(() => undefined);
  };
  const addPhotos = async (files: FileList | null, noteId?: string) => {
    if (!files?.length) return;
    const list: Photo[] = [];
    for (const f of [...files].slice(0, 6)) list.push({ id: uid(), name: f.name || 'photo.jpg', dataUrl: await shrinkPhoto(f) });
    if (!noteId) { setMarkPhotos((p) => [...p, ...list]); return; }
    saveBuilding({ ...building, notes: notes.map((n) => (n.id === noteId ? { ...n, photos: [...(n.photos ?? []), ...list] } : n)) }, 'Add photo');
  };
  const removePhoto = (noteId: string, pid: string) => saveBuilding({ ...building, notes: notes.map((n) => (n.id === noteId ? { ...n, photos: (n.photos ?? []).filter((p) => p.id !== pid) } : n)) }, 'Delete photo');

  /* ------------------------------------------------------------ search */
  const res = useMemo(() => (scene ? runSearch(q, scene, dets) : { found: [], why: '' }), [q, scene, dets]);
  const showOnly = () => { setOnly(new Set(res.found.flatMap((f) => f.ids))); setIsolate(false); setSearchOpen(false); flash(`Showing ${res.found.length} match${res.found.length === 1 ? '' : 'es'}. Everything else is faded.`); };
  const pickFound = (f: Found) => { onSelect(f.detId); setSearchOpen(false); if (f.floors.length === 1 && floor !== 'all' && floor !== f.floors[0]) setFloor(f.floors[0]); };

  const goRoom = (lvl: number, r: BRoom) => { if (floor !== 'all' && floor !== lvl) setFloor(lvl); eng?.goRoom(lvl, r); };
  /** Shows only what stands in one room, and goes there. */
  const showRoom = (lvl: number, r: BRoom) => {
    const ids = scene?.items.filter((i) => i.floor === lvl && i.room === roomLabel(r)).map((i) => i.id) ?? [];
    if (!ids.length) return;
    setOnly(new Set(ids)); setIsolate(false); setQ(`in ${r.no || r.name}`); setSearchOpen(false); goRoom(lvl, r);
  };

  /* ------------------------------------------------------------ keys */
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !(e.target as HTMLElement).closest('input, textarea')) { e.preventDefault(); void doUndo(); return; }
      if ((e.target as HTMLElement).closest('input, select, textarea') || e.metaKey || e.ctrlKey) return;
      if (e.key === 'Escape') { if (draftPts) setDraftPts(null); else if (eng?.draftCount()) eng.cancelDraft(); else if (tool !== 'select') setTool('select'); else if (walk.walking) eng?.leaveWalk(); }
      else if (e.key === 'm' || e.key === 'M') setTool(tool === 'measure' ? 'select' : 'measure');
      else if (e.key === 'c' || e.key === 'C') setTool(tool === 'count' ? 'select' : 'count');
      else if (e.key === 'k' || e.key === 'K') setTool(tool === 'mark' ? 'select' : 'mark');
      else if (e.key === '/') { e.preventDefault(); setSearchOpen(true); document.getElementById('bv-search')?.focus(); }
      else if ((e.key === '+' || e.key === '=') && walk.walking) eng?.zoom(1.4);
      else if ((e.key === '-' || e.key === '_') && walk.walking) eng?.zoom(1 / 1.4);
      else if (e.key === 'PageUp' && walk.walking) { e.preventDefault(); eng?.changeFloor(1); }
      else if (e.key === 'PageDown' && walk.walking) { e.preventDefault(); eng?.changeFloor(-1); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [doUndo, draftPts, eng, tool, setTool, walk.walking]);
  useEffect(() => { if (walk.walking && walk.floor >= 0 && floor !== 'all' && floor !== walk.floor) setFloor(walk.floor); }, [walk.floor]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ------------------------------------------------------------ render */
  const sel = selected ? dets[selected] : undefined;
  const selItems = useMemo(() => (selected && scene ? scene.items.filter((i) => i.detId === selected) : []), [selected, scene]);
  const selRuns = useMemo(() => (selected && scene ? scene.runs.filter((r) => r.detId === selected) : []), [selected, scene]);
  const kindsHere = useMemo(() => {
    const m = new Map<string, { label: string; color: string; n: number }>();
    for (const i of scene?.items ?? []) { const k = i.layer === 'homeruns' ? 'homerun' : i.kind; const e = m.get(k) ?? { label: i.layer === 'homeruns' ? 'Homerun' : kindLabel(i.kind), color: colorOf(i.kind, i.layer), n: 0 }; e.n++; m.set(k, e); }
    for (const r of scene?.runs ?? []) { const k = r.layer === 'homeruns' ? 'homerun' : r.kind; const e = m.get(k) ?? { label: r.layer === 'homeruns' ? 'Homerun / feeder' : kindLabel(r.kind), color: colorOf(r.kind, r.layer), n: 0 }; e.n++; m.set(k, e); }
    return [...m.values()].sort((a, b) => b.n - a.n);
  }, [scene]);
  const layerCount = (l: Layer) => (scene?.items.filter((i) => i.layer === l).length ?? 0) + (scene?.runs.filter((r) => r.layer === l).length ?? 0);
  const pending = t.detections.filter((d) => d.status === 'pending').length;
  const guessed = scene?.floors.filter((f) => f.scaleGuess && f.page) ?? [];
  const totalAdded = (building.dims?.length ?? 0) + wireShapes.length + countDots.length + notes.length;
  // The top bar wraps to two rows on narrower screens: keep the floors, camera and legend below it, never under it.
  const bvRoot = useRef<HTMLDivElement>(null);
  const bvTop = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const top = bvTop.current, root = bvRoot.current;
    if (!top || !root) return;
    const set = () => root.style.setProperty('--bv-top-h', `${top.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(top);
    return () => ro.disconnect();
  }, []);
  const draftLen = draftPts ? len3(draftPts.pts) : 0;
  const hoverDet = hover?.item?.detId ? dets[hover.item.detId] : hover?.run?.detId ? dets[hover.run.detId] : undefined;
  const qtyOf = (m: Measure) => measureQty(m, t.scales ?? {});
  const noteOpen = notes.find((n) => n.id === openNote);
  const sheetPages = source.kind === 'pdf' ? Array.from({ length: source.drawing.pages }, (_, i) => i + 1) : [];
  const onPages = useMemo(() => (source.kind === 'pdf' ? planPages(source.drawing, building) : []), [source, building]);

  return (
    <div className={`bv ${walk.walking ? 'walking' : ''} tool-${tool}`} ref={bvRoot}>
      <div className="bv-stage" ref={host}>
        <div className="bv-overlay" ref={overlay}>
          {scene?.floors.filter((f) => (walk.walking ? f.lvl === walk.floor : floor === 'all' ? f.lvl === floorsSorted[0]?.lvl : f.lvl === floor)).flatMap((f) => f.rooms.map((r, i) => (
            <Anchor key={`r${f.lvl}-${i}`} eng={eng} k={`room-${f.lvl}-${i}`} at={{ floor: f.lvl, x: r.x + r.w / 2, y: r.y + r.h / 2, z: 0.2 }} className="bv-room" title={`Go to ${roomLabel(r)}`} onClick={() => eng?.goRoom(f.lvl, r)}>{r.name} <b>{r.no}</b></Anchor>
          )))}
          {[...(building.dims ?? []).map((d, i) => ({ id: d.id, floor: d.floor, pts: d.pts, color: d.color, label: `D${i + 1}`, kind: 'dim' as const })), ...wireShapes.map((w, i) => ({ id: w.id, floor: w.floor, pts: w.pts, color: w.color, label: `W${i + 1}`, kind: 'wire' as const }))].map((d) => {
            const segs = d.pts.slice(1).map((p, i) => [Math.hypot(p[0] - d.pts[i][0], p[1] - d.pts[i][1], p[2] - d.pts[i][2]), i] as const).sort((a, b) => b[0] - a[0]);
            const i = segs[0]?.[1] ?? 0;
            const a = d.pts[i], b = d.pts[i + 1] ?? a;
            return (
              <Anchor key={d.id} eng={eng} k={`dim-${d.id}`} at={{ floor: d.floor, x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, z: (a[2] + b[2]) / 2 }} className="bv-dimtag" onClick={() => eng?.focusSpot({ floor: d.floor, x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, z: (a[2] + b[2]) / 2 }, Math.max(24, len3(d.pts)))}>
                <span style={{ background: d.color }}>{d.label}</span>{ftIn(len3(d.pts))}
              </Anchor>
            );
          })}
          {(() => {
            const n = panel === 'needs' && !walk.walking ? needs.find((x) => x.key === pickedNeed) : undefined;
            if (!n?.at || n.floor == null) return null;
            const c = n.circuitId ? elec?.data.circuits.find((x) => x.id === n.circuitId) : undefined;
            return <Anchor key={`need-${n.key}`} eng={eng} k="need" at={{ floor: n.floor, x: n.at[0], y: n.at[1], z: n.at[2] }} always className={`bv-sugg ${n.choose ? 'choose' : ''}`}><b>{n.choose ? 'Needs your choice' : 'Suggested'}</b>{c && elec ? `${wiresIn(c, settingsOf(elec.data))} wires, ${c.wire || settingsOf(elec.data).branchWire}, to ${circuitName(c, elec.data)}` : n.title}</Anchor>;
          })()}
          {notes.map((n, i) => (
            <Anchor key={n.id} eng={eng} k={`note-${n.id}`} at={{ floor: n.floor, x: n.pos[0], y: n.pos[1], z: n.pos[2] + 2.6 }} className={`bv-pin ${openNote === n.id ? 'on' : ''}`} onClick={() => { setOpenNote(n.id); onSelect(null); }}>
              <b style={{ background: MARK_TYPES[n.type].color }}>{i + 1}</b>
              <span><em style={{ color: MARK_TYPES[n.type].color }}>{MARK_TYPES[n.type].label}</em>{n.text ? ` · ${n.text.slice(0, 60)}` : ''}{n.photos?.length ? <ImageIcon size={12} /> : null}</span>
            </Anchor>
          ))}
        </div>
        {!scene && <div className="bv-loading">Building the model…</div>}
      </div>

      {/* Top bar: search, color modes, setup */}
      <div className="bv-top" ref={bvTop}>
        <div className={`bv-search ${searchOpen && q ? 'open' : ''}`}>
          <Search size={15} />
          <input id="bv-search" value={q} placeholder='Search, e.g. "receptacles in 102" or "to check on level 2"' onFocus={() => setSearchOpen(true)} onChange={(e) => { setQ(e.target.value); setSearchOpen(true); }}
            onKeyDown={(e) => { if (e.key === 'Enter' && res.found[0]) pickFound(res.found[0]); if (e.key === 'Escape') { setSearchOpen(false); (e.target as HTMLInputElement).blur(); } }} aria-label="Search the model" />
          {(q || only) && <button className="bv-x" onClick={() => { setQ(''); setOnly(null); }} aria-label="Clear search"><X size={14} /></button>}
          {searchOpen && q && (
            <div className="bv-results">
              <div className="bv-res-h">{res.found.length ? `${res.found.reduce((a, f) => a + f.n, 0)} found in ${res.found.length} line${res.found.length === 1 ? '' : 's'}` : 'Nothing matches'}{res.why ? ` · ${res.why}` : ''}</div>
              {res.found.slice(0, 12).map((f) => (
                <button key={f.detId} onClick={() => pickFound(f)}><span className="sw" style={{ background: dets[f.detId]?.color }} /><span className="grow">{f.name}</span><small>{f.n} · {f.floors.map(floorName).join(', ')}</small></button>
              ))}
              {res.found.length > 0 && <button className="bv-res-only" onClick={showOnly}><Crosshair size={14} />Show only these on the model</button>}
            </div>
          )}
        </div>
        {elec && <button className="bv-btn" aria-pressed={panel === 'needs'} onClick={() => setPanel(panel === 'needs' ? null : 'needs')}><AlertCircle size={15} /><span>Needs attention</span>{needs.length > 0 && <b className="bv-count">{needs.length}</b>}</button>}
        <button className="bv-btn" aria-pressed={panel === 'layers'} onClick={() => setPanel(panel === 'layers' ? null : 'layers')}><Layers size={15} /><span>Layers</span></button>
        <button className="bv-btn" aria-pressed={panel === 'checks'} onClick={() => setPanel(panel === 'checks' ? null : 'checks')}><ShieldCheck size={15} /><span>Model check{elec ? ` (${allIssues.filter((i) => issueState(i.key) === 'open' && i.level !== 'info').length})` : ''}</span></button>
        <div className="bv-more">
          <button className="bv-btn" aria-expanded={more} aria-pressed={more || ['rooms', 'setup', 'trades', 'views'].includes(panel ?? '')} onClick={() => { if (!more) setPanel(null); setMore(!more); }}><MoreHorizontal size={15} /><span>More</span></button>
          {more && (
            <div className="bv-menu" onClick={() => setMore(false)}>
              {!!scene?.floors.some((f) => f.rooms.length) && <button className="bv-btn" aria-pressed={panel === 'rooms'} onClick={() => setPanel(panel === 'rooms' ? null : 'rooms')}><DoorOpen size={15} /><span>Rooms</span></button>}
              <button className="bv-btn" aria-pressed={panel === 'setup'} onClick={() => setPanel(panel === 'setup' ? null : 'setup')}><Settings2 size={15} /><span>Floors</span></button>
              <button className="bv-btn" aria-pressed={panel === 'trades'} onClick={() => setPanel(panel === 'trades' ? null : 'trades')}><Building2 size={15} /><span>Other trades{refModels.length ? ` (${refModels.length})` : ''}</span></button>
              <button className="bv-btn" aria-pressed={panel === 'views'} onClick={() => setPanel(panel === 'views' ? null : 'views')}><Video size={15} /><span>Views</span></button>
              {onSplit && <button className="bv-btn" aria-pressed={!!split} onClick={() => onSplit(!split)} title="Side by side with the sheet"><Columns2 size={15} /><span>{split ? 'Full view' : 'With sheet'}</span></button>}
            </div>
          )}
        </div>
      </div>

      {/* Floors, like an elevator */}
      <div className="bv-floors" aria-label="Floors">
        <button className={`bv-floor ${floor === 'all' ? 'on' : ''}`} onClick={() => pickFloor('all')}>All</button>
        {floorsSorted.map((f) => (
          <button key={f.lvl} className={`bv-floor ${floor === f.lvl ? 'on' : ''} ${walk.walking && walk.floor === f.lvl ? 'here' : ''}`} onClick={() => pickFloor(f.lvl)} title={f.page && source.kind === 'pdf' ? sheetLabel(f.page, source.drawing.sheets.get(f.page)) : f.name}>
            {f.lvl <= 0 ? 'B' : `L${f.lvl}`}
          </button>
        ))}
      </div>

      {/* Camera */}
      <div className="bv-cam">
        {!walk.walking ? <>
          <button className="bv-btn" onClick={() => eng?.earth()}><Box size={15} /><span>Fly over</span></button>
          <button className="bv-btn" title="Birds Eye View: look straight down on the plan" onClick={() => eng?.top()}><MapPin size={15} /><span>Birds Eye View</span></button>
          <button className="bv-btn primary" onClick={() => eng?.enterWalk(floor === 'all' ? undefined : floor)}><Footprints size={15} /><span>Walk inside</span></button>
          {demo && !locked && (
            <button className={`bv-btn ${resetArmed ? 'danger' : ''}`} disabled={resetDemo.pending} title="Put the demo back the way it started"
              onClick={() => { if (!resetArmed) { setResetArmed(true); return; } setResetArmed(false); void resetDemo.run().then(() => { onSelect(null); eng?.earth(); }); }}>
              <RotateCcw size={15} /><span>{resetArmed ? 'Tap again to reset' : 'Reset demo'}</span>
            </button>
          )}
          {!sel && tool === 'select' && !noteOpen && !walk.walking && pending > 0 && !locked && (
            <button className="bv-start" onClick={onNext}>Check what the AI found <b>{pending} to go</b><ArrowRight size={16} /></button>
          )}
        </> : <>
          <span className="bv-where"><DoorOpen size={14} />{walk.where}</span>
          <button className="bv-btn" onClick={() => eng?.leaveWalk()}><LogOut size={15} /><span>Leave building</span></button>
        </>}
      </div>

      {/* Legend: out of the way until it is wanted */}
      <div className="bv-key">
        {legendOpen && <div className="bv-legend">
        {colorMode === 'type' && kindsHere.slice(0, 9).map((k) => <span key={k.label}><i style={{ background: k.color }} />{k.label}</span>)}
        {colorMode === 'status' && (['pending', 'approved', 'rejected'] as const).map((s) => <span key={s}><i style={{ background: s === 'pending' ? '#ffb547' : s === 'approved' ? '#5cff7a' : '#ff5468' }} />{STATUS_TXT[s]}</span>)}
        {colorMode === 'line' && <span>Each review line in its own color, same as the sheet view</span>}
        {colorMode !== 'status' && pending > 0 && <span><i className="dot" />Still to check</span>}
        {showCalc && !!elec?.routes.length && <><span><i className="line" />Wire on the drawing or accepted</span><span><i className="dash" />Suggested wire</span></>}
      </div>}
        <button className="bv-btn" aria-expanded={legendOpen} onClick={() => setLegendOpen(!legendOpen)}><Palette size={15} /><span>{legendOpen ? 'Hide colors' : 'What the colors mean'}</span></button>
      </div>

      {/* Walk controls */}
      {walk.walking && (
        <div className="bv-pad">
          <div className="bv-pad-move">
            {([['f', <ArrowUp key="u" size={18} />, 'Walk forward'], ['l', <ArrowLeft key="l" size={18} />, 'Turn left'], ['b', <ArrowDown key="d" size={18} />, 'Walk back'], ['r', <ArrowRight key="r" size={18} />, 'Turn right']] as const).map(([k, icon, label]) => (
              <button key={k} className={`k-${k}`} aria-label={label} onPointerDown={(e) => { e.preventDefault(); eng?.setKey(k, true); }} onPointerUp={() => eng?.setKey(k, false)} onPointerLeave={() => eng?.setKey(k, false)} onPointerCancel={() => eng?.setKey(k, false)}>{icon}</button>
            ))}
          </div>
          <div className="bv-pad-col">
            <button onClick={() => eng?.zoom(1.4)} aria-label="Zoom in"><Plus size={18} /></button>
            <span className="bv-zoom">{walk.zoom > 1.05 ? `${walk.zoom.toFixed(1)}×` : '1×'}</span>
            <button onClick={() => eng?.zoom(1 / 1.4)} aria-label="Zoom out"><Minus size={18} /></button>
          </div>
          {(scene?.floors.length ?? 0) > 1 && (
            <div className="bv-pad-col">
              <button onClick={() => eng?.changeFloor(1)} aria-label="Up a floor"><ChevronUp size={18} /></button>
              <span className="bv-zoom">Stairs</span>
              <button onClick={() => eng?.changeFloor(-1)} aria-label="Down a floor"><ChevronDown size={18} /></button>
            </div>
          )}
        </div>
      )}

      {/* Tools */}
      <div className="bv-tools" role="toolbar" aria-label="Tools">
        {([['select', <MousePointer2 key="s" size={16} />, 'Check'], ['measure', <Ruler key="m" size={16} />, 'Measure'], ['count', <Hash key="c" size={16} />, 'Count'], ['mark', <MapPin key="k" size={16} />, 'Mark']] as const).map(([k, icon, label]) => (
          <button key={k} className="bv-tool" aria-pressed={tool === k} onClick={() => setTool(k)} disabled={locked && k !== 'select'}>{icon}<span>{label}</span></button>
        ))}
        <span className="bv-sep" />
        <button className="bv-tool" onClick={() => void doUndo()} disabled={!undo.length} title={undo.length ? `Undo ${undo[undo.length - 1].label}` : 'Nothing to undo'}><Undo2 size={16} /><span>Undo</span></button>
        <button className="bv-tool" aria-pressed={panel === 'added'} onClick={() => setPanel(panel === 'added' ? null : 'added')}><ListChecks size={16} /><span>Added{totalAdded ? ` (${totalAdded})` : ''}</span></button>
      </div>

      {/* Tool options */}
      {tool === 'measure' && !draftPts && <div className="bv-hint"><b>Measure.</b> Tap point to point on the floor, a wall or a device. Straight runs snap square. Double-tap or press Enter to finish{eng?.draftCount() ? '' : ''}. <button onClick={() => eng?.finishDraft()}>Finish</button><button onClick={() => eng?.undoPoint()}>Back a point</button></div>}
      {tool === 'count' && (
        <div className="bv-hint">
          <b>Count.</b> Pick what you're counting, then tap where each one goes.
          <span className="bv-kinds">{COUNT_KINDS.map((c) => <button key={c.key} aria-pressed={countKind === c.key} onClick={() => setCountKind(c.key)}><i style={{ background: TYPE_COLOR[c.kind] }} />{c.label}</button>)}</span>
        </div>
      )}
      {tool === 'mark' && placing && (
        <div className="bv-hint">
          {placing.kind === 'spot' && <><b>Place {dets[placing.detId]?.name}.</b> Tap where it goes. {needs.find((n) => n.key === `place:${placing.detId}`)?.n ?? 1} still to place.</>}
          {placing.kind === 'one' && <><b>Add one {dets[placing.detId]?.name}.</b> Tap where it goes. The table goes up by one.</>}
          {placing.kind === 'out' && <><b>Take out the extra.</b> Tap the one that isn't there. Only {dets[placing.detId]?.name} is lit.</>}
          {placing.kind === 'panel' && <><b>Place the panel.</b> <input className="bv-input" style={{ width: 110 }} aria-label="Panel name" value={placing.name} maxLength={40} onChange={(e) => setPlacing({ ...placing, name: e.target.value })} /> Tap where it stands.</>}
          {placing.kind === 'end' && <><b>Connect the wire.</b> Tap the device, box or panel it goes to.</>}
          {(scene?.floors.length ?? 1) > 1 && <span className="muted">On another floor? Pick it at the left.</span>}
          <button onClick={() => { setTool('select'); setOnly(null); setPanel('needs'); }}>Done</button>
        </div>
      )}
      {tool === 'mark' && !placing && (
        <div className="bv-hint">
          <b>Mark.</b>
          <span className="bv-kinds">{(Object.keys(MARK_TYPES) as BuildingNote['type'][]).map((k) => <button key={k} aria-pressed={markType === k} onClick={() => setMarkType(k)}><i style={{ background: MARK_TYPES[k].color }} />{MARK_TYPES[k].label}</button>)}</span>
          <input className="bv-input" value={markText} onChange={(e) => setMarkText(e.target.value)} placeholder="Short note (optional)" maxLength={300} />
          <label className="bv-photo-btn"><Camera size={15} />{markPhotos.length ? `${markPhotos.length} photo${markPhotos.length === 1 ? '' : 's'}` : 'Photo'}<input type="file" accept="image/*" capture="environment" multiple hidden onChange={(e) => { void addPhotos(e.target.files); e.target.value = ''; }} /></label>
          <span className="muted">then tap the spot</span>
        </div>
      )}

      {/* Finished measurement: a dimension, or a wire run that goes to the takeoff */}
      {draftPts && (
        <div className="bv-card bv-draft">
          <div className="bv-card-k">Measured</div>
          <div className="bv-big">{ftIn(draftLen)}</div>
          <div className="muted small">{draftPts.pts.length - 1} leg{draftPts.pts.length === 2 ? '' : 's'} · rises and drops included · {floorBy(draftPts.floor)?.name}</div>
          <div className="bv-row">
            <button className="bv-btn" onClick={keepDim}><Ruler size={15} />Keep as a dimension</button>
            <div className="bv-wire">
              <select className="bv-input" value={wireTarget} onChange={(e) => setWireTarget(e.target.value)} aria-label="Wire item">
                <option value="new">New wire item</option>
                {wireMeasures.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
              <button className="bv-btn primary" onClick={addWire}><Plus size={15} />Add as wire run</button>
            </div>
            <button className="bv-btn ghost" onClick={() => setDraftPts(null)}>Discard</button>
          </div>
        </div>
      )}

      {/* Selected review line: big Keep / Remove */}
      {sel && tool === 'select' && !draftPts && (
        <div className="bv-card bv-review">
          <div className="bv-row between"><div className="bv-card-k">{sel.category} · {STATUS_TXT[sel.status]}</div><button className="bv-x" onClick={() => onSelect(null)} aria-label="Close"><X size={15} /></button></div>
          <div className="bv-name"><i style={{ background: selItems[0] ? colorOf(selItems[0].kind, selItems[0].layer) : selRuns[0] ? colorOf(selRuns[0].kind, selRuns[0].layer) : sel.color }} />{sel.name}</div>
          <div className="muted small">{num(sel.qty)} {sel.unit} · {Math.round(sel.confidence * 100)}% sure{selItems.length || selRuns.length ? ` · ${selItems.length ? `${selItems.length} on the model` : ''}${selRuns.length ? `${selItems.length ? ', ' : ''}${selRuns.length} run${selRuns.length === 1 ? '' : 's'} (${Math.round(selRuns.reduce((a, r) => a + r.length, 0))} ft)` : ''} on ${[...new Set([...selItems.map((i) => i.floor), ...selRuns.map((r) => r.floor)])].map(floorName).join(', ')}` : ' · not placed on a plan sheet'}</div>
          {selItemId && elec && scene && (() => { const it = scene.items.find((i) => i.id === selItemId && i.detId === sel.id); return it ? <ItemProperties item={it} scene={scene} data={elec.data} routes={elec.routes} det={sel} /> : null; })()}
          {!locked && (
            <div className="bv-row mt">
              {sel.status !== 'approved' && <button className="bv-big-btn keep" onClick={() => onStatus('approved')}><Check size={18} />Keep</button>}
              {sel.status !== 'rejected' && <button className="bv-big-btn remove" onClick={() => onStatus('rejected')}><X size={18} />Remove</button>}
              {sel.status !== 'pending' && <button className="bv-btn" onClick={() => onStatus('pending')}><Undo2 size={15} />Back to check</button>}
            </div>
          )}
          <div className="bv-row mt">
            {pending > 0 && !locked && <button className="bv-btn" onClick={onNext}>Next to check <ArrowRight size={14} /></button>}
            <button className="bv-btn" aria-pressed={isolate} onClick={() => setIsolate((x) => !x)}><Crosshair size={14} />{isolate ? 'Show everything' : 'Show only this'}</button>
            {!walk.walking && (selItems.length > 0) && <button className="bv-btn" onClick={() => eng?.enterWalk(selItems[0].floor)}><Footprints size={14} />Walk to it</button>}
            {!locked && sel.unit === 'EA' && sel.status !== 'rejected' && selItems.length > 0 && <button className="bv-btn" onClick={() => begin({ kind: 'one', detId: sel.id })}><Plus size={14} />Add one</button>}
            {!locked && selItemId && sel.unit === 'EA' && selItems.some((i) => i.id === selItemId) && <button className="bv-btn" onClick={() => { takeOut(selItems.find((i) => i.id === selItemId)!, true); onSelect(null); }}><Minus size={14} />Take this one out</button>}
            {onDetails && <button className="bv-btn ghost" onClick={onDetails}>Quantity & price</button>}
          </div>
        </div>
      )}


      {pickedWire && elec && tool === 'select' && !sel && !draftPts && panel !== 'needs' && (() => {
        const r = elec.routes.find((x) => x.id === pickedWire);
        return r ? <WireCard key={r.circuitId ?? r.id} route={r} data={elec.data} need={needs.find((n) => n.circuitId && n.circuitId === r.circuitId)} locked={locked} act={act} onClose={() => setPickedWire(null)} panelName={(x) => elec.data.nodes.find((n) => n.id === x)?.name ?? '?'} /> : null;
      })()}

      {/* An open note */}
      {noteOpen && (
        <div className="bv-card bv-review">
          <div className="bv-row between"><div className="bv-card-k" style={{ color: MARK_TYPES[noteOpen.type].color }}>{MARK_TYPES[noteOpen.type].label} · {floorBy(noteOpen.floor)?.name}</div><button className="bv-x" onClick={() => setOpenNote(null)} aria-label="Close"><X size={15} /></button></div>
          <div className="bv-name">{noteOpen.text || <span className="muted">No text</span>}</div>
          <div className="muted small">{noteOpen.by ?? 'Someone'} · {when(noteOpen.at)}</div>
          {!!noteOpen.photos?.length && <div className="bv-thumbs">{noteOpen.photos.map((p) => <span key={p.id}><img src={p.dataUrl} alt={p.name} onClick={() => setBigPhoto(p.dataUrl)} />{!locked && <button onClick={() => removePhoto(noteOpen.id, p.id)} aria-label="Delete photo"><X size={11} /></button>}</span>)}</div>}
          {!locked && <div className="bv-row mt">
            <label className="bv-btn"><Camera size={14} />Add photo<input type="file" accept="image/*" capture="environment" multiple hidden onChange={(e) => { void addPhotos(e.target.files, noteOpen.id); e.target.value = ''; }} /></label>
            <button className="bv-btn ghost" onClick={() => removeNote(noteOpen.id)}><Trash2 size={14} />Delete</button>
          </div>}
        </div>
      )}

      {/* Panels */}
      {panel === 'trades' && <RefModelsPanel models={refModels} state={refState} locked={locked} busy={addingRef} shown={trades} counts={tradeCounts} clashes={new Set(clashIssues.map((c) => c.refs[0])).size}
        onAdd={(f, tr, u) => void addRefModel(f, tr, u)} onChange={(mid, patch) => saveBuilding({ ...building, refModels: refModels.map((m) => (m.id === mid ? { ...m, ...patch } : m)) }, 'Change model')}
        onRemove={(mid) => saveBuilding({ ...building, refModels: refModels.filter((m) => m.id !== mid) }, 'Remove model')} onShow={(tr, on) => setTrades((x) => ({ ...x, [tr]: on }))} onClose={() => setPanel(null)} />}
      {panel === 'checks' && elec && <ChecksPanel issues={allIssues} data={elec.data} locked={locked} picked={pickedIssue} onPick={pickIssue} onSet={setIssue} onAssign={assignIssue} people={people} myId={myId} onClose={() => { setPanel(null); setPickedIssue(null); }} onCircuits={() => navTo(`/takeoffs/${t.id}/circuits`)} />}
      {panel === 'needs' && elec && <NeedsPanel needs={needs} data={elec.data} locked={locked} picked={pickedNeed} onPick={pickNeed} act={act} onClose={() => { setPanel(null); setPickedNeed(null); }} />}
      {panel === 'views' && <ViewsPanel views={views} locked={locked} onSave={saveView} onGo={goView} onDelete={(vid) => saveBuilding({ ...building, views: views.filter((v) => v.id !== vid) }, 'Delete view')}
        onAxis={(a) => (a === 'angle' ? eng?.earth() : eng?.axisView(a))} onSnapshot={snapshotView} onExport={exportModel} onClose={() => setPanel(null)} />}
      {panel === 'rooms' && scene && <RoomsPanel scene={scene} floor={walk.walking ? walk.floor : floor} walking={walk.walking} onGo={goRoom} onShowOnly={showRoom} onClose={() => setPanel(null)} />}
      {panel === 'layers' && (
        <div className="bv-panel">
          <div className="bv-panel-h">Show<button className="bv-x" onClick={() => setPanel(null)} aria-label="Close"><X size={15} /></button></div>
          <div className="bv-row between"><span className="grow">Color by</span>
        <div className="bv-seg" role="group" aria-label="Color by">
          {(['type', 'status', 'line'] as const).map((m) => <button key={m} aria-pressed={colorMode === m} onClick={() => setColorMode(m)}>{m === 'type' ? 'Type' : m === 'status' ? 'Status' : 'Line'}</button>)}
        </div>
          </div>
          {(Object.keys(LAYER_LABEL) as Layer[]).map((l) => <label key={l} className="bv-chk"><input type="checkbox" checked={layers[l]} onChange={(e) => setLayers((x) => ({ ...x, [l]: e.target.checked }))} /><span className="grow">{LAYER_LABEL[l]}</span><small>{layerCount(l)}</small></label>)}
          <div className="bv-row between">
            <span className="grow">Walls & doors</span>
            <button className="bv-btn ghost" onClick={() => setWalls((w) => (w === 'ghost' ? 'solid' : w === 'solid' ? 'off' : 'ghost'))} title="Walls: see-through, solid or hidden">
              {walls === 'off' ? <EyeOff size={14} /> : walls === 'solid' ? <Box size={14} /> : <Eye size={14} />}
              {walls === 'ghost' ? 'See-through' : walls === 'solid' ? 'Solid' : 'Hidden'}
            </button>
          </div>
          <label className="bv-chk"><input type="checkbox" checked={showCalc} onChange={(e) => setShowCalc(e.target.checked)} /><span className="grow">Circuit runs (worked out, by circuit)</span><small>{elec?.routes.length ?? 0}</small></label>
          <label className="bv-chk"><input type="checkbox" checked={added} onChange={(e) => setAdded(e.target.checked)} /><span className="grow">What you added</span><small>{totalAdded}</small></label>
          <label className="bv-chk"><input type="checkbox" checked={showRemoved} onChange={(e) => setShowRemoved(e.target.checked)} /><span className="grow">Removed items</span><small>{t.detections.filter((d) => d.status === 'rejected').length}</small></label>
        </div>
      )}
      {panel === 'setup' && scene && (
        <div className="bv-panel">
          <div className="bv-panel-h">Floors & ceiling heights<button className="bv-x" onClick={() => setPanel(null)} aria-label="Close"><X size={15} /></button></div>
          {floorsSorted.map((f) => (
            <div key={f.lvl} className="bv-chk">
              <span className="grow"><b>{f.name}</b>{f.page && source.kind === 'pdf' ? <small className="block">{f.pages.map((p) => sheetLabel(p, source.drawing.sheets.get(p))).join(', ')}</small> : null}</span>
              <label className="bv-ceil">Ceiling <input type="number" min={6} max={60} step={0.5} value={f.ceiling} disabled={locked} onChange={(e) => { const v = Math.max(6, Math.min(60, +e.target.value || 9)); saveBuilding({ ...building, ceilings: { ...(building.ceilings ?? {}), [f.lvl]: v } }, `Ceiling on ${f.name}`); }} /> ft</label>
            </div>
          ))}
          <div className="muted small mt">Lights sit at the ceiling, and boxes and wire run just above it. Floor-to-floor is the ceiling plus 4 ft.</div>
          {source.kind === 'pdf' && <>
            <div className="bv-panel-h mt">Which floor each sheet is</div>
            <div className="bv-sheets">
              {sheetPages.filter((p) => onPages.includes(p) || sheetPages.length <= 40).map((p) => {
                const on = onPages.includes(p);
                const lvl = pageFloor(p, source.drawing, building);
                return (
                  <div key={p} className="bv-chk">
                    <span className="grow truncate">{sheetLabel(p, source.drawing.sheets.get(p))}</span>
                    <select className="bv-input" value={building.floors?.[p] === undefined && scene.split?.get(p) ? 'auto' : on ? lvl : 'none'} disabled={locked} onChange={(e) => {
                      const v = e.target.value;
                      const floors = { ...(building.floors ?? {}) };
                      if (v === 'auto') delete floors[p]; else floors[p] = v === 'none' ? NOT_A_FLOOR : +v;
                      saveBuilding({ ...building, floors }, 'Change floors');
                    }}>
                      {scene.split?.get(p) && <option value="auto">{scene.split.get(p)!.map((n) => floorName(n)).join(' and ')}, read from the sheet</option>}
                      <option value="none">Not a floor plan</option>
                      {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n} value={n}>{floorName(n)}</option>)}
                    </select>
                  </div>
                );
              })}
            </div>
            {!!scene.loose?.length && <div className="bv-warn small mt">{scene.loose.map((p) => sheetLabel(p, source.drawing.sheets.get(p))).join(', ')} couldn't be lined up with the other sheets, so {scene.loose.length === 1 ? 'its' : 'their'} items may sit a little off.</div>}
            {guessed.length > 0 && <div className="bv-warn small mt">No scale set on {guessed.map((f) => (f.page ? sheetLabel(f.page, source.drawing.sheets.get(f.page)) : f.name)).join(', ')}, so lengths assume 1/8″ = 1′-0″. <Link to={`/takeoffs/${t.id}/measure`}>Set the scale</Link> for true lengths.</div>}
          </>}
        </div>
      )}
      {panel === 'added' && (
        <div className="bv-panel wide">
          <div className="bv-panel-h">Added on the model<button className="bv-x" onClick={() => setPanel(null)} aria-label="Close"><X size={15} /></button></div>
          {!totalAdded && <div className="muted small">Nothing yet. Use Measure, Count or Mark at the bottom. Everything you add is saved to this job.</div>}
          {measures.filter((m) => m.space === '3d').map((m) => {
            const qty = qtyOf(m);
            return (
              <div key={m.id} className="bv-group">
                <div className="bv-group-h"><i style={{ background: m.color }} /><b className="grow">{m.name}</b><span>{qty ?? '—'} {m.kind === 'count' ? 'EA' : 'FT'}</span></div>
                {m.kind === 'length' && !locked && (
                  <div className="bv-allow">
                    <label>Drop + makeup per run <input type="number" min={0} max={200} step={1} value={m.dropFt ?? 0} onChange={(e) => patchMeasure(m.id, { dropFt: Math.max(0, +e.target.value || 0) })} /> ft</label>
                    <label>Slack <input type="number" min={0} max={100} step={1} value={m.wastePct} onChange={(e) => patchMeasure(m.id, { wastePct: Math.max(0, +e.target.value || 0) })} /> %</label>
                  </div>
                )}
                {m.marks.map((k, i) => (
                  <div key={k.id} className="bv-line">
                    <span className="grow">{m.kind === 'count' ? `#${i + 1}` : `Run ${i + 1} · ${ftIn(k.lenFt ?? 0)}`} <small>{floorName(k.floor ?? 1)} · {k.by ?? 'Someone'} {when(k.at)}</small></span>
                    <button onClick={() => { const f = floorBy(k.floor ?? 1); eng?.focusSpot({ floor: k.floor ?? 1, x: k.points[0][0] / (f?.ppf ?? 1), y: k.points[0][1] / (f?.ppf ?? 1), z: k.z?.[0] ?? 1 }); }}>Go</button>
                    {!locked && <button onClick={() => removeMark(m.id, k.id)} aria-label="Delete"><Trash2 size={13} /></button>}
                  </div>
                ))}
                {m.detectionId && <div className="muted small">In the takeoff{dets[m.detectionId] ? `: ${num(dets[m.detectionId].qty)} ${dets[m.detectionId].unit}` : ''}{qty !== null && dets[m.detectionId] && dets[m.detectionId].qty !== qty ? '. Send again to update it.' : ''}</div>}
              </div>
            );
          })}
          {(building.dims?.length ?? 0) > 0 && (
            <div className="bv-group">
              <div className="bv-group-h"><Ruler size={14} /><b className="grow">Dimensions</b><span className="muted small">not in the takeoff</span></div>
              {building.dims!.map((d, i) => (
                <div key={d.id} className="bv-line">
                  <span className="grow"><i className="sw" style={{ background: d.color }} />D{i + 1} · {ftIn(len3(d.pts))} <small>{floorName(d.floor)} · {d.by ?? 'Someone'} {when(d.at)}</small></span>
                  <button onClick={() => { const a = d.pts[0]; eng?.focusSpot({ floor: d.floor, x: a[0], y: a[1], z: a[2] }, Math.max(24, len3(d.pts))); }}>Go</button>
                  {!locked && <button onClick={() => removeDim(d.id)} aria-label="Delete"><Trash2 size={13} /></button>}
                </div>
              ))}
            </div>
          )}
          {notes.length > 0 && (
            <div className="bv-group">
              <div className="bv-group-h"><MapPin size={14} /><b className="grow">Notes</b></div>
              {notes.map((n, i) => (
                <div key={n.id} className="bv-line">
                  <span className="grow"><i className="sw" style={{ background: MARK_TYPES[n.type].color }} />{i + 1}. {MARK_TYPES[n.type].label}{n.text ? `: ${n.text}` : ''} {n.photos?.length ? <ImageIcon size={12} /> : null} <small>{floorName(n.floor)} · {n.by ?? 'Someone'} {when(n.at)}</small></span>
                  <button onClick={() => { setOpenNote(n.id); eng?.focusSpot({ floor: n.floor, x: n.pos[0], y: n.pos[1], z: n.pos[2] }); }}>Go</button>
                  {!locked && <button onClick={() => removeNote(n.id)} aria-label="Delete"><Trash2 size={13} /></button>}
                </div>
              ))}
            </div>
          )}
          {!locked && totalAdded > 0 && <>
            <div className="bv-row wrap mt">
              {(building.dims?.length ?? 0) > 0 && <button className={`bv-btn ghost ${confirm === 'dims' ? 'danger' : ''}`} onClick={() => clear('dims')}>{confirm === 'dims' ? 'Tap again to clear' : 'Clear dimensions'}</button>}
              {countDots.length > 0 && <button className={`bv-btn ghost ${confirm === 'counts' ? 'danger' : ''}`} onClick={() => clear('counts')}>{confirm === 'counts' ? 'Tap again to clear' : 'Clear counts'}</button>}
              {wireShapes.length > 0 && <button className={`bv-btn ghost ${confirm === 'wires' ? 'danger' : ''}`} onClick={() => clear('wires')}>{confirm === 'wires' ? 'Tap again to clear' : 'Clear wire runs'}</button>}
              {notes.length > 0 && <button className={`bv-btn ghost ${confirm === 'notes' ? 'danger' : ''}`} onClick={() => clear('notes')}>{confirm === 'notes' ? 'Tap again to clear' : 'Clear notes'}</button>}
              <button className={`bv-btn ghost ${confirm === 'all' ? 'danger' : ''}`} onClick={() => clear('all')}>{confirm === 'all' ? 'Tap again to clear all' : 'Clear all'}</button>
            </div>
            {measures.some((m) => m.space === '3d' && m.marks.length) && (
              <button className="bv-btn primary block mt" onClick={() => void sendToTakeoff()} disabled={push.pending}><Send size={15} />Send counts and wire runs to the takeoff</button>
            )}
            <div className="muted small mt">Sent items show up in the review list and go into the estimate when the takeoff is signed off.</div>
          </>}
        </div>
      )}

      {hover && tool === 'select' && (
        <div className="bv-tip" style={{ left: hover.x + 14, top: hover.y + 14 }}>
          {hover.wire ? (() => { const r = elec?.routes.find((x) => x.id === hover.wire); const c = r && elec?.data.circuits.find((x) => x.id === r.circuitId); return r ? <><b>{r.kind === 'feeder' ? 'Feeder' : c ? `Circuit ${circuitName(c, elec!.data)}` : 'Wire'}</b><small>{r.kind === 'whip' ? r.wire : `${r.conductors} wires, ${r.wire ?? ''}`} · {c && needs.some((n) => n.circuitId === c.id) ? 'Suggested, tap to accept or change' : 'Tap for details'}</small></> : <><b>{hover.wire!.startsWith('fa-') ? 'Fire alarm wiring' : hover.wire!.startsWith('lv-') ? 'Stub up for data' : 'Suggested connection'}</b><small>{hover.wire!.startsWith('join:') ? 'See Needs attention' : 'Shown so you can follow it. Not priced here.'}</small></>; })() : hover.door ? <><b>Doorway</b><small>Tap to walk through</small></> : <>
            <b>{hoverDet?.name ?? (hover.item ? kindLabel(hover.item.kind) : hover.run ? kindLabel(hover.run.kind) : '')}</b>
            <small>{hover.item ? kindLabel(hover.item.kind) : `Run ${Math.round(hover.run?.length ?? 0)} ft`} · {floorWords((hover.item ?? hover.run)!.floor)}{hover.item?.room ? ` · ${hover.item.room}` : ''}{hoverDet ? ` · ${STATUS_TXT[hoverDet.status]}` : ''}</small>
            {hoverDet?.fixture && (hoverDet.fixture.manufacturer || hoverDet.fixture.model) ? <small>Type {hoverDet.fixture.tag}{hoverDet.fixture.manufacturer ? ` · ${hoverDet.fixture.manufacturer}` : ''}{hoverDet.fixture.model ? ` ${hoverDet.fixture.model}` : ''}</small> : null}
          </>}
        </div>
      )}
      {toast && <div className="bv-toast" role="status">{toast}</div>}
      {saving && !walk.walking && <span className={`bv-save ${saving}`}>{saving === 'saving' ? 'Saving…' : saving === 'saved' ? 'Saved to the job' : 'Not saved'}</span>}
      {bigPhoto && <div className="bv-photo-big" onClick={() => setBigPhoto(null)} role="dialog" aria-label="Photo"><img src={bigPhoto} alt="" /><button aria-label="Close"><X size={18} /></button></div>}
      {locked && <div className="bv-locked">Signed off: view only</div>}
    </div>
  );
}

