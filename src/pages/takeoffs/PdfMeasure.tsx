import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PenLine, ChevronLeft, ChevronRight, Crosshair, MoveHorizontal, Eraser, FileUp, Hash, Minus, Plus, Ruler, Send, Trash2, Hand, ScanLine, FileText, Sparkles } from 'lucide-react';
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&inline';
import api, { measureQty } from '@/api';
import { useAction, useList } from '@/api/hooks';
import type { Measure, Redline, RedlineKind } from '@/api/types';
import { cloudPath } from '@/api/redlines';
import { isReviewMeasure } from '@/api/reviewMarks';
import { Empty, ItemPicker, PageHeader, Spinner, useConfirm } from '@/components/ui';
import { loadFile, saveFile } from '@/lib/files';
import { useServer } from '@/api/http';
import { num, uid } from '@/lib/format';
import { SCALES, samplePlanPdf } from './pdf/samplePdf';
import { useSheetIndex } from './pdf/sheetText';
import { SheetJump } from './pdf/SheetJump';

let worker: Worker | null = null;
function ensureWorker() {
  if (!worker) { worker = new PdfWorker(); pdfjs.GlobalWorkerOptions.workerPort = worker; }
}

const COLORS = ['#2563eb', '#16a34a', '#db2777', '#ea580c', '#7c3aed', '#0891b2', '#ca8a04', '#dc2626'];
type Tool = 'pan' | 'mark' | 'erase' | 'calibrate' | 'find' | 'tape' | 'redline';
const RED = '#dc2626';
const RL_LABEL: Record<RedlineKind, string> = { cloud: 'Cloud', line: 'Line', arrow: 'Arrow', text: 'Text' };
type Pt = [number, number];
const dist = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const polyLen = (p: Pt[]) => p.slice(1).reduce((a, q, i) => a + dist(p[i], q), 0);
const feetLabel = (ft: number) => { const inch = Math.round(ft * 12); return `${Math.floor(inch / 12)}'-${inch % 12}"`; };

