import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, X, RotateCcw, ChevronRight, AlertTriangle, ScanLine, SlidersHorizontal, Crosshair, FileText, Info } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import type { DetectionCategory } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { Badge, Empty, ItemPicker, Seg, Spinner } from '@/components/ui';
import { ReviewMeter } from './visuals';
import { money, num } from '@/lib/format';
import { buildModel, boundsOf, fmtFtIn, KIND_LABEL, mountNote, SHEETS, type DetPlan, type Inst, type SheetKey } from './plan/model';
import Plan2D, { type Focus, type Hover } from './plan/Plan2D';
import PanelSchedule from './plan/PanelSchedule';
import PdfReview from './PdfReview';
import { useDrawing } from './pdf/drawing';
import { isDemoTakeoff } from '@/api/demoTakeoff';
import './flow.css';

const Plan3D = lazy(() => import('./plan/Plan3D'));
const BuildingView = lazy(() => import('./building/BuildingView'));

const CATS: DetectionCategory[] = ['Conduit & Fittings', 'Wire', 'Devices', 'Equipment', 'Grounding', 'Other'];
type Mode = '2d' | '3d' | 'split' | 'building' | 'bsplit';

/** The drawing review: the uploaded PDF with the AI's marks when the file is here, else the sample illustration. */
export default function TakeoffViewer() {
  const { id = '' } = useParams();
  const t = useList('takeoffs').data.find((x) => x.id === id);
  const drawing = useDrawing(t);
  if (t && drawing.state === 'ready' && t.status !== 'Analyzing' && t.status !== 'Uploaded') return <PdfReview t={t} drawing={drawing} />;
  if (t && drawing.state === 'loading') return <div className="page"><Spinner small /></div>;
  return <ModelReview />;
}

