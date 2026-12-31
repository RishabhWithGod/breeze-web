// Settings → Failures: every change that didn't go through in the last 90 days, grouped by cause, with the records each
// group touched so someone can check them by hand, and a way to mark them dealt with.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Download } from 'lucide-react';
import api from '@/api';
import { RECORD_LABEL, SOURCE_LABEL, recordPath, type Failure, type FailureGroup, type FailureRecord } from '@/api/failures';
import { useAction } from '@/api/hooks';
import { Badge, Card, Seg, Spinner } from '@/components/ui';
import { downloadText } from '@/lib/quickbooks';
import { fmtDateTime } from '@/lib/format';

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export default function FailuresTab() {
  const q = useQuery({ queryKey: ['failures'], queryFn: () => api.failures.list() });
  const qc = useQueryClient();
  const resolve = useAction((ids: string[], done: boolean) => api.failures.resolve(ids, done));
  const [show, setShow] = useState<'open' | 'done'>('open');
  const mark = async (ids: string[], done: boolean) => { if (await resolve.run(ids, done)) await qc.invalidateQueries({ queryKey: ['failures'] }); };

  if (q.isLoading) return <div className="row mt16" style={{ gap: 8 }}><Spinner small />Loading…</div>;
  if (q.error) return <div className="alert warn mt16">{(q.error as Error).message}</div>;
  const { failures = [], groups = [] } = q.data ?? {};
  const done = failures.filter((f) => f.resolvedAt);
  const exportCsv = () => {
    const rows = [['When', 'What failed', 'Change', 'Why', 'By', 'Record type', 'Record', 'Record id', 'Dealt with']];
    for (const f of failures) for (const r of f.records.length ? f.records : [null]) {
      rows.push([f.at, SOURCE_LABEL[f.source], f.title, f.error, f.by, r ? RECORD_LABEL[r.type] : '', r?.label ?? '', r?.id ?? '', f.resolvedAt ? `${f.resolvedBy} ${f.resolvedAt}` : '']);
    }
    downloadText('failures.csv', rows.map((r) => r.map(csvCell).join(',')).join('\n'));
  };

  return (
    <div className="stack mt16">
      <Card title="Failures and the records they touched" sub="Changes from phones the server refused, drawings that couldn't be read, and records the accounting sync couldn't send, from the last 90 days. Check the records listed, then mark the failure dealt with."
        actions={<button className="btn btn-secondary btn-sm" disabled={!failures.length} onClick={exportCsv}><Download size={14} />Export CSV</button>}>
        <Seg value={show} onChange={setShow} options={[{ key: 'open', label: `Open (${failures.length - done.length})` }, { key: 'done', label: `Dealt with (${done.length})` }]} />
        {show === 'open' && !groups.length && <div className="muted mt16">Nothing has failed in the last 90 days.</div>}
        {show === 'open' && groups.map((g) => <Group key={g.key} g={g} busy={resolve.pending} onDone={(ids) => mark(ids, true)} />)}
        {show === 'done' && !done.length && <div className="muted mt16">None yet.</div>}
        {show === 'done' && done.map((f) => <div key={f.id} className="row mt8" style={{ gap: 8, alignItems: 'center' }}>
          <Badge tone="gray">{SOURCE_LABEL[f.source]}</Badge>
          <span style={{ flex: 1 }}>{f.title}: <span className="muted">{f.error}</span> <span className="muted small">· dealt with by {f.resolvedBy} {fmtDateTime(f.resolvedAt!)}</span></span>
          <button className="btn btn-ghost btn-sm" disabled={resolve.pending} onClick={() => mark([f.id], false)}>Reopen</button>
        </div>)}
      </Card>
    </div>
  );
}

function Group({ g, busy, onDone }: { g: FailureGroup; busy: boolean; onDone: (ids: string[]) => void }) {
  const [open, setOpen] = useState(false);
  return <div className="mt16" style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 12 }}>
    <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
      <Badge tone={g.source === 'phone' ? 'warn' : 'gray'}>{SOURCE_LABEL[g.source]}</Badge>
      <b style={{ flex: 1 }}>{g.error}</b>
      <span className="muted small">{g.count} time{g.count === 1 ? '' : 's'} · last {fmtDateTime(g.last)}</span>
      <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onDone(g.failures.map((f) => f.id))}><CheckCircle2 size={14} />Mark dealt with</button>
    </div>
    <div className="small mt8"><b>Records touched ({g.records.length}):</b> {g.records.length ? g.records.map((r, i) => <span key={`${r.type}:${r.id}`}>{i ? ', ' : ''}<RecordLink r={r} /></span>) : <span className="muted">none named (the change wasn't about a saved record)</span>}</div>
    <button className="btn btn-ghost btn-sm mt8" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'} each failure</button>
    {open && <div className="mt8">{g.failures.map((f) => <FailureRow key={f.id} f={f} />)}</div>}
  </div>;
}

function FailureRow({ f }: { f: Failure }) {
  return <div className="small mt8" style={{ paddingLeft: 10, borderLeft: '2px solid var(--border)' }}>
    {fmtDateTime(f.at)} · {f.by} · {f.title}{f.records.length ? ' · ' : ''}{f.records.map((r, i) => <span key={`${r.type}:${r.id}`}>{i ? ', ' : ''}<RecordLink r={r} /></span>)}
  </div>;
}

function RecordLink({ r }: { r: FailureRecord }) {
  const to = recordPath(r);
  const text = `${RECORD_LABEL[r.type]} ${r.label ?? r.id.slice(0, 8)}`;
  return to && r.label !== 'No longer exists' ? <Link to={to}>{text}</Link> : <span>{text}</span>;
}
