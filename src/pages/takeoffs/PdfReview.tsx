import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, X, RotateCcw, ChevronRight, ChevronLeft, AlertTriangle, SlidersHorizontal, Crosshair, FileText, Ruler, Info, Plus, MapPin, SquareDashedMousePointer, PlusSquare, Zap, Trash2 } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import type { Detection, DetectionCategory, DrawingMark, Takeoff } from '@/api/types';
import { isReviewMeasure, type ReviewMarkInput } from '@/api/reviewMarks';
import { useQuery } from '@tanstack/react-query';
import { useLookup } from '@/lib/useLookup';
import { useServer } from '@/api/http';
import { Badge, ItemPicker, Seg, Spinner } from '@/components/ui';
import { ReviewMeter } from './visuals';
import { money, num } from '@/lib/format';
import { EXCLUDED_LABEL, METHOD_LABEL, sheetLabel, unionBox, boxOf, type Box, type Drawing } from './pdf/drawing';
import PdfSheet, { type SheetFocus, type SheetHover, type SheetPick } from './pdf/PdfSheet';
import { handHint, HandLineModal, type HandTool } from './pdf/ReviewTools';
import { useSheetIndex } from './pdf/sheetText';
import { SheetJump } from './pdf/SheetJump';
import './flow.css';

const PdfSheet3D = lazy(() => import('./pdf/PdfSheet3D'));
const BuildingView = lazy(() => import('./building/BuildingView'));

const CATS: DetectionCategory[] = ['Conduit & Fittings', 'Wire', 'Devices', 'Equipment', 'Grounding', 'Other'];
type Mode = '2d' | '3d' | 'split' | 'building' | 'bsplit';

