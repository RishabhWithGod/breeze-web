import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, Plus, UploadCloud } from 'lucide-react';
import { useList } from '@/api/hooks';
import type { Takeoff } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { isDemoTakeoff } from '@/api/demoTakeoff';
import { Badge, Progress } from '@/components/ui';
import { timeAgo } from '@/lib/format';
import UploadDrawing from './UploadDrawing';
import { DrawingThumb } from './visuals';
import { aiRecord } from '@/api/learning';
import { kindLabel } from './building/scene';

const reviewed = (t: Takeoff) => t.detections.filter((d) => d.status !== 'pending').length;
const running = (t: Takeoff) => t.status === 'Analyzing';
/** The AI was stopped, or couldn't finish, before it found anything: it waits for a restart. */
const stopped = (t: Takeoff) => t.status === 'Uploaded';

/** The one thing to do next with a takeoff. */
function NextStep({ t }: { t: Takeoff }) {
  if (running(t)) return <span className="small" style={{ color: 'var(--violet-text)', fontWeight: 550 }}>AI is reading it…</span>;
  if (stopped(t)) return <span className="btn btn-sm btn-secondary">Restart or measure<ArrowRight size={14} /></span>;
  if (t.status === 'Approved') return <span className="btn btn-sm btn-secondary">View takeoff<ArrowRight size={14} /></span>;
  const left = t.detections.length - reviewed(t);
  return <span className="btn btn-sm btn-primary">{left ? `Review ${left} item${left === 1 ? '' : 's'}` : 'Sign off'}<ArrowRight size={14} /></span>;
}

function DrawingCard({ t }: { t: Takeoff }) {
  const L = useLookup();
  const n = t.detections.length, r = reviewed(t);
  // signed-off takeoffs open their review too (read only); the estimate is one click on from there
  const demo = isDemoTakeoff(t.id);
  // The demo opens straight into the Building view, ready to show.
  const to = demo ? `/takeoffs/${t.id}/review?mode=building` : `/takeoffs/${t.id}`;
  return (
    <Link to={to} className="card to-card">
      <div className={`to-thumb ${running(t) ? 'scan' : ''}`}>
        <DrawingThumb seed={t.id} marks={running(t) ? 0 : n * 2} />
        <span className="chip-s">{demo ? <Badge tone="violet">Demo · Building view</Badge> : running(t) ? <Badge tone="violet">Analyzing {t.progress}%</Badge> : stopped(t) ? <Badge tone="warn">AI stopped</Badge> : <Badge>{t.status}</Badge>}</span>
        <span className="pages">{t.pages} sheets{n ? ` · ${n} items` : ''}</span>
      </div>
      <div className="to-body">
        <div style={{ minWidth: 0 }}>
          <div className="name" title={t.fileName}>{t.fileName}</div>
          <div className="proj">{L.project(t.projectId)?.name ?? 'No project'}</div>
        </div>
        <div className="to-meter">
          {running(t)
            ? <><div className="row"><span>Reading sheets</span><b>{t.progress}%</b></div><Progress value={t.progress} /></>
            : stopped(t) ? <><div className="row"><span>AI stopped before it finished</span><b>0%</b></div><Progress value={0} /></>
            : <><div className="row"><span>Reviewed</span><b>{r} / {n}</b></div><Progress value={n ? (r / n) * 100 : 0} tone={n && r === n ? 'ok' : undefined} /></>}
        </div>
        <div className="to-foot"><span className="when">Uploaded {timeAgo(t.uploadedAt)}</span><NextStep t={t} /></div>
      </div>
    </Link>
  );
}