function ModelReview() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const L = useLookup();
  const t = useList('takeoffs').data.find((x) => x.id === id);
  const commodities = useList('commodities').data;
  const upd = useAction(api.takeoffs.updateDetection);

  const mode = (params.get('mode') as Mode) || '2d';
  const sheet = (params.get('sheet') as SheetKey) || 'all';
  const selected = params.get('item');
  const setParam = useCallback((k: string, v: string | null) => setParams((p) => { const n = new URLSearchParams(p); if (v == null) n.delete(k); else n.set(k, v); return n; }, { replace: true }), [setParams]);

  const [hidden, setHidden] = useState<DetectionCategory[]>([]);
  const [show, setShow] = useState({ approved: true, pending: true, rejected: false });
  const [flagLow, setFlagLow] = useState(true);
  const [hover, setHover] = useState<Hover | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const [layersOpen, setLayersOpen] = useState(false);
  const focusKey = useRef(0);

  // Rebuild positions only when what's detected changes, not on every status edit.
  const shape = t?.detections.map((d) => `${d.id}:${d.qty}:${d.status === 'rejected'}`).join('|');
  const model = useMemo(() => (t ? buildModel(t) : null), [t?.id, shape]); // eslint-disable-line react-hooks/exhaustive-deps
  const live = useMemo(() => {
    if (!t || !model) return null;
    const items = model.items.map((i) => ({ ...i, det: t.detections.find((d) => d.id === i.det.id) ?? i.det }));
    return { ...model, items, byId: Object.fromEntries(items.map((i) => [i.det.id, i])) };
  }, [t, model]);

  const visible = useCallback((p: DetPlan) => !hidden.includes(p.det.category) && show[p.det.status], [hidden, show]);
  const zoomTo = useCallback((b: [number, number, number, number] | null) => { if (b) setFocus({ key: ++focusKey.current, bounds: b }); }, []);
  const select = useCallback((detId: string | null, inst?: Inst, zoom = false) => {
    setParam('item', detId);
    if (detId && inst && zoom) zoomTo([inst.x - 6, inst.y - 6, inst.x + 6, inst.y + 6]);
    else if (detId && zoom && live) zoomTo(boundsOf(live.byId[detId]));
  }, [setParam, zoomTo, live]);

  // Arriving from the table with ?item= zooms straight to it.
  const arrived = useRef(false);
  useEffect(() => {
    if (arrived.current || !live || !selected || !live.byId[selected]) return;
    arrived.current = true;
    const item = live.byId[selected];
    if (sheet !== 'all' && item.sheet !== sheet) setParam('sheet', item.sheet === 'all' ? null : item.sheet);
    zoomTo(boundsOf(item));
  }, [live, selected]); // eslint-disable-line react-hooks/exhaustive-deps

  const sheetItems = useMemo(() => live?.items.filter((i) => sheet === 'all' || i.sheet === sheet) ?? [], [live, sheet]);
  const queue = useMemo(() => sheetItems.filter((i) => i.det.status === 'pending').sort((a, b) => a.det.confidence - b.det.confidence), [sheetItems]);
  const locked = t?.status === 'Approved';

  const next = useCallback(() => {
    if (!live) return;
    const pool = queue.length ? queue : live.items.filter((i) => i.det.status === 'pending');
    const cur = pool.findIndex((i) => i.det.id === selected);
    const n = pool[(cur + 1) % Math.max(1, pool.length)];
    if (!n) return;
    if (sheet !== 'all' && n.sheet !== sheet) setParam('sheet', n.sheet === 'all' ? null : n.sheet);
    select(n.det.id, undefined, true);
  }, [live, queue, selected, sheet, setParam, select]);

  const setStatus = useCallback(async (status: 'approved' | 'rejected' | 'pending', advance = true) => {
    if (!t || !selected || locked) return;
    await upd.run(t.id, selected, { status });
    if (advance && status !== 'pending') next();
  }, [t, selected, locked, upd, next]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, select, textarea') || e.metaKey || e.ctrlKey) return;
      if (e.key === 'n' || e.key === 'N') next();
      else if ((e.key === 'a' || e.key === 'A') && selected) setStatus('approved');
      else if ((e.key === 'r' || e.key === 'R') && selected) setStatus('rejected');
      else if (e.key === 'Escape') setParam('item', null);
      else if (e.key === '1') setParam('mode', '2d');
      else if (e.key === '2') setParam('mode', '3d');
      else if (e.key === '3') setParam('mode', 'split');
      else if (e.key === '4') setParam('mode', 'building');
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [next, selected, setStatus, setParam]);

  if (!t) return <div className="page"><Empty icon={<ScanLine />} title="Takeoff not found" action={<Link className="btn btn-secondary" to="/takeoffs">Back</Link>} /></div>;
  if (!live) return <div className="page"><Spinner small /></div>;
  if (t.status === 'Uploaded') return <div className="page"><Empty icon={<ScanLine />} title="The AI stopped before it finished" action={<Link className="btn btn-secondary" to={`/takeoffs/${t.id}`}>Back to the takeoff</Link>}>Restart the AI from the takeoff page, or measure the drawing on the PDF yourself.</Empty></div>;
  if (t.status === 'Analyzing') return <div className="page"><Empty icon={<ScanLine />} title="Still analyzing" action={<Link className="btn btn-secondary" to={`/takeoffs/${t.id}`}>Back to progress</Link>}>The drawing review opens once the AI has finished reading the set.</Empty></div>;

  const project = L.project(t.projectId);
  const sel = selected ? live.byId[selected] : null;
  const hov = hover ? live.byId[hover.detId] : null;
  const showSchedule = sheet === 'E-501' && mode !== '3d';
  const view2d = showSchedule
    ? <PanelSchedule model={live} selected={selected} onSelect={(d) => select(d)} visible={(d) => !!live.byId[d] && visible(live.byId[d])} />
    : <Plan2D model={live} sheet={sheet} projectName={project?.name ?? 'Project'} fileName={t.fileName} visible={visible} selected={selected} focus={focus} flagLow={flagLow} onHover={setHover} onSelect={(d, i) => select(d, i)} />;
  const view3d = <Suspense fallback={<div className="plan3d center"><Spinner small /></div>}><Plan3D model={live} sheet={sheet === 'E-501' ? 'all' : sheet} visible={visible} selected={selected} focus={focus} flagLow={flagLow} onHover={setHover} onSelect={(d, i) => select(d, i)} /></Suspense>;
  const pending = live.items.filter((i) => i.det.status === 'pending').length;
  const bmode = mode === 'building' || mode === 'bsplit';
  const viewB = (
    <Suspense fallback={<div className="plan3d center"><Spinner small /></div>}>
      <BuildingView t={t} source={{ kind: 'sample', model: model! }} selected={selected} onSelect={(d) => select(d)} onStatus={(s) => setStatus(s)} onNext={next} onDetails={() => setParam('mode', null)} locked={!!locked}
        split={mode === 'bsplit'} onSplit={(on) => setParam('mode', on ? 'bsplit' : 'building')} />
    </Suspense>
  );

  return (
    <div className="viewer">
      <div className="viewer-bar">
        <Link to={`/takeoffs/${t.id}`} className="btn btn-secondary flow-btn"><ArrowLeft size={18} /><span>Back to list</span></Link>
        <div className="viewer-title">
          <b className="truncate">{t.fileName}</b>
          <span className="muted small truncate">{project?.name} · {t.pages} pages · {pending ? `${pending} to review` : locked ? 'Signed off' : 'All reviewed'}</span>
        </div>
        <ReviewMeter t={t} />
        <div className="viewer-sheets">
          <select className="select input-sm" value={sheet} onChange={(e) => setParam('sheet', e.target.value === 'all' ? null : e.target.value)} aria-label="Sheet">
            {SHEETS.map((s) => <option key={s.key} value={s.key}>{s.key === 'all' ? 'All sheets' : `${s.key} · ${s.title}`}</option>)}
          </select>
        </div>
        <Seg value={mode === 'bsplit' ? 'building' : mode} onChange={(m) => setParam('mode', m === '2d' ? null : m)} options={[{ key: '2d', label: '2D' }, { key: '3d', label: '3D' }, { key: 'split', label: 'Split' }, { key: 'building', label: 'Building' }]} />
        <button className={`btn btn-sm btn-secondary viewer-layers-btn ${layersOpen ? 'on' : ''} ${bmode ? 'bv-hide' : ''}`} onClick={() => setLayersOpen((o) => !o)}><SlidersHorizontal size={15} />Layers</button>
        {!locked && (pending
          ? <button className="btn btn-primary flow-btn viewer-next" onClick={next}><span>Next item to check</span><ChevronRight size={18} /></button>
          : <Link className="btn btn-primary flow-btn viewer-next" to={`/takeoffs/${t.id}`}><Check size={18} /><span>All checked: finish</span><ChevronRight size={18} /></Link>)}
      </div>

      {isDemoTakeoff(t.id)
        ? <div className="measure-hint"><Info size={15} />Demo takeoff: Sunbury Elementary, a two-story school, ready to show in the Building view. Anything you check, measure or mark here stays on this device, and Reset demo puts it back to the start.</div>
        : <div className="measure-hint"><Info size={15} />Sample illustration: no drawing file is attached to this takeoff, so the AI's marks can't be shown on the real sheets.<Link className="btn btn-sm btn-secondary" to={`/takeoffs/${t.id}/measure`}>Attach the PDF</Link></div>}
      <div className={`viewer-body ${bmode ? 'bv-mode' : ''}`}>
        <aside className={`viewer-layers ${layersOpen ? 'open' : ''}`}>
          <div className="vl-sec">
            <div className="vl-h">Sheets</div>
            {SHEETS.map((s) => {
              const n = live.items.filter((i) => s.key === 'all' || i.sheet === s.key).length;
              return (
                <button key={s.key} className={`vl-sheet ${sheet === s.key ? 'on' : ''}`} onClick={() => setParam('sheet', s.key === 'all' ? null : s.key)}>
                  <FileText size={14} /><span className="mono small">{s.key === 'all' ? 'ALL' : s.key}</span><span className="truncate">{s.title}</span><span className="muted small">{n}</span>
                </button>
              );
            })}
          </div>
          <div className="vl-sec">
            <div className="vl-h">Layers</div>
            {CATS.map((c) => {
              const n = sheetItems.filter((i) => i.det.category === c).length;
              if (!n) return null;
              return (
                <label key={c} className="vl-row">
                  <input type="checkbox" checked={!hidden.includes(c)} onChange={(e) => setHidden((h) => (e.target.checked ? h.filter((x) => x !== c) : [...h, c]))} />
                  <span className="grow">{c}</span><span className="muted small">{n}</span>
                </label>
              );
            })}
          </div>
          <div className="vl-sec">
            <div className="vl-h">Show</div>
            {(['approved', 'pending', 'rejected'] as const).map((s) => (
              <label key={s} className="vl-row"><input type="checkbox" checked={show[s]} onChange={(e) => setShow((x) => ({ ...x, [s]: e.target.checked }))} /><span className="grow">{s === 'pending' ? 'To review' : s[0].toUpperCase() + s.slice(1)}</span><span className="muted small">{live.items.filter((i) => i.det.status === s).length}</span></label>
            ))}
            <label className="vl-row"><input type="checkbox" checked={flagLow} onChange={(e) => setFlagLow(e.target.checked)} /><span className="grow">Cloud low-confidence items</span><AlertTriangle size={13} color="var(--warn)" /></label>
          </div>
          <div className="vl-sec vl-items">
            <div className="vl-h">Items on this sheet</div>
            {CATS.filter((c) => !hidden.includes(c)).map((c) => sheetItems.filter((i) => i.det.category === c && show[i.det.status]).map((i) => (
              <button key={i.det.id} className={`vl-item ${selected === i.det.id ? 'on' : ''}`} onClick={() => { select(i.det.id, undefined, true); setLayersOpen(false); }}>
                <span className="swatch" style={{ background: i.det.color }} />
                <span className="truncate grow">{i.det.name}</span>
                {i.det.status === 'pending' ? <span className="dot warn" title="To review" /> : i.det.status === 'approved' ? <Check size={13} color="var(--ok)" /> : <X size={13} color="var(--danger)" />}
              </button>
            )))}
          </div>
        </aside>

        <div className={`viewer-canvas ${mode === 'bsplit' ? 'split' : mode}`}>
          {(mode === '2d' || mode === 'split' || mode === 'bsplit') && <div className="vc-pane">{view2d}</div>}
          {(mode === '3d' || mode === 'split') && <div className="vc-pane">{view3d}</div>}
          {bmode && <div className="vc-pane">{viewB}</div>}
          {hover && hov && (
            <div className="plan-tip" style={{ left: hover.cx + 14, top: hover.cy + 14 }}>
              <div className="row" style={{ gap: 6 }}><span className="swatch" style={{ background: hov.det.color }} /><b>{hov.det.name}</b></div>
              <div className="muted small">{KIND_LABEL[hov.kind]}{hover.inst ? ` · ${hover.inst.room} · grid ${hover.inst.grid}` : ''}</div>
              {hover.inst && <div className="small">{hover.inst.n > 1 ? `${hover.inst.n} in panel · ` : ''}{mountNote(hover.inst)}</div>}
              {hover.run && <div className="small">Run length {fmtFtIn(hover.run.length)}</div>}
              <div className="small">{num(hov.det.qty)} {hov.det.unit} · {Math.round(hov.det.confidence * 100)}% confidence · {hov.det.status === 'pending' ? 'to review' : hov.det.status}</div>
            </div>
          )}
        </div>

        <aside className="viewer-detail">
          {sel ? <Detail item={sel} locked={locked} commodities={commodities} queueLeft={pending}
            onStatus={setStatus} onNext={next}
            onQty={(q) => upd.run(t.id, sel.det.id, { qty: q })} onMatch={(c) => upd.run(t.id, sel.det.id, { commodityId: c })}
            onZoom={(b) => zoomTo(b)} onClose={() => setParam('item', null)} />
            : <Summary items={sheetItems} sheet={sheet} pending={pending} locked={locked} onStart={next} onPick={(d) => select(d, undefined, true)} />}
        </aside>
      </div>
    </div>
  );
}