/** Review the AI takeoff on the uploaded PDF itself: every mark sits on its page at the box the AI found. */
export default function PdfReview({ t, drawing }: { t: Takeoff; drawing: Drawing }) {
  const [params, setParams] = useSearchParams();
  const L = useLookup();
  const commodities = useList('commodities').data;
  const upd = useAction(api.takeoffs.updateDetection);
  const doc = drawing.doc!;
  // Sheet numbers from the AI where it read them, otherwise from the PDF's own title blocks.
  const sheetIdx = useSheetIndex(doc);
  const sheetOf = (p: number) => { const s = drawing.sheets.get(p); const n = sheetIdx.get(p)?.number; return s?.sheetNumber || !n ? s : { ...s, page: p, sheetNumber: n }; };
  const names = useMemo(() => new Map(Array.from({ length: drawing.pages }, (_, i) => [i + 1, drawing.sheets.get(i + 1)?.sheetNumber || sheetIdx.get(i + 1)?.number || null] as [number, string | null])), [drawing.pages, drawing.sheets, sheetIdx]);

  const mode = (params.get('mode') as Mode) || '2d';
  const selected = params.get('item');
  const setParam = useCallback((k: string, v: string | null) => setParams((p) => { const n = new URLSearchParams(p); if (v == null) n.delete(k); else n.set(k, v); return n; }, { replace: true }), [setParams]);

  const [hidden, setHidden] = useState<DetectionCategory[]>([]);
  const [show, setShow] = useState({ approved: true, pending: true, rejected: false, excluded: false });
  const [flagLow, setFlagLow] = useState(true);
  const [hover, setHover] = useState<SheetHover | null>(null);
  const [focus, setFocus] = useState<SheetFocus | null>(null);
  const [layersOpen, setLayersOpen] = useState(false);
  const [hand, setHand] = useState<HandTool | null>(null);
  const handNow = useRef<HandTool | null>(null);
  handNow.current = hand;
  const [ask, setAsk] = useState<'new' | 'legend' | 'panel' | null>(null);
  const marksApi = useAction(api.takeoffs.reviewMarks);
  const similar = useAction(api.takeoffs.findSimilar, { success: 'Finding every copy of that symbol. They join the line in a minute or two.' });
  const sched = useQuery({ queryKey: ['panelSchedules', t.id], queryFn: () => api.takeoffs.panelSchedules(t.id), enabled: ask === 'panel' });
  const focusKey = useRef(0);

  const dets = useMemo(() => Object.fromEntries(t.detections.map((d) => [d.id, d])), [t.detections]);
  // Marks and runs grouped by review line and by page.
  const byDet = useMemo(() => {
    const m = new Map<string, { marks: DrawingMark[]; runs: Drawing['runs']; pages: number[] }>();
    const get = (id: string) => { if (!m.has(id)) m.set(id, { marks: [], runs: [], pages: [] }); return m.get(id)!; };
    for (const x of drawing.marks) if (x.detId) { const g = get(x.detId); g.marks.push(x); if (!g.pages.includes(x.page)) g.pages.push(x.page); }
    for (const x of drawing.runs) if (x.detId) { const g = get(x.detId); g.runs.push(x); if (!g.pages.includes(x.page)) g.pages.push(x.page); }
    m.forEach((g) => g.pages.sort((a, b) => a - b));
    return m;
  }, [drawing.marks, drawing.runs]);
  const firstMarked = useMemo(() => { const ps = [...drawing.marks, ...drawing.runs].map((x) => x.page); return ps.length ? Math.min(...ps) : 1; }, [drawing.marks, drawing.runs]);
  const page = Math.min(Math.max(1, Number(params.get('page')) || firstMarked), Math.max(1, drawing.pages));
  const setPage = useCallback((p: number) => setParam('page', String(p)), [setParam]);

  const visible = useCallback((detId: string | null, excluded?: string | null) => {
    if (excluded) return show.excluded;
    const d = detId ? dets[detId] : undefined;
    if (!d) return show.pending;
    return !hidden.includes(d.category) && show[d.status];
  }, [dets, hidden, show]);

  const pageMarks = useMemo(() => drawing.marks.filter((m) => m.page === page), [drawing.marks, page]);
  const pageRuns = useMemo(() => drawing.runs.filter((r) => r.page === page), [drawing.runs, page]);
  const counts = useMemo(() => {
    const c = new Map<number, number>();
    for (const m of drawing.marks) if (!m.excluded) c.set(m.page, (c.get(m.page) ?? 0) + 1);
    for (const r of drawing.runs) c.set(r.page, (c.get(r.page) ?? 0) + 1);
    return c;
  }, [drawing.marks, drawing.runs]);
  const onPage = useMemo(() => t.detections.filter((d) => byDet.get(d.id)?.pages.includes(page)), [t.detections, byDet, page]);
  const unplaced = useMemo(() => t.detections.filter((d) => !byDet.has(d.id)), [t.detections, byDet]);
  // Marks a reviewer added in the review, by the id they have on the sheet, so they can be labelled and taken off again.
  const handMarks = useMemo(() => {
    const m = new Map<string, { markId: string; adds: boolean }>();
    for (const x of t.measures ?? []) if (isReviewMeasure(x)) for (const k of x.marks) k.points.forEach((_, i) => m.set(`${k.id}-${i}`, { markId: k.id, adds: !!k.adds }));
    return m;
  }, [t.measures]);
  const panelNames = useMemo(() => {
    const placed = new Set(t.detections.map((d) => d.name.toUpperCase()));
    const names = [...(sched.data ?? []).map((p) => p.panel), ...(t.electrical?.nodes ?? []).filter((n) => n.type === 'panel').map((n) => n.name)];
    return [...new Set(names.map((n) => n.trim().toUpperCase()).filter(Boolean))].filter((n) => !placed.has(`PANEL ${n}`)).sort();
  }, [sched.data, t.electrical, t.detections]);
  const locked = t.status === 'Approved';

  const fly = useCallback((p: number, box: Box | null) => { if (box) setFocus({ key: ++focusKey.current, page: p, box }); }, []);
  const boundsOn = useCallback((detId: string, p: number) => {
    const g = byDet.get(detId);
    if (!g) return null;
    return unionBox([...g.marks.filter((m) => m.page === p && !m.excluded).map((m) => m.box), ...g.runs.filter((r) => r.page === p).map((r) => boxOf(r.path))])
      ?? unionBox(g.marks.filter((m) => m.page === p).map((m) => m.box));
  }, [byDet]);

  /** Select a line and show it: on this page if it's here, else on the first page it's on. */
  const select = useCallback((detId: string | null, box?: Box, zoom = false) => {
    setParam('item', detId);
    if (!detId) return;
    const g = byDet.get(detId);
    if (box) { if (zoom) fly(page, box); return; }
    if (!g || !zoom) return;
    const p = g.pages.includes(page) ? page : g.pages[0];
    if (p !== page) setPage(p);
    fly(p, boundsOn(detId, p));
  }, [setParam, byDet, page, setPage, fly, boundsOn]);

  // Arriving from the table with ?item= goes straight to it.
  const arrived = useRef(false);
  useEffect(() => {
    if (arrived.current || !selected || !drawing.marksLoaded) return;
    arrived.current = true;
    select(selected, undefined, true);
  }, [drawing.marksLoaded, selected]); // eslint-disable-line react-hooks/exhaustive-deps

  const queue = useMemo(() => t.detections.filter((d) => d.status === 'pending').sort((a, b) => a.confidence - b.confidence), [t.detections]);
  const next = useCallback(() => {
    const cur = queue.findIndex((d) => d.id === selected);
    const n = queue[(cur + 1) % Math.max(1, queue.length)];
    if (n) select(n.id, undefined, true);
  }, [queue, selected, select]);

  const setStatus = useCallback(async (status: Detection['status'], advance = true) => {
    if (!selected || locked) return;
    await upd.run(t.id, selected, { status });
    if (advance && status !== 'pending') next();
  }, [t.id, selected, locked, upd, next]);

  /** Start a hand tool. The sheet takes the clicks, so the flat sheet is shown. */
  const startHand = useCallback((h: HandTool) => {
    setHand(h);
    if (mode === '3d' || mode === 'building') setParam('mode', null);
  }, [mode, setParam]);
  const startLine = (kind: 'new' | 'legend' | 'panel', l: { name: string; category: DetectionCategory }) => {
    setAsk(null);
    // A name that is already a line adds to that line rather than making a second one.
    const ex = t.detections.find((d) => d.unit === 'EA' && d.name.trim().toLowerCase() === l.name.trim().toLowerCase());
    startHand({ kind, name: l.name, line: l, ...(ex ? { detId: ex.id, color: ex.color } : {}) });
  };
  const onPick = async ({ point, box }: { point: [number, number]; box?: Box }) => {
    if (!hand || marksApi.pending) return;
    const adds = hand.kind !== 'place';
    const body: ReviewMarkInput = hand.detId ? { op: 'add', detId: hand.detId, page, points: [point], adds } : { op: 'add', line: hand.line, page, points: [point], adds };
    const r = await marksApi.run(t.id, body);
    // Done (or Esc) while it saved: the mark is kept, the tool stays off.
    if (!r || handNow.current !== hand) return;
    const detId = r.changedId ?? hand.detId;
    if (detId) setParam('item', detId);
    if (hand.kind === 'panel') { setHand(null); return; }
    if (hand.kind === 'legend') {
      if (useServer && t.hasFile && box) {
        setHand(null);
        await similar.run(t.id, page, box, hand.name);
      } else setHand({ kind: 'add', name: hand.name, detId }); // no AI to search here: click each copy instead
      return;
    }
    setHand({ ...hand, detId });
  };
  const removeHand = (detId: string, markId: string) => { void marksApi.run(t.id, { op: 'remove', detId, markId }); };
  const pick: SheetPick | null = hand && !locked ? { mode: hand.kind === 'legend' ? 'box' : 'point', color: hand.color, onPick } : null;

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, select, textarea') || e.metaKey || e.ctrlKey) return;
      if (e.key === 'n' || e.key === 'N') next();
      else if ((e.key === 'a' || e.key === 'A') && selected) setStatus('approved');
      else if ((e.key === 'r' || e.key === 'R') && selected) setStatus('rejected');
      else if (e.key === 'Escape') { if (hand) setHand(null); else setParam('item', null); }
      else if (e.key === '1') setParam('mode', null);
      else if (e.key === '2') setParam('mode', '3d');
      else if (e.key === '3') setParam('mode', 'split');
      else if (e.key === '4') setParam('mode', 'building');
      else if (e.key === ']' || e.key === 'PageDown') { if (page < drawing.pages) setPage(page + 1); }
      else if (e.key === '[' || e.key === 'PageUp') { if (page > 1) setPage(page - 1); }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [next, selected, setStatus, setParam, page, drawing.pages, setPage, hand]);

  const project = L.project(t.projectId);
  const sel = selected ? dets[selected] : undefined;
  const hov = hover?.detId ? dets[hover.detId] : undefined;
  const pending = queue.length;
  const sheet = drawing.sheets.get(page);
  const common = { doc, page, sheet, marks: pageMarks, runs: pageRuns, dets, show: visible, selected, focus, onHover: setHover, onSelect: (d: string | null, b?: Box) => select(d, b) };
  const view2d = <PdfSheet {...common} flagLow={flagLow} pick={pick} />;
  const view3d = <Suspense fallback={<div className="plan3d center"><Spinner small /></div>}><PdfSheet3D {...common} /></Suspense>;
  const bmode = mode === 'building' || mode === 'bsplit';
  const viewB = (
    <Suspense fallback={<div className="plan3d center"><Spinner small /></div>}>
      <BuildingView t={t} source={{ kind: 'pdf', drawing }} selected={selected} onSelect={(d) => select(d)} onStatus={(s) => setStatus(s)} onNext={next} onDetails={() => setParam('mode', null)} locked={locked}
        page={page} onPage={setPage} split={mode === 'bsplit'} onSplit={(on) => setParam('mode', on ? 'bsplit' : 'building')} />
    </Suspense>
  );
  const noAi = drawing.marksLoaded && !drawing.marks.some((m) => m.method !== 'manual') && !drawing.runs.length && t.detections.some((d) => d.aiQty > 0);

  return (
    <div className="viewer">
      <div className="viewer-bar">
        <Link to={`/takeoffs/${t.id}`} className="btn btn-secondary flow-btn"><ArrowLeft size={18} /><span>Back to list</span></Link>
        <div className="viewer-title">
          <b className="truncate">{t.fileName}</b>
          <span className="muted small truncate">{project?.name} · {drawing.pages} pages · {pending ? `${pending} to review` : locked ? 'Signed off' : 'All reviewed'}</span>
        </div>
        <ReviewMeter t={t} />
        <div className="viewer-sheets row" style={{ gap: 4 }}>
          <button className="btn btn-ghost btn-icon btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label="Previous sheet"><ChevronLeft size={16} /></button>
          <select className="select input-sm" value={page} onChange={(e) => setPage(+e.target.value)} aria-label="Sheet">
            {Array.from({ length: drawing.pages }, (_, i) => i + 1).map((p) => <option key={p} value={p}>{sheetLabel(p, sheetOf(p))}{counts.get(p) ? ` (${counts.get(p)})` : ''}</option>)}
          </select>
          <button className="btn btn-ghost btn-icon btn-sm" disabled={page >= drawing.pages} onClick={() => setPage(page + 1)} aria-label="Next sheet"><ChevronRight size={16} /></button>
          <SheetJump pages={drawing.pages} page={page} names={names} onPage={setPage} />
        </div>
        <Seg value={mode === 'bsplit' ? 'building' : mode} onChange={(m) => setParam('mode', m === '2d' ? null : m)} options={[{ key: '2d', label: '2D' }, { key: '3d', label: '3D' }, { key: 'split', label: 'Split' }, { key: 'building', label: 'Building' }]} />
        <button className={`btn btn-sm btn-secondary viewer-layers-btn ${layersOpen ? 'on' : ''} ${bmode ? 'bv-hide' : ''}`} onClick={() => setLayersOpen((o) => !o)}><SlidersHorizontal size={15} />Layers</button>
        {!locked && (pending
          ? <button className="btn btn-primary flow-btn viewer-next" onClick={next}><span>Next item to check</span><ChevronRight size={18} /></button>
          : <Link className="btn btn-primary flow-btn viewer-next" to={`/takeoffs/${t.id}`}><Check size={18} /><span>All checked: finish</span><ChevronRight size={18} /></Link>)}
      </div>
      {noAi && <div className="measure-hint"><Info size={15} />{useServer ? 'The AI counted this set but didn\'t send positions, so only hand measurements are drawn. Re-run the AI takeoff to get marks on the sheets.' : 'This offline demo simulates the AI, so its counts have no positions on the sheets. Hand measurements are drawn.'}</div>}
      {hand && !locked && (
        <div className="measure-hint hand-hint" role="status">
          <MapPin size={15} /><span className="grow">{handHint(hand, hand.detId && dets[hand.detId] ? `${num(dets[hand.detId].qty)} ${dets[hand.detId].unit}` : undefined)}{hand.kind === 'legend' && !useServer ? ' Then click each copy to count it.' : ''}</span>
          {marksApi.pending && <Spinner small />}
          <button className="btn btn-sm btn-primary" onClick={() => setHand(null)}>Done</button>
        </div>
      )}
      {ask && <HandLineModal kind={ask} panels={panelNames} onClose={() => setAsk(null)} onDone={(l) => startLine(ask, l)} />}

      <div className={`viewer-body ${bmode ? 'bv-mode' : ''}`}>
        <aside className={`viewer-layers ${layersOpen ? 'open' : ''}`}>
          <div className="vl-sec">
            <div className="vl-h">Sheets</div>
            {Array.from({ length: drawing.pages }, (_, i) => i + 1).filter((p) => counts.get(p) || drawing.sheets.has(p) || names.get(p) || drawing.pages <= 40).map((p) => (
              <button key={p} className={`vl-sheet ${page === p ? 'on' : ''}`} onClick={() => { setPage(p); setLayersOpen(false); }}>
                <FileText size={14} /><span className="truncate grow">{sheetLabel(p, sheetOf(p))}</span><span className="muted small">{counts.get(p) ?? ''}</span>
              </button>
            ))}
          </div>
          <div className="vl-sec">
            <div className="vl-h">Layers</div>
            {CATS.map((c) => {
              const n = onPage.filter((d) => d.category === c).length;
              if (!n) return null;
              return (
                <label key={c} className="vl-row">
                  <input type="checkbox" checked={!hidden.includes(c)} onChange={(e) => setHidden((h) => (e.target.checked ? h.filter((x) => x !== c) : [...h, c]))} />
                  <span className="grow">{c}</span><span className="muted small">{n}</span>
                </label>
              );
            })}
            {!onPage.length && <div className="muted small" style={{ padding: '2px 16px' }}>Nothing marked on this sheet.</div>}
          </div>
          <div className="vl-sec">
            <div className="vl-h">Show</div>
            {(['approved', 'pending', 'rejected'] as const).map((s) => (
              <label key={s} className="vl-row"><input type="checkbox" checked={show[s]} onChange={(e) => setShow((x) => ({ ...x, [s]: e.target.checked }))} /><span className="grow">{s === 'pending' ? 'To review' : s[0].toUpperCase() + s.slice(1)}</span><span className="muted small">{t.detections.filter((d) => d.status === s).length}</span></label>
            ))}
            <label className="vl-row"><input type="checkbox" checked={show.excluded} onChange={(e) => setShow((x) => ({ ...x, excluded: e.target.checked }))} /><span className="grow">Found but not counted</span><span className="muted small">{drawing.marks.filter((m) => m.excluded).length}</span></label>
            <label className="vl-row"><input type="checkbox" checked={flagLow} onChange={(e) => setFlagLow(e.target.checked)} /><span className="grow">Cloud low-confidence marks</span><AlertTriangle size={13} color="var(--warn)" /></label>
          </div>
          <div className="vl-sec vl-items">
            <div className="vl-h">On this sheet</div>
            {CATS.filter((c) => !hidden.includes(c)).map((c) => onPage.filter((d) => d.category === c && show[d.status]).map((d) => (
              <button key={d.id} className={`vl-item ${selected === d.id ? 'on' : ''}`} onClick={() => { select(d.id, undefined, true); setLayersOpen(false); }}>
                <span className="swatch" style={{ background: d.color }} /><span className="truncate grow">{d.name}</span>
                <span className="muted small">{pageMarks.filter((m) => m.detId === d.id && !m.excluded).length || ''}</span>
                {d.status === 'pending' ? <span className="dot warn" title="To review" /> : d.status === 'approved' ? <Check size={13} color="var(--ok)" /> : <X size={13} color="var(--danger)" />}
              </button>
            )))}
            {unplaced.length > 0 && <>
              <div className="vl-h" style={{ marginTop: 10 }}>Not marked on a sheet</div>
              {unplaced.map((d) => (
                <button key={d.id} className={`vl-item ${selected === d.id ? 'on' : ''}`} onClick={() => select(d.id)}>
                  <span className="swatch" style={{ background: d.color }} /><span className="truncate grow">{d.name}</span>
                  {d.status === 'pending' ? <span className="dot warn" title="To review" /> : d.status === 'approved' ? <Check size={13} color="var(--ok)" /> : <X size={13} color="var(--danger)" />}
                </button>
              ))}
            </>}
          </div>
        </aside>

        <div className={`viewer-canvas ${mode === 'bsplit' ? 'split' : mode}`}>
          {(mode === '2d' || mode === 'split' || mode === 'bsplit') && <div className="vc-pane">{view2d}</div>}
          {(mode === '3d' || mode === 'split') && <div className="vc-pane">{view3d}</div>}
          {bmode && <div className="vc-pane">{viewB}</div>}
          {hover && (
            <div className="plan-tip" style={{ left: hover.cx + 14, top: hover.cy + 14 }}>
              <div className="row" style={{ gap: 6 }}><span className="swatch" style={{ background: hov?.color ?? '#64748b' }} /><b>{hov?.name ?? 'Not on a review line'}</b></div>
              {hover.mark && <div className="muted small">{METHOD_LABEL[hover.mark.method ?? ''] ?? 'AI match'}{hover.mark.method !== 'manual' ? ` · ${Math.round(hover.mark.confidence * 100)}% sure` : ''}</div>}
              {hover.mark?.excluded && <div className="small" style={{ color: 'var(--warn)' }}>Not counted: {EXCLUDED_LABEL[hover.mark.excluded]?.toLowerCase() ?? hover.mark.excluded}</div>}
              {hover.run && <div className="small">{hover.run.lengthFt != null ? `Run ${num(hover.run.lengthFt, 1)} ft` : 'Run'}</div>}
              {hov && <div className="small">{num(hov.qty)} {hov.unit} on the line · {hov.status === 'pending' ? 'to review' : hov.status}</div>}
            </div>
          )}
        </div>

        <aside className="viewer-detail">
          {sel ? <Detail d={sel} t={t} drawing={drawing} page={page} group={byDet.get(sel.id)} locked={locked} commodities={commodities} queueLeft={pending}
            onStatus={setStatus} onNext={next}
            onQty={(q) => upd.run(t.id, sel.id, { qty: q })} onMatch={(c) => upd.run(t.id, sel.id, { commodityId: c })}
            onGo={(p, b) => { if (p !== page) setPage(p); fly(p, b ?? boundsOn(sel.id, p)); }} onClose={() => { setHand(null); setParam('item', null); }}
            hand={hand?.detId === sel.id ? hand.kind : null} handMarks={handMarks}
            onHand={(kind) => startHand({ kind, name: sel.name, detId: sel.id, color: sel.color })} onRemoveHand={(markId) => removeHand(sel.id, markId)} />
            : <Summary t={t} page={page} label={sheetLabel(page, sheet)} onPage={onPage} marks={pageMarks.filter((m) => !m.excluded).length} excluded={pageMarks.filter((m) => m.excluded).length} pending={pending} locked={locked} onStart={next} onPick={(id) => select(id, undefined, true)} modelVersion={drawing.modelVersion}
              onAsk={setAsk} />}
        </aside>
      </div>
    </div>
  );
}

