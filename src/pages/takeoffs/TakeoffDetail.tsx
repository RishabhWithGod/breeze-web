import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Check, X, ScanLine, Plus, FileSignature, Sparkles, RotateCcw, Box, Map as MapIcon, Crosshair, Ruler, ChevronLeft, ChevronRight, PlayCircle, CheckCircle2, Square, AlertTriangle, UploadCloud, Zap, GitCompare } from 'lucide-react';
import TakeoffFlow from './TakeoffFlow';
import UploadDrawing from './UploadDrawing';
import { Ring } from './visuals';
import api from '@/api';
import { useServer } from '@/api/http';
import { isDemoTakeoff, resetDemoTakeoff } from '@/api/demoTakeoff';
import { useAction, useList } from '@/api/hooks';
import type { AiJobInfo, DetectionCategory, Takeoff } from '@/api/types';
import type { TakeoffException } from '@/api/electrical';
import { buildModel } from './plan/model';
import Plan2D from './plan/Plan2D';
import PdfSheet from './pdf/PdfSheet';
import { sheetLabel, useDrawing, type Drawing } from './pdf/drawing';
import { useLookup } from '@/lib/useLookup';
import { aiRecord, answerKey, checkKinds } from '@/api/learning';
import { downloadText } from '@/lib/quickbooks';
import { Badge, Card, Empty, Field, ItemPicker, Modal, PageHeader, Tabs, useConfirm } from '@/components/ui';
import { fmtDateTime, money, num } from '@/lib/format';
import { retryUpload, useUpload } from '@/lib/files';

const CATS: DetectionCategory[] = ['Conduit & Fittings', 'Wire', 'Devices', 'Equipment', 'Grounding', 'Other'];
type Filter = 'all' | 'pending' | 'low' | 'rejected';

const always = () => true;
/** "Approve sure items" takes only lines at or above this. The engine gives 85% to lines it wants a person to check, so the bar sits above that. */
const SURE = 0.9;

const STAGES = ['Reading title blocks and sheet index', 'Detecting symbols and devices', 'Double-checking every count', 'Reading panel schedules', 'Matching items to your price list'];
/** Where each stage starts in the AI's progress: sheets are read up to 30%, counting runs to 85%, then the checks. */
const STAGE_AT = [0, 30, 82, 90, 97];
/** The stage the AI is in at this progress. */
const stageAt = (p: number) => STAGE_AT.reduce((at, start, i) => (p >= start ? i : at), 0);