export default function Takeoffs() {
  const [params, setParams] = useSearchParams();
  const takeoffs = useList('takeoffs', { refetchInterval: 1500 }).data;
  const [dropped, setDropped] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const open = (f?: File | null) => { setDropped(f ?? null); setParams({ new: '1' }); };
  const real = takeoffs.filter((t) => !isDemoTakeoff(t.id));
  const toReview = real.filter((t) => t.status === 'Ready for review');
  const items = toReview.reduce((a, t) => a + t.detections.length - reviewed(t), 0);
  const counted = real.reduce((a, t) => a + t.detections.reduce((b, d) => b + d.aiQty, 0), 0);
  // Work first: waiting for review, then running, then signed off; newest first within each.
  // The demo comes last, after the real work.
  const rank = (t: Takeoff) => (isDemoTakeoff(t.id) ? 3 : t.status === 'Ready for review' || stopped(t) ? 0 : running(t) ? 1 : 2);
  const record = aiRecord(real);
  const sorted = [...takeoffs].sort((a, b) => rank(a) - rank(b) || b.uploadedAt.localeCompare(a.uploadedAt));

  return (
    <div className="page">
      <section className="blueprint to-hero">
        <span className="bp-corner tl" /><span className="bp-corner br" />
        <div>
          <span className="eyebrow">AI Takeoff</span>
          <h1>Count a whole drawing set <em>in minutes.</em></h1>
          <p>Drop in the PDF. The AI counts the symbols and devices on every sheet, then you approve each line before anything is priced.</p>
          <div className="facts">
            <div><b>{toReview.length}</b>waiting for review</div>
            <div><b>{items}</b>items to check</div>
            <div><b>{counted.toLocaleString()}</b>units counted so far</div>
          </div>
        </div>
        <div className={`hero-drop ${over ? 'over' : ''}`} role="button" tabIndex={0} aria-label="Upload a PDF drawing set"
          onClick={() => input.current?.click()}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.current?.click(); } }}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); open(e.dataTransfer.files[0]); }}>
          <span className="scanline" />
          <span className="ic"><UploadCloud size={28} /></span>
          <span className="t">Drop a drawing set here</span>
          <span className="s">or click to choose a PDF · up to 200 MB</span>
          <span className="kbd">E-sheets, power plans, RCPs, panel schedules</span>
          <input ref={input} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => { open(e.target.files?.[0]); e.target.value = ''; }} />
        </div>
      </section>

      <div className="section-title">
        <h2>Your drawing sets</h2>
        <span className="muted">{real.length ? `${real.length} takeoff${real.length === 1 ? '' : 's'}` : 'Nothing uploaded yet'}</span>
      </div>
      <div className="to-grid">
        {sorted.map((t) => <DrawingCard key={t.id} t={t} />)}
        <button type="button" className="card to-card to-new" onClick={() => open()}>
          <span className="ic"><Plus size={24} /></span>
          <b>Start a new takeoff</b>
          <span className="small muted">Or try it with the sample drawing set</span>
        </button>
      </div>
      {record.length > 0 && <>
        <div className="section-title">
          <h2>How the AI did on your signed-off takeoffs</h2>
          <span className="muted">From your checked counts. Kinds it missed before are marked for a second look on new takeoffs.</span>
        </div>
        <div className="card"><div className="table-wrap"><table className="table">
          <thead><tr><th>Item</th><th className="num">Takeoffs</th><th className="num">AI counted</th><th className="num">Checked count</th><th className="num">Average miss</th></tr></thead>
          <tbody>{record.map((r) => <tr key={r.kind}>
            <td>{r.kind === 'other' ? 'Other items' : kindLabel(r.kind as never) ?? r.kind}</td><td className="num">{r.takeoffs}</td><td className="num">{r.ai}</td><td className="num">{r.final}</td>
            <td className="num" style={{ color: r.meanError > 0.1 ? 'var(--warn)' : undefined }}>{Math.round(r.meanError * 100)}%</td>
          </tr>)}</tbody>
        </table></div></div>
      </>}
      <UploadDrawing open={params.get('new') === '1'} initialFile={dropped} onClose={() => { setDropped(null); setParams({}); }} />
    </div>
  );
}