function Summary({ t, page, label, onPage, marks, excluded, pending, locked, onStart, onPick, modelVersion, onAsk }: {
  t: Takeoff; page: number; label: string; onPage: Detection[]; marks: number; excluded: number; pending: number; locked: boolean;
  onStart: () => void; onPick: (id: string) => void; modelVersion: string | null; onAsk: (k: 'new' | 'legend' | 'panel') => void;
}) {
  const low = onPage.filter((d) => d.confidence < 0.8);
  return (
    <div className="vd">
      <div className="vd-k">Sheet {page} of {t.pages}</div>
      <h3 className="vd-h">{label}</h3>
      <div className="vd-stats">
        <div><span>Marks</span><b>{marks}</b>{excluded > 0 && <small className="muted">+{excluded} not counted</small>}</div>
        <div><span>Lines here</span><b>{onPage.length}</b></div>
        <div><span>To review</span><b style={{ color: onPage.some((d) => d.status === 'pending') ? 'var(--warn)' : undefined }}>{onPage.filter((d) => d.status === 'pending').length}</b></div>
      </div>
      {!locked && pending > 0 && <button className="btn btn-primary btn-block mt16" onClick={onStart}>Start reviewing <ChevronRight size={15} /></button>}
      {low.length > 0 && (
        <div className="mt24">
          <div className="vl-h">Check these first</div>
          {[...low].sort((a, b) => a.confidence - b.confidence).map((d) => (
            <button key={d.id} className="vl-item" onClick={() => onPick(d.id)}>
              <span className="swatch" style={{ background: d.color }} /><span className="truncate grow">{d.name}</span>
              <span className="small" style={{ color: 'var(--warn)' }}>{Math.round(d.confidence * 100)}%</span>
            </button>
          ))}
        </div>
      )}
      <div className="vd-sec">
        <Link className="btn btn-sm btn-secondary" to={`/takeoffs/${t.id}/measure`}><Ruler size={14} />Count or measure by hand</Link>
        {modelVersion && <div className="muted small mt8">AI model {modelVersion}</div>}
      </div>
      {!locked && (
        <div className="vd-sec hand-tools">
          <div className="vl-h">Something missing on the drawing?</div>
          <button className="btn btn-sm btn-secondary" onClick={() => onAsk('new')}><PlusSquare size={14} />New line from the sheet</button>
          <button className="btn btn-sm btn-secondary" onClick={() => onAsk('legend')}><SquareDashedMousePointer size={14} />Make a legend symbol</button>
          <button className="btn btn-sm btn-secondary" onClick={() => onAsk('panel')}><Zap size={14} />Place a missing panel</button>
          <div className="muted small">To add a missed one to a line, or show where a line is, pick the line first.</div>
        </div>
      )}
      <div className="vd-keys mt24">
        <div className="vl-h">Shortcuts</div>
        <div><kbd>N</kbd> next item to review</div><div><kbd>A</kbd> approve · <kbd>R</kbd> reject</div><div><kbd>[</kbd> <kbd>]</kbd> previous / next sheet</div>
        <div><kbd>1</kbd> 2D · <kbd>2</kbd> 3D · <kbd>3</kbd> split · <kbd>4</kbd> building</div><div><kbd>Esc</kbd> clear selection · scroll to zoom, drag to pan</div>
      </div>
    </div>
  );
}