function Summary({ items, sheet, pending, locked, onStart, onPick }: { items: DetPlan[]; sheet: SheetKey; pending: number; locked: boolean; onStart: () => void; onPick: (id: string) => void }) {
  const s = SHEETS.find((x) => x.key === sheet)!;
  const low = items.filter((i) => i.det.confidence < 0.8);
  return (
    <div className="vd">
      <div className="vd-k">{sheet === 'all' ? 'All sheets' : sheet}</div>
      <h3 className="vd-h">{s.title}</h3>
      <div className="vd-stats">
        <div><span>Items</span><b>{items.length}</b></div>
        <div><span>To review</span><b style={{ color: items.some((i) => i.det.status === 'pending') ? 'var(--warn)' : undefined }}>{items.filter((i) => i.det.status === 'pending').length}</b></div>
        <div><span>Low confidence</span><b>{low.length}</b></div>
      </div>
      {!locked && pending > 0 && <button className="btn btn-primary btn-block mt16" onClick={onStart}>Start reviewing <ChevronRight size={15} /></button>}
      {low.length > 0 && (
        <div className="mt24">
          <div className="vl-h">Check these first</div>
          {low.sort((a, b) => a.det.confidence - b.det.confidence).map((i) => (
            <button key={i.det.id} className="vl-item" onClick={() => onPick(i.det.id)}>
              <span className="swatch" style={{ background: i.det.color }} /><span className="truncate grow">{i.det.name}</span>
              <span className="small" style={{ color: 'var(--warn)' }}>{Math.round(i.det.confidence * 100)}%</span>
            </button>
          ))}
        </div>
      )}
      <div className="vd-keys mt24">
        <div className="vl-h">Shortcuts</div>
        <div><kbd>N</kbd> next item to review</div><div><kbd>A</kbd> approve · <kbd>R</kbd> reject</div><div><kbd>1</kbd> 2D · <kbd>2</kbd> 3D · <kbd>3</kbd> split · <kbd>4</kbd> building</div><div><kbd>Esc</kbd> clear selection</div>
      </div>
    </div>
  );
}