/** Manual takeoff on the real PDF: render each sheet, set its scale, count symbols and measure runs. */
export default function PdfMeasure() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const confirm = useConfirm();
  const t = useList('takeoffs').data.find((x) => x.id === id);
  const commodities = useList('commodities').data;
  const save = useAction(api.takeoffs.saveMeasures, { silentError: true });
  const push = useAction(api.takeoffs.pushMeasures, { success: (n) => `${n} measured item${n === 1 ? '' : 's'} sent to the takeoff review` });
  const setHasFile = useAction(api.takeoffs.setHasFile);
  const similar = useAction(api.takeoffs.findSimilar, { success: 'The AI is finding every copy. They appear in the takeoff review in a minute or two.' });

  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [fileState, setFileState] = useState<'loading' | 'missing' | 'ready' | 'error'>('loading');
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [size, setSize] = useState({ w: 0, h: 0, fit: 1 });
  const [measures, setMeasures] = useState<Measure[]>([]);
  const [scales, setScales] = useState<Record<number, number>>({});
  const [active, setActive] = useState<string | null>(null);
  const [params] = useSearchParams();
  const [tool, setTool] = useState<Tool>(params.get('tool') === 'find' && useServer ? 'find' : 'mark');
  const [draft, setDraft] = useState<Pt[]>([]);
  const [hover, setHover] = useState<Pt | null>(null);
  const [calib, setCalib] = useState<{ pts: Pt[]; feet: string }>({ pts: [], feet: '' });
  const [find, setFind] = useState<{ pts: Pt[]; name: string }>({ pts: [], name: '' });
  const [tape, setTape] = useState<{ pts: Pt[]; done: boolean }>({ pts: [], done: false });
  const [fromSheet, setFromSheet] = useState<Record<number, string>>({});
  // Redlines: red clouds, lines, arrows and text on the sheet. Notes only, so they stay editable after sign-off.
  const saveRl = useAction(api.takeoffs.saveRedlines, { silentError: true });
  const [redlines, setRedlinesState] = useState<Redline[]>([]);
  const [rlKind, setRlKind] = useState<RedlineKind>('cloud');
  const [rlDraft, setRlDraft] = useState<Pt[]>([]);
  const [rlText, setRlText] = useState('');
  const [showRl, setShowRl] = useState(true);
  useEffect(() => { setRedlinesState(t?.redlines ?? []); }, [t?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const setRedlines = (next: Redline[]) => { setRedlinesState(next); void saveRl.run(id, next); };
  const addRedline = (kind: RedlineKind, pts: Pt[], text = '') => { setRedlines([...redlines, { id: uid('rl-'), page, kind, pts, text, by: '', at: new Date().toISOString() }]); setRlDraft([]); setRlText(''); };
  const anchor = useRef<{ fx: number; fy: number; cx: number; cy: number } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const loaded = useRef(false);
  const renderTask = useRef<RenderTask | null>(null);
  const drag = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const locked = t?.status === 'Approved';

  // Start from what's saved on the takeoff, once.
  useEffect(() => {
    if (!t || loaded.current) return;
    loaded.current = true;
    // Marks added in the review are changed there, not here.
    const own = (t.measures ?? []).filter((m) => !isReviewMeasure(m));
    setMeasures(own);
    setScales(t.scales ?? {});
    setActive(own[0]?.id ?? null);
  }, [t]);

  // Autosave measurements and scales.
  useEffect(() => {
    if (!loaded.current || locked) return;
    const h = window.setTimeout(() => { save.run(id, measures, scales).catch(() => undefined); }, 600);
    return () => window.clearTimeout(h);
  }, [measures, scales]); // eslint-disable-line react-hooks/exhaustive-deps

  const openBlob = useCallback(async (blob: Blob) => {
    ensureWorker();
    try {
      const d = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
      setDoc(d); setPage(1); setFileState('ready');
    } catch { setFileState('error'); }
  }, []);

  // Wait for the takeoff so a drawing that was never uploaded isn't asked for (that request can only fail).
  const known = !!t;
  const remote = t?.hasFile !== false;
  useEffect(() => {
    if (!known) return;
    let off = false;
    loadFile(id, { remote }).then((b) => { if (off) return; if (b) openBlob(b); else setFileState('missing'); });
    return () => { off = true; };
  }, [id, openBlob, known, remote]);

  const attach = async (blob: Blob) => {
    setFileState('loading');
    await saveFile(id, blob);
    setHasFile.run(id, true);
    openBlob(blob);
  };

  // Render the current sheet whenever the page, zoom or available width changes.
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fileState]);
  useEffect(() => {
    if (!doc || !width || !canvas.current) return;
    let off = false;
    doc.getPage(page).then((p) => {
      if (off || !canvas.current) return;
      const base = p.getViewport({ scale: 1 });
      const fit = Math.max(0.2, (width - 24) / base.width);
      const vp = p.getViewport({ scale: fit * zoom });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const c = canvas.current;
      c.width = Math.floor(vp.width * dpr); c.height = Math.floor(vp.height * dpr);
      c.style.width = `${vp.width}px`; c.style.height = `${vp.height}px`;
      renderTask.current?.cancel();
      const task = p.render({ canvasContext: c.getContext('2d')!, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
      renderTask.current = task;
      task.promise.catch(() => undefined);
      setSize({ w: base.width, h: base.height, fit });
    });
    return () => { off = true; };
  }, [doc, page, zoom, width]);

  // Sheet numbers and printed scales, read from the drawing's own text.
  const sheetIdx = useSheetIndex(doc);
  const names = useMemo(() => new Map([...sheetIdx].map(([p, s]) => [p, s.number])), [sheetIdx]);
  const printed = sheetIdx.get(page)?.scale ?? null;
  useEffect(() => {
    if (!loaded.current || locked || !printed || scales[page]) return;
    setScales((s) => (s[page] ? s : { ...s, [page]: printed.ptsPerFt }));
    setFromSheet((f) => ({ ...f, [page]: printed.label }));
  }, [printed, page]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setTape({ pts: [], done: false }); }, [page]);

  // Keep the spot under the mouse still while zooming with the scroll wheel.
  useLayoutEffect(() => {
    const a = anchor.current, el = wrap.current;
    if (!a || !el) return;
    anchor.current = null;
    el.scrollLeft = a.fx * size.w * size.fit * zoom - a.cx + 12;
    el.scrollTop = a.fy * size.h * size.fit * zoom - a.cy + 12;
  }, [zoom]); // eslint-disable-line react-hooks/exhaustive-deps
  const wheel = (e: React.WheelEvent) => {
    if (e.shiftKey) return; // Shift + scroll still scrolls the sheet. The page scroll is blocked by the listener below.
    const el = wrap.current, sheet = el?.querySelector('.measure-sheet');
    if (!el || !sheet) return;
    const sr = sheet.getBoundingClientRect(), wr = el.getBoundingClientRect();
    anchor.current = { fx: (e.clientX - sr.left) / sr.width, fy: (e.clientY - sr.top) / sr.height, cx: e.clientX - wr.left, cy: e.clientY - wr.top };
    const f = Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) / 300);
    setZoom((z) => Math.min(8, Math.max(0.5, z * f)));
  };
  // React's onWheel is passive, so block the page scroll with a real listener.
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const h = (e: WheelEvent) => { if (!e.shiftKey) e.preventDefault(); };
    el.addEventListener('wheel', h, { passive: false });
    return () => el.removeEventListener('wheel', h);
  }, [fileState]);

  const am = measures.find((m) => m.id === active) ?? null;
  const k = size.fit * zoom; // screen px per page unit
  const ptsPerFt = scales[page] ?? (locked ? printed?.ptsPerFt : undefined);
  const setMeasure = (mid: string, patch: Partial<Measure>) => setMeasures((ms) => ms.map((m) => (m.id === mid ? { ...m, ...patch } : m)));

  const toPage = (e: React.MouseEvent): Pt => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * size.w, ((e.clientY - r.top) / r.height) * size.h];
  };
  const finishRl = useCallback(() => {
    if (tool !== 'redline' || rlKind !== 'line' || rlDraft.length < 2) return;
    addRedline('line', rlDraft);
  }, [tool, rlKind, rlDraft]); // eslint-disable-line react-hooks/exhaustive-deps
  const finishLine = useCallback(() => {
    if (!am || am.kind !== 'length') return setDraft([]);
    const pts = draft.filter((p, i) => i === 0 || dist(p, draft[i - 1]) > 1);
    if (pts.length >= 2) setMeasure(am.id, { marks: [...am.marks, { id: uid('mk-'), page, points: pts }] });
    setDraft([]);
  }, [am, draft, page]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input,select,textarea')) return;
      if (e.key === 'Escape') { setRlDraft([]); setDraft([]); setCalib({ pts: [], feet: '' }); setFind({ pts: [], name: '' }); setTape({ pts: [], done: false }); }
      if (e.key === 'Enter') { if (tool === 'tape') setTape((t) => ({ ...t, done: t.pts.length >= 2 })); else if (tool === 'redline') finishRl(); else finishLine(); }
      if (e.key === 'm') setTool('tape');
      if (e.key === 'Backspace' && draft.length) { e.preventDefault(); setDraft((d) => d.slice(0, -1)); }
      if (e.key === 'c') setTool('mark');
      if (e.key === 'h' || e.key === ' ') setTool('pan');
      if (e.key === '+' || e.key === '=') setZoom((z) => Math.min(8, z * 1.25));
      if (e.key === '-') setZoom((z) => Math.max(0.5, z / 1.25));
    };
    document.addEventListener('keydown', h);
    return () => document.removeEventListener('keydown', h);
  }, [finishLine, draft.length, tool, finishRl]);

  const click = (e: React.MouseEvent) => {
    if (tool === 'pan' || tool === 'erase') return;
    const p = toPage(e);
    if (tool === 'tape') { setTape((t) => (t.done ? { pts: [p], done: false } : { pts: [...t.pts, p], done: false })); return; }
    if (tool === 'redline') {
      if (rlKind === 'text') { setRlDraft([p]); return; }
      if ((rlKind === 'cloud' || rlKind === 'arrow') && rlDraft.length === 1) { addRedline(rlKind, [rlDraft[0], p]); return; }
      setRlDraft((d) => [...d, p]);
      return;
    }
    if (locked) return;
    if (tool === 'calibrate') { setCalib((c) => ({ pts: c.pts.length >= 2 ? [p] : [...c.pts, p], feet: c.feet })); return; }
    if (tool === 'find') { setFind((f) => ({ pts: f.pts.length >= 2 ? [p] : [...f.pts, p], name: f.name })); return; }
    if (!am) return;
    if (am.kind === 'count') setMeasure(am.id, { marks: [...am.marks, { id: uid('mk-'), page, points: [p] }] });
    else setDraft((d) => [...d, p]);
  };
  const erase = (m: Measure, markId: string) => { if (tool === 'erase' && !locked) setMeasure(m.id, { marks: m.marks.filter((x) => x.id !== markId) }); };
  const addMeasure = (kind: Measure['kind']) => {
    const m: Measure = { id: uid('ms-'), name: kind === 'count' ? 'New count' : 'New run', kind, color: COLORS[measures.length % COLORS.length], commodityId: null, wastePct: kind === 'length' ? 10 : 0, marks: [] };
    setMeasures([...measures, m]); setActive(m.id); setTool('mark'); setDraft([]);
  };
  const findBox = find.pts.length === 2 ? [Math.min(find.pts[0][0], find.pts[1][0]), Math.min(find.pts[0][1], find.pts[1][1]), Math.max(find.pts[0][0], find.pts[1][0]), Math.max(find.pts[0][1], find.pts[1][1])] : null;
  const runFind = async () => {
    if (!findBox || !find.name.trim() || findBox[2] - findBox[0] < 3 || findBox[3] - findBox[1] < 3) return;
    if (await similar.run(id, page, findBox.map((v) => Math.round(v * 10) / 10), find.name.trim())) { setFind({ pts: [], name: '' }); setTool('pan'); }
  };
  const applyCalib = () => {
    const feet = parseFloat(calib.feet);
    if (calib.pts.length !== 2 || !(feet > 0)) return;
    setScales({ ...scales, [page]: dist(calib.pts[0], calib.pts[1]) / feet });
    setFromSheet((f) => { const n = { ...f }; delete n[page]; return n; });
    setCalib({ pts: [], feet: '' }); setTool('tape');
  };

  const totals = useMemo(() => new Map(measures.map((m) => [m.id, measureQty({ ...m, wastePct: 0 }, scales)])), [measures, scales]);
  const draftFt = ptsPerFt && draft.length ? polyLen(hover ? [...draft, hover] : draft) / ptsPerFt : 0;
  const tapePts = tape.done || !hover || tool !== 'tape' ? tape.pts : [...tape.pts, hover];
  const tapeFt = ptsPerFt && tapePts.length >= 2 ? polyLen(tapePts) / ptsPerFt : null;
  const scaleOptions = printed && !SCALES.some((s) => Math.abs(s.ptsPerFt - printed.ptsPerFt) < 0.01) ? [printed, ...SCALES] : SCALES;

  if (!t) return <div className="page"><Spinner small /></div>;
  const crumbs: [string, string?][] = [['AI Takeoff', '/takeoffs'], [t.fileName, `/takeoffs/${t.id}`], ['Measure']];

  if (fileState !== 'ready') return (
    <div className="page" style={{ maxWidth: 880 }}>
      <PageHeader crumbs={crumbs} title="Measure on the drawing" sub="Count symbols and measure conduit and wire runs on your own PDF, at the sheet's scale." />
      {fileState === 'loading' ? <Spinner small /> : (
        <div className="card card-pad stack" style={{ alignItems: 'center', textAlign: 'center' }}>
          <FileText size={36} color="var(--brand)" />
          <h2>{fileState === 'error' ? "That file couldn't be opened as a PDF" : 'The PDF for this takeoff isn\'t on this device'}</h2>
          <p className="muted" style={{ maxWidth: 520 }}>Drawings are kept in this browser until Breeze has cloud storage. Attach the PDF here, or try the tools on a two-sheet sample plan.</p>
          <div className="row wrap" style={{ justifyContent: 'center' }}>
            <label className="btn btn-primary"><FileUp size={15} />Attach PDF<input type="file" accept="application/pdf,.pdf" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) attach(f); }} /></label>
            <button className="btn btn-secondary" onClick={() => attach(samplePlanPdf())}><ScanLine size={15} />Use the sample plan</button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="page measure-page">
      <PageHeader crumbs={crumbs} title="Measure on the drawing"
        sub={locked ? 'This takeoff is signed off; measurements are read-only.' : 'Pick an item on the right, then click on the sheet. Lengths: click each corner, double-click or Enter to finish.'}
        actions={<>
          <Link className="btn btn-secondary" to={`/takeoffs/${t.id}`}>Back to review</Link>
          {!locked && <button className="btn btn-primary" disabled={push.pending || !measures.some((m) => m.marks.length)} onClick={async () => {
            if (measures.some((m) => m.kind === 'length' && m.marks.length && totals.get(m.id) === null)) {
              if (!(await confirm({ title: 'Some runs have no scale', body: 'Lengths on sheets without a scale are skipped. Set the scale on those sheets first, or send the rest now.', confirmLabel: 'Send the rest' }))) return;
            }
            await save.run(id, measures, scales).catch(() => undefined);
            if (await push.run(id)) nav(`/takeoffs/${t.id}`);
          }}><Send size={15} />Send to takeoff review</button>}
        </>} />
      <div className="measure">
        <div className="measure-main">
          <div className="measure-bar">
            <div className="seg">
              <button className={tool === 'pan' ? 'on' : ''} onClick={() => setTool('pan')} title="Pan (H)"><Hand size={15} /></button>
              <button className={tool === 'mark' ? 'on' : ''} onClick={() => setTool('mark')} disabled={locked} title="Mark with the selected item (C)"><Crosshair size={15} /></button>
              <button className={tool === 'erase' ? 'on' : ''} onClick={() => setTool('erase')} disabled={locked} title="Erase: click a mark to remove it"><Eraser size={15} /></button>
              <button className={tool === 'tape' ? 'on' : ''} onClick={() => { setTool('tape'); setTape({ pts: [], done: false }); }} title="Measure a distance: click two points (M)"><MoveHorizontal size={15} /></button>
              <button className={tool === 'redline' ? 'on' : ''} onClick={() => { setTool('redline'); setRlDraft([]); setShowRl(true); }} title="Redline: clouds, lines, arrows and text in red. Erase removes them."><PenLine size={15} color={RED} /></button>
            </div>
            <button className={`btn btn-sm ${tool === 'calibrate' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => { setTool('calibrate'); setCalib({ pts: [], feet: '' }); }} disabled={locked} title="Set the scale from a dimension you know"><Ruler size={14} />Set scale</button>
            {useServer && !locked && <button className={`btn btn-sm ${tool === 'find' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => { setTool('find'); setFind({ pts: [], name: '' }); }} title="Box one symbol and the AI counts every copy on the plans"><Sparkles size={14} />Find every copy</button>}
            <div className="row" style={{ gap: 4 }}>
              <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1} aria-label="Previous sheet"><ChevronLeft size={16} /></button>
              <span className="small mono" style={{ whiteSpace: 'nowrap' }}>{names.get(page) ? `${names.get(page)} · ` : ''}page {page} / {doc!.numPages}</span>
              <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setPage((p) => Math.min(doc!.numPages, p + 1))} disabled={page >= doc!.numPages} aria-label="Next sheet"><ChevronRight size={16} /></button>
              <SheetJump pages={doc!.numPages} page={page} names={names} onPage={setPage} />
            </div>
            <div className="row" style={{ gap: 4 }}>
              <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setZoom((z) => Math.max(0.5, z / 1.25))} aria-label="Zoom out"><Minus size={15} /></button>
              <button className="btn btn-ghost btn-sm mono" onClick={() => setZoom(1)} title="Fit width">{Math.round(zoom * 100)}%</button>
              <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setZoom((z) => Math.min(8, z * 1.25))} aria-label="Zoom in"><Plus size={15} /></button>
            </div>
            <div className="row ml-auto" style={{ gap: 6 }}>
              <span className="muted small">Scale</span>
              <select className="select input-sm" style={{ width: 150 }} value={scaleOptions.find((s) => Math.abs(s.ptsPerFt - (ptsPerFt ?? 0)) < 0.01)?.label ?? (ptsPerFt ? 'custom' : '')} disabled={locked}
                onChange={(e) => { const s = scaleOptions.find((x) => x.label === e.target.value); if (s) { setScales({ ...scales, [page]: s.ptsPerFt }); setFromSheet((f) => { const n = { ...f }; delete n[page]; return n; }); } }} aria-label="Sheet scale">
                <option value="" disabled>Not set</option>
                {ptsPerFt && !scaleOptions.some((s) => Math.abs(s.ptsPerFt - ptsPerFt) < 0.01) && <option value="custom">Set by hand</option>}
                {scaleOptions.map((s) => <option key={s.label} value={s.label}>{s.label}{printed && s.label === printed.label ? ' (on sheet)' : ''}</option>)}
              </select>
              {fromSheet[page] && <span className="muted small" title="Read from the scale printed on this sheet. Change it here or with Set scale.">read from sheet</span>}
            </div>
          </div>
          {tool === 'calibrate' && <div className="measure-hint">
            {calib.pts.length < 2 ? <>Set scale: click the two ends of a dimension you already know, like a dimension string or the scale bar. ({calib.pts.length}/2)</> : <>
              <span>Type that dimension's real length:</span>
              <input className="input input-sm mono" style={{ width: 80 }} autoFocus value={calib.feet} onChange={(e) => setCalib({ ...calib, feet: e.target.value.replace(/[^0-9.]/g, '') })} onKeyDown={(e) => e.key === 'Enter' && applyCalib()} aria-label="Distance in feet" />
              <span>feet</span><button className="btn btn-primary btn-sm" onClick={applyCalib} disabled={!(parseFloat(calib.feet) > 0)}>Set scale</button>
              <button className="btn btn-ghost btn-sm" onClick={() => setCalib({ pts: [], feet: '' })}>Start over</button>
            </>}
          </div>}
          {tool === 'redline' && <div className="measure-hint">
            <div className="seg">{(Object.keys(RL_LABEL) as RedlineKind[]).map((kd) => <button key={kd} className={rlKind === kd ? 'on' : ''} onClick={() => { setRlKind(kd); setRlDraft([]); }}>{RL_LABEL[kd]}</button>)}</div>
            {rlKind === 'text' && rlDraft.length === 1 ? <>
              <input className="input input-sm" style={{ width: 260 }} autoFocus placeholder="Type the note" value={rlText} onChange={(e) => setRlText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && rlText.trim()) addRedline('text', rlDraft, rlText.trim()); }} aria-label="Redline text" />
              <button className="btn btn-primary btn-sm" disabled={!rlText.trim()} onClick={() => addRedline('text', rlDraft, rlText.trim())}>Place</button>
            </> : <span>{rlKind === 'cloud' ? 'Click two corners to cloud an area.' : rlKind === 'arrow' ? 'Click where the arrow starts, then where it points.' : rlKind === 'line' ? 'Click to draw; double-click or Enter to finish.' : 'Click where the note goes.'}</span>}
            <span className="muted small">{redlines.filter((r) => r.page === page).length} on this sheet · Erase removes one</span>
            <label className="row small" style={{ gap: 4 }}><input type="checkbox" checked={showRl} onChange={(e) => setShowRl(e.target.checked)} />Show</label>
          </div>}
          {tool === 'tape' && <div className="measure-hint">
            {!ptsPerFt ? <>This sheet has no scale yet. Pick one at the top right, or use the Set scale button, then click two points to measure.</>
              : tapeFt === null ? <>Click two points to measure the distance between them. Keep clicking to add corners; press Enter to finish. Scroll to zoom.</>
              : <><span>Distance:</span><b className="mono" style={{ fontSize: 16 }}>{feetLabel(tapeFt)}</b><span className="muted small">({num(tapeFt, 2)} ft)</span>
                {tape.done && <button className="btn btn-ghost btn-sm" onClick={() => setTape({ pts: [], done: false })}>Clear</button>}</>}
          </div>}
          {tool === 'find' && <div className="measure-hint">
            {find.pts.length < 2 ? <>Zoom in, then click two opposite corners of a box around <b>one</b> symbol, like a single outlet. Keep the box tight. ({find.pts.length}/2)</> : <>
              <span>What is it?</span>
              <input className="input input-sm" style={{ width: 220 }} autoFocus placeholder="e.g. Duplex receptacle" value={find.name} onChange={(e) => setFind({ ...find, name: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && runFind()} aria-label="Symbol name" />
              <button className="btn btn-primary btn-sm" onClick={runFind} disabled={similar.pending || !find.name.trim()}><Sparkles size={14} />Find every copy</button>
              <button className="btn btn-ghost btn-sm" onClick={() => setFind({ pts: [], name: '' })}>Redo box</button>
            </>}
          </div>}
          {!ptsPerFt && tool !== 'calibrate' && am?.kind === 'length' && <div className="measure-hint warn">Set this sheet's scale (top right) before measuring lengths.</div>}
          <div className={`measure-canvas tool-${tool}`} ref={wrap}
            onPointerDown={(e) => { if (tool !== 'pan') return; drag.current = { x: e.clientX, y: e.clientY, sl: wrap.current!.scrollLeft, st: wrap.current!.scrollTop }; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }}
            onPointerMove={(e) => { const d = drag.current; if (!d) return; wrap.current!.scrollLeft = d.sl - (e.clientX - d.x); wrap.current!.scrollTop = d.st - (e.clientY - d.y); }}
            onPointerUp={() => { drag.current = null; }}
            onWheel={wheel}>
            <div className="measure-sheet" style={{ width: size.w * k, height: size.h * k }}>
              <canvas ref={canvas} />
              <svg viewBox={`0 0 ${size.w} ${size.h}`} width={size.w * k} height={size.h * k} onClick={click} onDoubleClick={() => { if (tool === 'tape') setTape((t) => ({ ...t, done: t.pts.length >= 2 })); else if (tool === 'redline') finishRl(); else finishLine(); }}
                onMouseMove={(e) => setHover(toPage(e))} onMouseLeave={() => setHover(null)}>
                {measures.map((m) => m.marks.filter((x) => x.page === page).map((x) => m.kind === 'count'
                  ? <g key={x.id} onClick={() => erase(m, x.id)} className="mk">
                      <circle cx={x.points[0][0]} cy={x.points[0][1]} r={9 / k} fill={m.color} fillOpacity={m.id === active ? 0.35 : 0.2} stroke={m.color} strokeWidth={2 / k} />
                      <circle cx={x.points[0][0]} cy={x.points[0][1]} r={2 / k} fill={m.color} />
                    </g>
                  : <g key={x.id} onClick={() => erase(m, x.id)} className="mk">
                      <polyline points={x.points.map((p) => p.join(',')).join(' ')} fill="none" stroke={m.color} strokeWidth={(m.id === active ? 4 : 3) / k} strokeOpacity={0.75} strokeLinejoin="round" />
                      {ptsPerFt && <text x={x.points[Math.floor(x.points.length / 2)][0]} y={x.points[Math.floor(x.points.length / 2)][1] - 6 / k} fontSize={11 / k} fill={m.color} fontWeight={600}>{feetLabel(polyLen(x.points) / ptsPerFt)}</text>}
                    </g>))}
                {showRl && <g>
                  <defs><marker id="rl-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill={RED} /></marker></defs>
                  {redlines.filter((r) => r.page === page).map((r) => (
                    <g key={r.id} className="mk" onClick={() => { if (tool === 'erase') setRedlines(redlines.filter((x) => x.id !== r.id)); }}>
                      {r.kind === 'cloud' && <path d={cloudPath(r.pts[0], r.pts[1], 8 / Math.max(k, 0.3))} fill="none" stroke={RED} strokeWidth={2 / k} />}
                      {r.kind === 'line' && <polyline points={r.pts.map((q) => q.join(',')).join(' ')} fill="none" stroke={RED} strokeWidth={2.5 / k} strokeLinejoin="round" />}
                      {r.kind === 'arrow' && <line x1={r.pts[0][0]} y1={r.pts[0][1]} x2={r.pts[1][0]} y2={r.pts[1][1]} stroke={RED} strokeWidth={2.5 / k} markerEnd="url(#rl-arrow)" />}
                      {r.kind === 'text' && <text x={r.pts[0][0]} y={r.pts[0][1]} fontSize={14 / k} fill={RED} fontWeight={700} stroke="#fff" strokeWidth={3 / k} paintOrder="stroke">{r.text}</text>}
                    </g>
                  ))}
                  {tool === 'redline' && rlDraft.length > 0 && hover && rlKind !== 'text' && (rlKind === 'cloud'
                    ? <path d={cloudPath(rlDraft[0], hover, 8 / Math.max(k, 0.3))} fill="none" stroke={RED} strokeWidth={1.5 / k} strokeDasharray={`${4 / k} ${3 / k}`} />
                    : <polyline points={[...rlDraft, hover].map((q) => q.join(',')).join(' ')} fill="none" stroke={RED} strokeWidth={2 / k} strokeDasharray={`${4 / k} ${3 / k}`} />)}
                  {tool === 'redline' && rlKind === 'text' && rlDraft.length === 1 && <circle cx={rlDraft[0][0]} cy={rlDraft[0][1]} r={3 / k} fill={RED} />}
                </g>}
                {draft.length > 0 && am && <>
                  <polyline points={[...draft, ...(hover ? [hover] : [])].map((p) => p.join(',')).join(' ')} fill="none" stroke={am.color} strokeWidth={3 / k} strokeDasharray={`${6 / k} ${4 / k}`} />
                  {draft.map((p, i) => <circle key={i} cx={p[0]} cy={p[1]} r={3 / k} fill={am.color} />)}
                  {ptsPerFt && hover && <text x={hover[0] + 10 / k} y={hover[1] - 10 / k} fontSize={12 / k} fill={am.color} fontWeight={700}>{feetLabel(draftFt)}</text>}
                </>}
                {tool === 'find' && find.pts.length === 1 && hover && <rect x={Math.min(find.pts[0][0], hover[0])} y={Math.min(find.pts[0][1], hover[1])} width={Math.abs(hover[0] - find.pts[0][0])} height={Math.abs(hover[1] - find.pts[0][1])} fill="#2563eb" fillOpacity={0.08} stroke="#2563eb" strokeWidth={1.5 / k} strokeDasharray={`${4 / k} ${3 / k}`} />}
                {tool === 'find' && findBox && <rect x={findBox[0]} y={findBox[1]} width={findBox[2] - findBox[0]} height={findBox[3] - findBox[1]} fill="#2563eb" fillOpacity={0.12} stroke="#2563eb" strokeWidth={2 / k} />}
                {tool === 'tape' && tapePts.length > 0 && <g pointerEvents="none">
                  <polyline points={tapePts.map((p) => p.join(',')).join(' ')} fill="none" stroke="#dc2626" strokeWidth={2 / k} strokeDasharray={tape.done ? undefined : `${6 / k} ${4 / k}`} />
                  {tape.pts.map((p, i) => <circle key={i} cx={p[0]} cy={p[1]} r={3.5 / k} fill="#dc2626" />)}
                  {tapeFt !== null && <text x={tapePts[tapePts.length - 1][0] + 10 / k} y={tapePts[tapePts.length - 1][1] - 10 / k} fontSize={13 / k} fill="#dc2626" fontWeight={700} stroke="var(--surface)" strokeWidth={3 / k} paintOrder="stroke">{feetLabel(tapeFt)}</text>}
                </g>}
                {tool === 'calibrate' && calib.pts.map((p, i) => <circle key={i} cx={p[0]} cy={p[1]} r={4 / k} fill="#dc2626" />)}
                {tool === 'calibrate' && calib.pts.length === 2 && <line x1={calib.pts[0][0]} y1={calib.pts[0][1]} x2={calib.pts[1][0]} y2={calib.pts[1][1]} stroke="#dc2626" strokeWidth={2 / k} />}
              </svg>
            </div>
          </div>
        </div>

        <aside className="measure-side">
          <div className="row between"><h3>Items</h3>{!locked && <div className="row" style={{ gap: 4 }}>
            <button className="btn btn-secondary btn-sm" onClick={() => addMeasure('count')}><Hash size={14} />Count</button>
            <button className="btn btn-secondary btn-sm" onClick={() => addMeasure('length')}><Ruler size={14} />Length</button>
          </div>}</div>
          {!measures.length && <Empty icon={<Crosshair />} title="Nothing measured yet">Add a count for symbols like receptacles or fixtures, or a length for conduit and wire runs.</Empty>}
          {measures.map((m) => {
            const q = totals.get(m.id);
            const onSheet = m.marks.filter((x) => x.page === page).length;
            return (
              <div key={m.id} className={`mitem ${m.id === active ? 'on' : ''}`} onClick={() => { setActive(m.id); if (!locked) setTool('mark'); setDraft([]); }}>
                <div className="row" style={{ gap: 8 }}>
                  <span className="swatch" style={{ background: m.color }} />
                  <input className="input input-sm" value={m.name} disabled={locked} onChange={(e) => setMeasure(m.id, { name: e.target.value })} aria-label="Item name" />
                  {!locked && <button className="btn btn-ghost btn-icon btn-sm" aria-label={`Delete ${m.name}`} onClick={(e) => { e.stopPropagation(); setMeasures(measures.filter((x) => x.id !== m.id)); if (active === m.id) setActive(null); }}><Trash2 size={14} /></button>}
                </div>
                <div className="row mt8" style={{ gap: 8 }}>
                  <b className="mono">{q === null ? '— ft' : m.kind === 'count' ? `${num(q ?? 0)} EA` : `${num(q ?? 0)} ft`}</b>
                  {m.kind === 'length' && q !== null && m.wastePct > 0 && <span className="muted small">+{m.wastePct}% = {num(Math.ceil((q ?? 0) * (1 + m.wastePct / 100)))} ft</span>}
                  <span className="muted small ml-auto">{onSheet} on this sheet</span>
                </div>
                {m.id === active && <div className="stack mt8" style={{ gap: 6 }} onClick={(e) => e.stopPropagation()}>
                  <ItemPicker className="input-sm" items={commodities.filter((c) => (m.kind === 'count' ? c.unit !== 'FT' : c.unit === 'FT'))} value={m.commodityId} disabled={locked} showPrice={false}
                    placeholder="Type to find a price list item…" ariaLabel="Price list item" onChange={(id) => {
                      const c = commodities.find((x) => x.id === id);
                      setMeasure(m.id, { commodityId: c?.id ?? null, name: c && /^New (count|run)$/.test(m.name) ? c.name : m.name });
                    }} />
                  {m.kind === 'length' && <div className="row" style={{ gap: 6 }}><span className="muted small">Waste and makeup</span><input className="input input-sm mono" style={{ width: 60 }} value={m.wastePct} disabled={locked} onChange={(e) => setMeasure(m.id, { wastePct: Number(e.target.value.replace(/\D/g, '')) || 0 })} aria-label="Waste percent" /><span className="muted small">%</span></div>}
                </div>}
              </div>
            );
          })}
          <div className="muted small mt16">Shortcuts: C mark, M measure, H pan, Enter finish a run, Backspace undo a point, Esc cancel. Scroll to zoom (Shift + scroll moves the sheet).</div>
        </aside>
      </div>
    </div>
  );
}