function Detail({ d, t, drawing, page, group, locked, commodities, queueLeft, onStatus, onNext, onQty, onMatch, onGo, onClose, hand, handMarks, onHand, onRemoveHand }: {
  d: Detection; t: Takeoff; drawing: Drawing; page: number; group?: { marks: DrawingMark[]; runs: Drawing['runs']; pages: number[] };
  locked: boolean; commodities: { id: string; name: string; unit: string; unitCost: number }[]; queueLeft: number;
  onStatus: (s: Detection['status'], advance?: boolean) => void; onNext: () => void; onQty: (q: number) => void; onMatch: (c: string | null) => void;
  onGo: (page: number, box?: Box) => void; onClose: () => void;
  hand: HandTool['kind'] | null; handMarks: Map<string, { markId: string; adds: boolean }>; onHand: (k: 'add' | 'place') => void; onRemoveHand: (markId: string) => void;
}) {
  const c = commodities.find((x) => x.id === d.commodityId);
  const conf = Math.round(d.confidence * 100);
  const here = group?.marks.filter((m) => m.page === page) ?? [];
  const methods = useMemo(() => {
    const m = new Map<string, number>();
    for (const x of group?.marks ?? []) if (!x.excluded) m.set(x.method ?? '', (m.get(x.method ?? '') ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [group]);
  const excluded = group?.marks.filter((m) => m.excluded) ?? [];
  return (
    <div className="vd">
      <div className="row between">
        <div className="vd-k">{d.category}</div>
        <button className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="Close details"><X size={15} /></button>
      </div>
      <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}><span className="swatch" style={{ background: d.color, marginTop: 6 }} /><h3 className="vd-h">{d.name}</h3></div>
      <div className="row wrap" style={{ gap: 6 }}><Badge>{d.status === 'pending' ? 'To review' : d.status}</Badge></div>

      <div className="vd-stats mt16">
        <div><span>Quantity</span>{locked ? <b>{num(d.qty)}</b> : <input className="input input-sm mono" style={{ width: 80 }} defaultValue={d.qty} key={d.id + d.qty} inputMode="numeric" aria-label="Quantity" onBlur={(e) => { const v = Math.max(0, Math.round(+e.target.value || 0)); if (v !== d.qty) onQty(v); }} />}<small className="muted">{d.unit}{d.aiQty && d.qty !== d.aiQty ? ` · AI ${num(d.aiQty)}` : ''}</small></div>
        <div><span>Confidence</span><b style={{ color: conf < 80 ? 'var(--warn)' : undefined }}>{conf}%</b><div className="conf-bar"><i style={{ width: `${conf}%`, background: conf < 80 ? 'var(--warn)' : 'var(--ok)' }} /></div></div>
        <div><span>Extended</span><b>{c ? money(c.unitCost * d.qty, 0) : '—'}</b><small className="muted">{c ? `${money(c.unitCost)}/${c.unit}` : 'No price match'}</small></div>
      </div>

      {!locked ? (
        <div className="mt16"><ItemPicker className="input-sm" items={commodities} value={d.commodityId} onChange={onMatch} noneLabel="Not matched to price list" ariaLabel="Price list match" /></div>
      ) : <div className="muted small mt16">Priced as {c?.name ?? 'not matched'}</div>}

      {!locked && (
        <div className="vd-actions">
          {d.status === 'pending' ? <>
            <button className="btn btn-success" onClick={() => onStatus('approved')}><Check size={15} />Approve<kbd className="k">A</kbd></button>
            <button className="btn btn-secondary" onClick={() => onStatus('rejected')}><X size={15} />Reject<kbd className="k">R</kbd></button>
          </> : <button className="btn btn-secondary" onClick={() => onStatus('pending', false)}><RotateCcw size={14} />Undo {d.status === 'approved' ? 'approval' : 'rejection'}</button>}
          {queueLeft > 0 && <button className="btn btn-ghost" onClick={onNext}>Next <ChevronRight size={15} /><kbd className="k">N</kbd></button>}
        </div>
      )}

      {!locked && (
        <div className="vd-sec hand-tools">
          <div className="vl-h">Fix on the sheet</div>
          {d.unit === 'EA' && <button className={`btn btn-sm ${hand === 'add' || hand === 'new' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => onHand('add')}><Plus size={14} />Add one the AI missed</button>}
          <button className={`btn btn-sm ${hand === 'place' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => onHand('place')}><MapPin size={14} />{group ? 'Mark another spot' : 'Show where it is on the sheet'}</button>
          <div className="muted small">{d.unit === 'EA' ? 'Adding one raises the count by 1. Showing a spot only places it, for the 3D view and the circuits.' : 'Showing a spot only places it, for the 3D view and the circuits. The quantity stays as it is.'}</div>
        </div>
      )}

      <div className="vd-sec">
        <div className="vl-h">Where it was found</div>
        {group ? group.pages.map((p) => {
          const ms = group.marks.filter((m) => m.page === p);
          const counted = ms.filter((m) => !m.excluded).length, rs = group.runs.filter((r) => r.page === p);
          return (
            <button key={p} className={`vl-item ${p === page ? 'on' : ''}`} onClick={() => onGo(p)}>
              <FileText size={13} className="muted" /><span className="grow truncate">{sheetLabel(p, drawing.sheets.get(p))}</span>
              <span className="small muted">{[counted ? `${counted} mark${counted === 1 ? '' : 's'}` : '', rs.length ? `${rs.length} run${rs.length === 1 ? '' : 's'}` : '', ms.length - counted ? `${ms.length - counted} not counted` : ''].filter(Boolean).join(' · ')}</span>
            </button>
          );
        }) : <div className="muted small">{d.aiQty === 0 ? 'Added by a reviewer, with no spot on the drawing yet.' : d.pages.length ? `The AI counted it on ${d.pages.map((p) => `p. ${p}`).join(', ')} without positions.` : 'No positions on the drawing.'}</div>}
        {methods.length > 0 && <div className="muted small mt8">{methods.map(([m, n]) => `${n} by ${(METHOD_LABEL[m] ?? 'AI match').toLowerCase()}`).join(' · ')}</div>}
        {excluded.length > 0 && <div className="small mt8" style={{ color: 'var(--warn-text)' }}>{excluded.length} more found but not counted ({[...new Set(excluded.map((m) => EXCLUDED_LABEL[m.excluded!]?.toLowerCase() ?? m.excluded))].join(', ')}). Turn on “Found but not counted” to see them.</div>}
        {group && <button className="btn btn-sm btn-secondary mt8" onClick={() => onGo(group.pages.includes(page) ? page : group.pages[0])}><Crosshair size={14} />Zoom to all on {group.pages.includes(page) ? 'this sheet' : 'its sheet'}</button>}
      </div>

      {here.length > 0 && (
        <div className="vd-sec">
          <div className="vl-h">Marks on this sheet</div>
          {here.slice(0, 40).map((m, i) => {
            const h = handMarks.get(m.id);
            return (
              <div key={m.id} className="row" style={{ gap: 2 }}>
                <button className="vl-item grow" onClick={() => onGo(page, m.box)}>
                  <span className="grow truncate">{i + 1}. {h ? (h.adds ? 'Added by hand' : 'Placed by hand') : METHOD_LABEL[m.method ?? ''] ?? 'AI match'}{m.excluded ? ' · not counted' : ''}</span>
                  {m.method !== 'manual' && <span className="small" style={{ color: m.confidence < 0.8 ? 'var(--warn)' : 'var(--text-3)' }}>{Math.round(m.confidence * 100)}%</span>}
                </button>
                {h && !locked && <button className="btn btn-ghost btn-icon btn-sm" aria-label={`Remove hand mark ${i + 1}`} title={h.adds ? 'Remove (the count goes down by 1)' : 'Remove this spot'} onClick={() => onRemoveHand(h.markId)}><Trash2 size={13} /></button>}
              </div>
            );
          })}
          {here.length > 40 && <div className="muted small">and {here.length - 40} more</div>}
        </div>
      )}
      {t.status !== 'Approved' && d.aiQty > 0 && group && <div className="muted small mt8">Marks the AI got wrong? Adjust the quantity above; the marks stay as the AI saw them.</div>}
    </div>
  );
}