function Detail({ item, locked, commodities, queueLeft, onStatus, onNext, onQty, onMatch, onZoom, onClose }: {
  item: DetPlan; locked: boolean; commodities: { id: string; name: string; unit: string; unitCost: number }[]; queueLeft: number;
  onStatus: (s: 'approved' | 'rejected' | 'pending', advance?: boolean) => void; onNext: () => void; onQty: (q: number) => void; onMatch: (c: string | null) => void;
  onZoom: (b: [number, number, number, number]) => void; onClose: () => void;
}) {
  const d = item.det;
  const c = commodities.find((x) => x.id === d.commodityId);
  const sheet = SHEETS.find((s) => s.key === item.sheet)!;
  const rooms = useMemo(() => {
    const m = new Map<string, Inst[]>();
    item.insts.forEach((i) => m.set(i.room, [...(m.get(i.room) ?? []), i]));
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [item]);
  const conf = Math.round(d.confidence * 100);
  return (
    <div className="vd">
      <div className="row between">
        <div className="vd-k">{d.category}</div>
        <button className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="Close details"><X size={15} /></button>
      </div>
      <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}><span className="swatch" style={{ background: d.color, marginTop: 6 }} /><h3 className="vd-h">{d.name}</h3></div>
      <div className="row wrap" style={{ gap: 6 }}><Badge>{d.status === 'pending' ? 'To review' : d.status}</Badge><span className="badge b-gray plain">{KIND_LABEL[item.kind]}</span></div>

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

      <div className="vd-sec">
        <div className="vl-h">Where it was found</div>
        <div className="vd-kv"><span>Sheet</span><b>{item.sheet === 'all' ? 'General notes' : `${sheet.key} · ${sheet.title}`}</b></div>
        <div className="vd-kv"><span>PDF pages</span><b>{d.pages.length ? d.pages.map((p) => `p. ${p}`).join(', ') : 'Added by reviewer'}</b></div>
        <div className="vd-kv"><span>On the plan</span><b>{item.kind === 'breaker' ? `${num(d.qty)} in Panel L1BA3` : item.runs.length ? `${item.runs.length} run${item.runs.length === 1 ? '' : 's'}, ${fmtFtIn(item.runs.reduce((a, r) => a + r.length, 0))} drawn` : item.insts.length ? `${item.insts.length} of ${num(d.qty)} placed` : 'Not on plan'}</b></div>
        {item.note && <div className="muted small mt8">{item.note}</div>}
        {boundsOf(item) && <button className="btn btn-sm btn-secondary mt8" onClick={() => onZoom(boundsOf(item)!)}><Crosshair size={14} />Zoom to all</button>}
      </div>

      {rooms.length > 0 && item.kind !== 'breaker' && (
        <div className="vd-sec">
          <div className="vl-h">By room</div>
          {rooms.map(([room, list]) => (
            <button key={room} className="vl-item" onClick={() => { const xs = list.map((i) => i.x), ys = list.map((i) => i.y); onZoom([Math.min(...xs) - 3, Math.min(...ys) - 3, Math.max(...xs) + 3, Math.max(...ys) + 3]); }}>
              <span className="grow truncate">{room}</span><span className="muted small">grid {[...new Set(list.map((i) => i.grid))].slice(0, 3).join(', ')}</span><b className="small">{list.length}</b>
            </button>
          ))}
          <div className="muted small mt8">{mountNote(item.insts[0])}</div>
        </div>
      )}
      {item.runs.length > 0 && (
        <div className="vd-sec">
          <div className="vl-h">Runs</div>
          {item.runs.slice(0, 12).map((r, i) => {
            const a = r.pts[0], b = r.pts[r.pts.length - 1];
            return (
              <button key={r.id} className="vl-item" onClick={() => { const xs = r.pts.map((p) => p[0]), ys = r.pts.map((p) => p[1]); onZoom([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]); }}>
                <span className="grow truncate">Run {i + 1}</span><span className="muted small">{fmtFtIn(r.length)}</span>
                <span className="muted small truncate" style={{ maxWidth: 120 }}>{a[2] < 0 || b[2] < 0 ? 'Below grade' : `${Math.round(a[2] * 10) / 10}′ AFF`}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