export default function TakeoffDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const confirm = useConfirm();
  const L = useLookup();
  const commodities = useList('commodities').data;
  const all = useList('takeoffs', { refetchInterval: 700 }).data;
  const t = all.find((x) => x.id === id);
  // Kinds the AI has miscounted on earlier signed-off takeoffs: their lines get a "check this" note.
  const pastMisses = useMemo(() => checkKinds(aiRecord(all.filter((x) => x.id !== id))), [all, id]);
  const [filterPick, setFilter] = useState<Filter | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [signing, setSigning] = useState<TakeoffException[] | null>(null);
  const [revising, setRevising] = useState(false);
  const drawing = useDrawing(t);
  const up = useUpload(id);

  const upd = useAction(api.takeoffs.updateDetection);
  const bulk = useAction(api.takeoffs.bulkStatus, { success: 'Updated' });
  const approve = useAction(api.takeoffs.approve, { success: (e) => `Review signed off. ${e.number} created.` });
  const remove = useAction(api.takeoffs.remove, { success: 'Takeoff cancelled' });
  const resetDemo = useAction(resetDemoTakeoff, { success: 'The demo is back to the start' });
  const rerun = useAction(api.takeoffs.reanalyze, { success: 'The AI is reading the drawing again' });
  const stop = useAction(api.takeoffs.stopAi, { success: 'The AI has stopped' });

  // When the AI isn't running, say whether it was stopped or couldn't finish (never the technical reason).
  const [lastRun, setLastRun] = useState<AiJobInfo | null>(null);
  const status = t?.status;
  useEffect(() => {
    setLastRun(null);
    // Uploaded: the run stopped or failed. Ready for review: a re-run may have failed and put the earlier items back.
    if (status !== 'Uploaded' && status !== 'Ready for review') return;
    let off = false;
    api.takeoffs.aiJobs(id).then((jobs) => { if (!off) setLastRun(jobs.find((j) => j.kind === 'analyze') ?? null); }).catch(() => {});
    return () => { off = true; };
  }, [id, status]);

  // Open on the items still to review; once everything is reviewed, show them all.
  const filter: Filter = filterPick ?? (t?.detections.some((x) => x.status === 'pending') ? 'pending' : 'all');
  const shape = t?.detections.map((x) => `${x.id}:${x.qty}:${x.status === 'rejected'}`).join('|');
  const model = useMemo(() => (t ? buildModel(t) : null), [t?.id, shape]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = useMemo(() => (t?.detections ?? []).filter((d) =>
    filter === 'all' ? true : filter === 'pending' ? d.status === 'pending' : filter === 'low' ? d.confidence < 0.8 : d.status === 'rejected'), [t, filter]);

  if (!t) return <div className="page"><Empty icon={<ScanLine />} title="Takeoff not found" action={<Link className="btn btn-secondary" to="/takeoffs">Back</Link>} /></div>;
  const project = L.project(t.projectId);
  const locked = t.status === 'Approved';
  const crumbs: [string, string?][] = [['AI Takeoff', '/takeoffs'], [project?.name ?? '', project ? `/projects/${project.id}` : undefined], [t.fileName]];
  const back = { label: 'My takeoffs', to: '/takeoffs' };
  const cancel = isDemoTakeoff(t.id) ? {
    label: 'Reset demo', disabled: resetDemo.pending,
    onClick: async () => {
      if (!(await confirm({ title: 'Reset the demo?', body: 'Every line goes back to how the AI found it, and the measurements, counts and marks added to the demo are cleared.', confirmLabel: 'Reset demo', cancelLabel: 'Keep it' }))) return;
      await resetDemo.run();
    },
  } : {
    label: 'Cancel takeoff', disabled: remove.pending,
    onClick: async () => {
      if (!(await confirm({ title: 'Cancel this takeoff?', body: 'The drawing and everything the AI found will be deleted. This can\'t be undone.', confirmLabel: 'Yes, delete it', cancelLabel: 'No, keep it', danger: true }))) return;
      if (await remove.run(t.id)) nav('/takeoffs');
    },
  };

  const stopAi = async () => {
    if (!(await confirm({
      title: 'Stop the AI?',
      body: t.detections.length
        ? 'The AI stops reading this drawing, and the review goes back to the items it found last time. You can run it again any time.'
        : 'The AI stops reading this drawing. You can restart it any time, or measure the drawing on the PDF yourself.',
      confirmLabel: 'Stop AI', cancelLabel: 'Keep it running',
    }))) return;
    await stop.run(t.id);
  };

  if (t.status === 'Uploaded') {
    const failed = lastRun?.status === 'failed', canceled = lastRun?.status === 'canceled';
    const title = failed ? 'The AI couldn\'t finish this drawing' : canceled ? 'The AI was stopped' : 'The AI isn\'t reading this drawing';
    const body = failed ? 'Something got in the way while it read the set. Restarting usually sorts it out, or you can measure the drawing on the PDF yourself.'
      : 'It stopped before it found anything. Start it again whenever you\'re ready, or measure the drawing on the PDF yourself.';
    return (
      <div className="page">
        <PageHeader crumbs={crumbs} title={title} badge={<Badge tone="warn">AI stopped</Badge>}
          sub={`${t.pages} pages · uploaded ${fmtDateTime(t.uploadedAt)}`} />
        <TakeoffFlow current={1} back={back} cancel={cancel}
          hint="Restart the AI, or measure the drawing on the PDF yourself."
          next={{ label: 'Restart AI', icon: <RotateCcw size={15} />, onClick: () => { void rerun.run(t.id); }, disabled: rerun.pending }} />
        <Card>
          <Empty icon={<RotateCcw />} title="Pick up where you left off"
            action={<div className="row" style={{ gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
              <button className="btn btn-primary" onClick={() => { void rerun.run(t.id); }} disabled={rerun.pending}><RotateCcw size={15} />Restart AI</button>
              <Link className="btn btn-secondary" to={`/takeoffs/${t.id}/measure`}><Ruler size={15} />Measure on PDF instead</Link>
            </div>}>{body}</Empty>
        </Card>
      </div>
    );
  }

  if (t.status === 'Analyzing') {
    // the PDF's real page count once it has loaded (the upload's own count is only an estimate)
    const pages = drawing.state === 'ready' && drawing.pages ? drawing.pages : t.pages;
    const current = stageAt(t.progress);
    const reading = current === 0;
    // sheets are read between 2% and 30%
    const page = Math.min(pages, Math.max(1, Math.round(((t.progress - 2) / 28) * pages)));
    return (
      <div className="page">
        <PageHeader crumbs={crumbs} title="AI analysis in progress" sub="You can leave this page. We'll flag it on your dashboard when it's ready to review."
          actions={<>
            <button className="btn btn-secondary" onClick={stopAi} disabled={stop.pending || isDemoTakeoff(t.id)}><Square size={14} />Stop AI</button>
            <Link className="btn btn-secondary" to={`/takeoffs/${t.id}/measure`}><Ruler size={15} />Measure on PDF while you wait</Link>
          </>} />
        <TakeoffFlow current={1} back={back} cancel={cancel}
          hint={up ? `Uploading the drawing (${up.pct}%). The AI starts as soon as it's in.` : `Nothing to do yet. You can check items as soon as the AI finishes (${t.progress}% done).`}
          next={{ label: 'Check items', disabled: true }} />
        <section className="blueprint scan-stage">
          <span className="bp-corner tl" /><span className="bp-corner bl" />
          <div className="scan-view">
            <div className="sheet"><span className="beam" />{drawing.state === 'ready' && drawing.doc
              ? <PdfSheet mini scanning doc={drawing.doc} page={Math.min(drawing.pages, Math.max(1, page))} marks={[]} runs={[]} dets={{}} show={always} selected={null} />
              : <Plan2D mini scanning model={buildModel({ ...t, detections: [] })} sheet="all" projectName={project?.name ?? ''} fileName={t.fileName} visible={always} selected={null} />}</div>
          </div>
          <div className="scan-side">
            <span className="eyebrow">{up ? 'Uploading the drawing' : 'Live analysis'}</span>
            {up ? <div className="row" style={{ gap: 22 }}>
              <Ring value={up.pct}><b>{up.pct}%</b><span>uploaded</span></Ring>
              <div><div className="muted small">{up.error ? 'Upload stopped' : 'Sending to Breeze'}</div><b style={{ fontSize: 22, fontFamily: 'var(--font-display)' }}>{t.fileName}</b>
                <div className="muted small mt8">{up.error ?? 'Please keep this tab open until the upload finishes. The AI starts right after.'}</div>
                {up.error && <button className="btn btn-primary btn-sm mt8" onClick={() => retryUpload(t.id)}><RotateCcw size={14} />Try again</button>}</div>
            </div> : <div className="row" style={{ gap: 22 }}>
              <Ring value={t.progress}><b>{t.progress}%</b><span>complete</span></Ring>
              <div><div className="muted small">{reading ? 'Now reading' : 'Read'}</div><b style={{ fontSize: 22, fontFamily: 'var(--font-display)' }}>{reading ? `Sheet ${page} of ${pages}` : `All ${pages} sheets`}</b>
                <div className="muted small mt8">{t.fileName}</div></div>
            </div>}
            <div className="stages">
              <div className={`st ${up ? 'on' : 'done'}`}><i>{up ? <UploadCloud size={12} /> : <Check size={13} strokeWidth={3} />}</i>Upload the drawing</div>
              {STAGES.map((s, i) => {
                const done = !up && i < current;
                const on = !up && i === current;
                return <div key={s} className={`st ${done ? 'done' : on ? 'on' : ''}`}><i>{done ? <Check size={13} strokeWidth={3} /> : on ? <Sparkles size={12} /> : <span style={{ fontSize: 10, fontFamily: 'var(--font-mono)', opacity: .7 }}>{i + 2}</span>}</i>{s}</div>;
              })}
            </div>
          </div>
        </section>
      </div>
    );
  }

  const d = t.detections;
  const pending = d.filter((x) => x.status === 'pending').length;
  const approved = d.filter((x) => x.status === 'approved');
  const low = d.filter((x) => x.confidence < 0.8).length;
  const value = approved.reduce((a, x) => { const c = commodities.find((y) => y.id === x.commodityId); return a + (c ? x.qty * c.unitCost : 0); }, 0);
  const toggleSel = (did: string) => setSelected((s) => (s.includes(did) ? s.filter((x) => x !== did) : [...s, did]));
  const pendingIds = rows.filter((x) => x.status === 'pending').map((x) => x.id);

  const signOff = async () => {
    if (pending) return;
    const ex = await api.takeoffs.exceptions(t.id).catch(() => []);
    if (ex.length) { setSigning(ex); return; }
    if (!(await confirm({ title: 'Sign off this review?', body: `${approved.length} approved items will be priced into a new estimate. The takeoff will be locked.`, confirmLabel: 'Sign off & create estimate' }))) return;
    const e = await approve.run(t.id);
    if (e) nav(`/estimates/${e.id}`);
  };
  const signWith = async (reason: string) => {
    const e = await approve.run(t.id, reason ? { reason } : undefined);
    if (e) { setSigning(null); nav(`/estimates/${e.id}`); }
  };

  const runAgain = async () => {
    if (!(await confirm({ title: 'Run the AI again on this drawing?', body: 'The AI reads the whole set again. Items you added by hand are kept, and the AI\'s own items are replaced. It takes about a minute per page.', confirmLabel: 'Run AI again', cancelLabel: 'Not now' }))) return;
    await rerun.run(t.id);
  };
  const none = !locked && d.length === 0;
  const runAgainBtn = <button className="btn btn-sm btn-secondary" style={{ flex: 'none' }} onClick={runAgain} disabled={rerun.pending}><RotateCcw size={14} />Run AI again</button>;

  const rejected = d.filter((x) => x.status === 'rejected').length;
  const reviewedN = d.length - pending;
  const easy = d.filter((x) => x.status === 'pending' && x.confidence >= SURE).map((x) => x.id);
  const firstUp = [...d].filter((x) => x.status === 'pending').sort((a, b) => a.confidence - b.confidence)[0];
  
  return (
    <div className="page">
      <PageHeader crumbs={crumbs} title={locked ? 'Takeoff signed off' : 'Review AI takeoff'} badge={<>{t.revision && <Badge tone="info">{t.revision}</Badge>} <Badge>{t.status}</Badge></>}
        sub={`${t.pages} pages · uploaded ${fmtDateTime(t.uploadedAt)}${t.approvedAt ? ` · signed off ${fmtDateTime(t.approvedAt)}` : ''}`}
        actions={<>
          {t.revisionOf && <Link className="btn btn-secondary" to={`/takeoffs/${t.id}/compare`}><GitCompare size={15} />Compare with earlier drawing</Link>}
          {!isDemoTakeoff(t.id) && <button className="btn btn-secondary" onClick={() => setRevising(true)}><UploadCloud size={15} />Upload a revised drawing</button>}
          {!locked && <button className="btn btn-secondary" onClick={() => setAdding(true)}><Plus size={15} />Add missed item</button>}
          {locked && !isDemoTakeoff(t.id) && <button className="btn btn-secondary" title="The signed-off counts, for checking the AI against this drawing set" onClick={() => downloadText(`${t.fileName.replace(/\.pdf$/i, '')}-answer-key.json`, JSON.stringify(answerKey(t), null, 2), 'application/json')}><Check size={15} />Download checked counts</button>}
        </>} />
      <TakeoffFlow current={locked ? 4 : 2} back={back} cancel={locked ? undefined : cancel}
        hint={locked ? 'Done. Your estimate is ready to open.'
          : none ? 'The AI found no items on this drawing. Run it again, or add items by hand.'
          : pending ? `Check each item the AI found: ${pending} of ${d.length} left. Your work saves as you go.`
          : 'Every item is checked. Next, create the estimate.'}
        next={locked ? (t.estimateId ? { label: 'Open the estimate', to: `/estimates/${t.estimateId}` } : undefined)
          : none ? { label: 'Run AI again', icon: <RotateCcw size={18} />, onClick: runAgain, disabled: rerun.pending }
          : pending ? { label: reviewedN ? 'Keep checking' : 'Start checking', icon: <PlayCircle size={18} />, to: `/takeoffs/${t.id}/review${firstUp ? `?item=${firstUp.id}` : ''}` }
          : { label: 'Create estimate', icon: <FileSignature size={18} />, onClick: signOff, disabled: approve.pending }} />

      <section className="blueprint review-band">
        <span className="bp-corner tr" />
        <Ring total={d.length} approved={approved.length} rejected={rejected} size={124}><b>{d.length ? Math.round((reviewedN / d.length) * 100) : 0}%</b><span>reviewed</span></Ring>
        <div style={{ minWidth: 0 }}>
          <span className="eyebrow">{locked ? 'Signed off' : none ? 'No items found' : pending ? 'Review in progress' : 'Ready to sign off'}</span>
          <h2 className="mt8">{reviewedN} of {d.length} items reviewed</h2>
          <div className="legend-row">
            <span><span className="legend-dot" style={{ background: '#22c55e' }} />{approved.length} approved</span>
            <span><span className="legend-dot" style={{ background: '#f87171' }} />{rejected} rejected</span>
            <span><span className="legend-dot" style={{ background: 'rgba(126,170,255,.35)' }} />{pending} to review</span>
          </div>
          <div className="figs">
            <div><b>{money(value, 0)}</b>Material value (approved)</div>
            <div><b>{num(d.reduce((a, x) => a + x.aiQty, 0))}</b>Units counted by the AI</div>
            <div><b className={low ? 'warn' : ''}>{low}</b>Low-confidence items</div>
          </div>
        </div>
        <div className="cta">
          {locked ? <span className="done"><CheckCircle2 size={13} style={{ verticalAlign: -2 }} /> Signed off</span>
            : pending ? <>
              {easy.length > 0 && <button className="btn btn-secondary btn-lg" disabled={bulk.pending} onClick={() => bulk.run(t.id, easy, 'approved')}><Check size={16} />Approve {easy.length} sure items (≥ {Math.round(SURE * 100)}%)</button>}
              <span className="hint">The estimate unlocks when all {d.length} are checked</span>
            </> : none ? null : <span className="done"><CheckCircle2 size={13} style={{ verticalAlign: -2 }} /> Every item checked</span>}
        </div>
      </section>

      {!locked && !none && lastRun?.status === 'failed' && <div className="alert warn mt16"><AlertTriangle size={18} /><div style={{ flex: 1 }}>The last AI run couldn't finish, so the items from before are kept. You can run it again, or carry on with these.</div>{runAgainBtn}</div>}
      {!locked && !!t.aiNotices?.length && <div className="alert warn mt16"><AlertTriangle size={18} /><div style={{ flex: 1 }}><b>This drawing was hard to read, so the list may be incomplete.</b>{t.aiNotices.map((n, i) => <div key={i} className="mt8">{n}</div>)}</div></div>}
      {none && <div className="alert info mt16"><ScanLine size={18} /><div style={{ flex: 1 }}>The AI didn't find any countable items on this drawing. That usually means it couldn't read the symbol legend. Run it again, or open <Link to={`/takeoffs/${t.id}/measure`}>Measure on PDF</Link> and use <b>Find every copy</b>: box one symbol and the AI counts the rest.</div>{runAgainBtn}</div>}

      <div className="review-split mt16">
        <Card title="Drawing" sub="Hover a row to find it" className="hide-sm sticky"
          actions={<div className="drawing-actions">
            <Link className="btn btn-sm btn-secondary" to={`/takeoffs/${t.id}/measure`}><Ruler size={14} />Measure on PDF</Link>
            {useServer && !locked && <Link className="btn btn-sm btn-secondary" to={`/takeoffs/${t.id}/measure?tool=find`} title="Box one symbol the AI missed and it counts every copy"><Sparkles size={14} />Find every copy</Link>}
            {useServer && !locked && !none && runAgainBtn}
            <Link className="btn btn-sm btn-secondary" to={`/takeoffs/${t.id}/review`}><MapIcon size={14} />2D review</Link>
            <Link className="btn btn-sm btn-secondary" to={`/takeoffs/${t.id}/review?mode=3d`}><Box size={14} />{drawing.state === 'ready' ? '3D sheet' : '3D model'}</Link>
            <Link className="btn btn-sm btn-secondary" to={`/takeoffs/${t.id}/circuits`}><Zap size={14} />Circuits & wiring</Link>
          </div>}>
          {drawing.state === 'ready' && drawing.doc
            ? <DrawingPreview t={t} drawing={drawing} focus={focus} onOpen={(item) => nav(`/takeoffs/${t.id}/review${item ? `?item=${item}` : ''}`)} />
            : <>{model && <Plan2D mini model={model} sheet="all" projectName={project?.name ?? ''} fileName={t.fileName} visible={always} selected={focus} />}
              {drawing.state !== 'loading' && !isDemoTakeoff(t.id) && <div className="muted small mt8">Sample illustration. <Link to={`/takeoffs/${t.id}/measure`}>Attach the PDF</Link> to see the AI's marks on the real sheets.</div>}</>}
          <div className="row wrap mt16" style={{ gap: 8 }}>
            {CATS.map((c) => <span key={c} className="badge b-gray plain small">{c}: {d.filter((x) => x.category === c).length}</span>)}
          </div>
        </Card>
        <Card pad={false}>
          <div style={{ padding: '4px 16px 0' }}>
            <Tabs value={filter} onChange={(f) => { setFilter(f); setSelected([]); }} tabs={[
              { key: 'pending', label: 'To review', count: pending }, { key: 'all', label: 'All', count: d.length },
              { key: 'low', label: 'Low confidence', count: low }, { key: 'rejected', label: 'Rejected', count: d.filter((x) => x.status === 'rejected').length },
            ]} />
          </div>
          {!locked && selected.length > 0 && (
            <div className="toolbar" style={{ background: 'var(--brand-50)' }}>
              <b>{selected.length} selected</b>
              <button className="btn btn-sm btn-success" onClick={() => bulk.run(t.id, selected, 'approved').then(() => setSelected([]))}><Check size={14} />Approve</button>
              <button className="btn btn-sm btn-secondary" onClick={() => bulk.run(t.id, selected, 'rejected').then(() => setSelected([]))}><X size={14} />Reject</button>
              <button className="btn btn-sm btn-ghost" onClick={() => setSelected([])}>Clear</button>
            </div>
          )}
          <div className="table-wrap" style={{ maxHeight: 640, overflowY: 'auto' }}>
            <table className="table">
              <thead style={{ position: 'sticky', top: 0, zIndex: 1 }}><tr>
                {!locked && <th className="sel"><input type="checkbox" aria-label="Select all to review" checked={!!pendingIds.length && pendingIds.every((x) => selected.includes(x))} onChange={(e) => setSelected(e.target.checked ? pendingIds : [])} /></th>}
                <th>Item</th><th className="num">Qty</th><th className="num hide-sm">AI</th><th className="num">Conf.</th><th className="right">Status</th>
              </tr></thead>
              <tbody>
                {CATS.map((cat) => {
                  const list = rows.filter((x) => x.category === cat);
                  if (!list.length) return null;
                  return [
                    <tr key={cat}><td colSpan={6} className="small strong" style={{ background: 'var(--surface-2)', color: 'var(--text-2)' }}>{cat} · {list.length}</td></tr>,
                    ...list.map((x) => (
                      <tr key={x.id} className={`det-row ${x.confidence < 0.8 && x.status === 'pending' ? 'low' : ''} ${x.status === 'rejected' ? 'rej' : ''}`} onMouseEnter={() => setFocus(x.id)} onMouseLeave={() => setFocus(null)}>
                        {!locked && <td className="sel">{x.status === 'pending' && <input type="checkbox" checked={selected.includes(x.id)} onChange={() => toggleSel(x.id)} aria-label={`Select ${x.name}`} />}</td>}
                        <td>
                          <div className="row" style={{ gap: 8 }}><span className="swatch" style={{ background: x.color }} /><b className="small">{x.name}</b>
                            <Link to={`/takeoffs/${t.id}/review?item=${x.id}`} className="btn btn-ghost btn-icon btn-sm row-locate" title="Show on the drawing" aria-label={`Show ${x.name} on the drawing`}><Crosshair size={13} /></Link></div>
                          {x.status === 'pending' && x.kind && pastMisses.has(x.kind) && <div className="small" style={{ color: 'var(--warn)' }} title="From earlier signed-off takeoffs">The AI was off by about {Math.round(pastMisses.get(x.kind)!.meanError * 100)}% on this kind before. Worth a count.</div>}
                          {x.fixture && <div className="muted small" title="From the fixture schedule on the drawings">Type {x.fixture.tag}{x.fixture.manufacturer || x.fixture.model ? ` · ${[x.fixture.manufacturer, x.fixture.model].filter(Boolean).join(' ')}` : ' · model not on the drawings'}</div>}
                          {locked ? <div className="muted small">{commodities.find((c) => c.id === x.commodityId)?.name ?? 'Not matched'}</div> : (
                            <ItemPicker className="input-sm match" items={commodities} value={x.commodityId} onChange={(id) => upd.run(t.id, x.id, { commodityId: id })} noneLabel="Not matched to price list" ariaLabel="Price list match" />
                          )}
                        </td>
                        <td className="num">
                          {locked ? `${num(x.qty)} ${x.unit}` : (
                            <div className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>
                              <input className="input input-sm mono" style={{ width: 84, textAlign: 'right' }} defaultValue={x.qty} key={x.qty} inputMode="numeric"
                                onBlur={(e) => { const v = Math.max(0, Math.round(+e.target.value || 0)); if (v !== x.qty) upd.run(t.id, x.id, { qty: v }); }} aria-label="Quantity" />
                              <span className="muted small" style={{ width: 22 }}>{x.unit}</span>
                            </div>
                          )}
                          {x.qty !== x.aiQty && x.aiQty > 0 && <div className="small" style={{ color: 'var(--warn)' }}>adjusted</div>}
                        </td>
                        <td className="num muted hide-sm">{x.aiQty ? num(x.aiQty) : 'manual'}</td>
                        <td className="num"><span className="conf" style={{ color: x.confidence < 0.8 ? 'var(--warn)' : undefined }}><i style={{ ['--w' as string]: `${Math.round(x.confidence * 100)}%`, ['--c' as string]: x.confidence < 0.8 ? 'var(--warn)' : x.confidence < 0.9 ? 'var(--brand)' : 'var(--ok)' }} />{Math.round(x.confidence * 100)}%</span></td>
                        <td className="right nowrap">
                          {locked ? <Badge>{x.status}</Badge> : x.status === 'pending' ? (
                            <>
                              <button className="btn btn-sm btn-icon btn-secondary" title="Approve" onClick={() => upd.run(t.id, x.id, { status: 'approved' })} aria-label="Approve"><Check size={15} color="var(--ok)" /></button>{' '}
                              <button className="btn btn-sm btn-icon btn-secondary" title="Reject" onClick={() => upd.run(t.id, x.id, { status: 'rejected' })} aria-label="Reject"><X size={15} color="var(--danger)" /></button>
                            </>
                          ) : (
                            <span className="row" style={{ justifyContent: 'flex-end', gap: 4 }}><Badge>{x.status}</Badge>
                              <button className="btn btn-sm btn-icon btn-ghost" title="Undo" onClick={() => upd.run(t.id, x.id, { status: 'pending' })} aria-label="Undo"><RotateCcw size={13} /></button></span>
                          )}
                        </td>
                      </tr>
                    )),
                  ];
                })}
                {!rows.length && <tr><td colSpan={6} className="muted" style={{ textAlign: 'center', padding: 30 }}>{filter === 'pending' ? <><CheckCircle2 size={22} color="var(--ok)" style={{ display: 'block', margin: '0 auto 8px' }} />Everything is reviewed. Sign off above to create the estimate.</> : 'Nothing in this view.'}</td></tr>}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
      <AddItem open={adding} onClose={() => setAdding(false)} takeoffId={t.id} />
      <UploadDrawing open={revising} onClose={() => setRevising(false)} projectId={t.projectId} revisionOf={{ id: t.id, fileName: t.fileName }} />
      <SignOffChecks list={signing} count={approved.length} busy={approve.pending} onClose={() => setSigning(null)} onSign={signWith} />
    </div>
  );
}

/** The sheet with the most marks (or the hovered row's sheet) with its marks drawn, as a preview of the full review. */
function DrawingPreview({ t, drawing, focus, onOpen }: { t: Takeoff; drawing: Drawing; focus: string | null; onOpen: (item: string | null) => void }) {
  const counts = useMemo(() => {
    const c = new Map<number, number>();
    for (const m of drawing.marks) if (!m.excluded) c.set(m.page, (c.get(m.page) ?? 0) + 1);
    for (const r of drawing.runs) c.set(r.page, (c.get(r.page) ?? 0) + 1);
    return [...c.entries()].sort((a, b) => a[0] - b[0]);
  }, [drawing.marks, drawing.runs]);
  const busiest = counts.length ? [...counts].sort((a, b) => b[1] - a[1])[0][0] : 1;
  const [picked, setPicked] = useState<number | null>(null);
  const focusPage = focus ? drawing.marks.find((m) => m.detId === focus && !m.excluded)?.page ?? drawing.runs.find((r) => r.detId === focus)?.page : undefined;
  const page = focusPage ?? picked ?? busiest;
  const marked = counts.map(([p]) => p);
  const at = marked.indexOf(page);
  const dets = useMemo(() => Object.fromEntries(t.detections.map((d) => [d.id, d])), [t.detections]);
  const show = useCallback((detId: string | null, excluded?: string | null) => !excluded && (!detId || dets[detId]?.status !== 'rejected'), [dets]);
  return <>
    <PdfSheet mini doc={drawing.doc!} page={page} sheet={drawing.sheets.get(page)} marks={drawing.marks.filter((m) => m.page === page)} runs={drawing.runs.filter((r) => r.page === page)}
      dets={dets} show={show} selected={focus} onSelect={(d) => onOpen(d)} />
    <div className="row between mt8 small" style={{ gap: 8 }}>
      <button className="btn btn-ghost btn-icon btn-sm" disabled={at <= 0} onClick={() => setPicked(marked[at - 1])} aria-label="Previous marked sheet"><ChevronLeft size={15} /></button>
      <span className="truncate grow" style={{ textAlign: 'center' }}><b>{sheetLabel(page, drawing.sheets.get(page))}</b><span className="muted"> · {counts.find(([p]) => p === page)?.[1] ?? 0} marks · {marked.length} of {drawing.pages} sheets marked</span></span>
      <button className="btn btn-ghost btn-icon btn-sm" disabled={at < 0 || at >= marked.length - 1} onClick={() => setPicked(marked[at + 1])} aria-label="Next marked sheet"><ChevronRight size={15} /></button>
    </div>
  </>;
}

function AddItem({ open, onClose, takeoffId }: { open: boolean; onClose: () => void; takeoffId: string }) {
  const commodities = useList('commodities').data;
  const [cid, setCid] = useState('');
  const [qty, setQty] = useState('');
  const [cat, setCat] = useState<DetectionCategory>('Other');
  const [err, setErr] = useState('');
  const add = useAction(api.takeoffs.addDetection, { success: 'Item added' });
  const c = commodities.find((x) => x.id === cid);
  const save = async () => {
    if (!c) return setErr('Choose an item from your price list');
    if (!(+qty > 0)) return setErr('Enter a quantity above 0');
    if (await add.run(takeoffId, { name: c.name, category: cat, qty: Math.round(+qty), unit: c.unit, status: 'approved', commodityId: c.id })) { setCid(''); setQty(''); setErr(''); onClose(); }
  };
  return (
    <Modal open={open} onClose={onClose} title="Add an item the AI missed" footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Add item</button></>}>
      <div className="stack">
        <Field label="Price list item"><select className="select" value={cid} onChange={(e) => setCid(e.target.value)}><option value="">Choose…</option>{commodities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
        <div className="grid g2">
          <Field label={`Quantity${c ? ` (${c.unit})` : ''}`}><input className="input" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
          <Field label="Category"><select className="select" value={cat} onChange={(e) => setCat(e.target.value as DetectionCategory)}>{CATS.map((x) => <option key={x}>{x}</option>)}</select></Field>
        </div>
        {err && <div className="alert danger">{err}</div>}
      </div>
    </Modal>
  );
}

/** What to look at before sign-off. Blocking items need a reason to go ahead; the reason is kept in the takeoff's history. */
function SignOffChecks({ list, count, busy, onClose, onSign }: { list: TakeoffException[] | null; count: number; busy: boolean; onClose: () => void; onSign: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  if (!list) return null;
  const block = list.filter((x) => x.level === 'blocking'), warn = list.filter((x) => x.level === 'warning');
  return (
    <Modal open onClose={onClose} title="Before you sign off" sub={`${count} approved items will be priced into a new estimate, and the takeoff will be locked.`}
      footer={<><button className="btn btn-ghost" onClick={onClose}>Go back and fix</button>
        <button className="btn btn-primary" disabled={busy || (block.length > 0 && reason.trim().length < 3)} onClick={() => onSign(reason.trim())}>{block.length ? 'Sign off anyway' : 'Sign off & create estimate'}</button></>}>
      {block.map((x) => <div key={x.key} className="alert danger mt8"><AlertTriangle size={18} /><div>{x.text}</div></div>)}
      {warn.map((x) => <div key={x.key} className="alert warn mt8"><AlertTriangle size={18} /><div>{x.text}</div></div>)}
      <Field label={block.length ? 'Reason to go ahead (required, kept with the takeoff)' : 'Note (optional)'} className="mt16">
        <textarea className="input" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
    </Modal>
  );
}
