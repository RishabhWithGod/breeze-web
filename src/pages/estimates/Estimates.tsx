import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Calculator, Plus, Trophy, CalendarClock, TrendingDown, Layers } from 'lucide-react';
import { useList } from '@/api/hooks';
import { estimateTotals } from '@/api/calc';
import type { EstimateStatus } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { Badge, Card, Empty, PageHeader, SearchInput, Seg, Stat, Tabs, useSort } from '@/components/ui';
import { addDays, daysBetween, fmtDate, fmtShort, money, pct, today } from '@/lib/format';
import NewEstimate from './NewEstimate';

export default function Estimates() {
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState<'all' | EstimateStatus>('all');
  const [q, setQ] = useState('');
  const nav = useNavigate();
  const L = useLookup();
  const estimates = useList('estimates').data;
  const base = estimates.filter((e) => !q || [e.number, e.title, L.project(e.projectId)?.name ?? '', L.clientOfProject(e.projectId)?.name ?? ''].some((x) => x.toLowerCase().includes(q.toLowerCase())));
  const rows = base.filter((e) => tab === 'all' || e.status === tab).map((e) => ({ ...e, total: estimateTotals(e).total }));
  const { sorted, th } = useSort(rows, { number: (e) => e.number, created: (e) => e.createdAt, total: (e) => e.total }, { key: 'created', dir: -1 });
  const c = (s: EstimateStatus) => base.filter((e) => e.status === s).length;
  const view = params.get('view') === 'list' ? 'list' : 'board';
  const t = today();
  const all = base.map((e) => ({ ...e, total: estimateTotals(e).total }));
  const won = all.filter((e) => e.status === 'Approved'), lost = all.filter((e) => e.status === 'Declined');
  const open = all.filter((e) => e.status === 'Draft' || e.status === 'Sent');
  const dueWeek = open.filter((e) => e.dueDate && e.dueDate >= t && e.dueDate <= addDays(t, 7));
  const sum = (l: typeof all) => l.reduce((a, e) => a + e.total, 0);
  const reasons = lost.reduce<Record<string, number>>((a, e) => { const r = e.outcome?.reason ?? 'Not recorded'; a[r] = (a[r] ?? 0) + 1; return a; }, {});
  const topReason = Object.entries(reasons).sort((a, b) => b[1] - a[1])[0];
  const cols: { key: EstimateStatus; label: string }[] = [{ key: 'Draft', label: 'Preparing' }, { key: 'Sent', label: 'Submitted' }, { key: 'Approved', label: 'Won' }, { key: 'Declined', label: 'Lost' }];
  return (
    <div className="page">
      <PageHeader title="Estimates" sub="Your bid board: what's due, what's out, and why you win or lose."
        actions={<>
          <Seg value={view} onChange={(k) => setParams(k === 'list' ? { view: k } : {})} options={[{ key: 'board', label: 'Bid board' }, { key: 'list', label: 'List' }]} />
          <button className="btn btn-primary" onClick={() => setParams({ new: '1' })}><Plus size={16} />New estimate</button>
        </>} />
      <div className="grid g4 mb16" style={{ marginBottom: 16 }}>
        <Stat label="Open bids" icon={<Layers size={15} />} value={money(sum(open), 0)} delta={`${open.length} preparing or submitted`} />
        <Stat label="Due this week" icon={<CalendarClock size={15} />} value={dueWeek.length} delta={dueWeek.map((e) => `${e.number} ${fmtShort(e.dueDate)}`).join(', ') || 'Nothing due'} tone={dueWeek.length ? 'warn' : undefined} />
        <Stat label="Win rate" icon={<Trophy size={15} />} value={won.length + lost.length ? pct((won.length / (won.length + lost.length)) * 100, 0) : '—'} delta={`${won.length} won, ${lost.length} lost · ${sum(won) + sum(lost) ? pct((sum(won) / (sum(won) + sum(lost))) * 100, 0) : '0%'} by value`} />
        <Stat label="Top loss reason" icon={<TrendingDown size={15} />} value={topReason ? topReason[0] : '—'} delta={topReason ? `${topReason[1]} of ${lost.length} lost bids` : 'No lost bids yet'} />
      </div>
      {view === 'board' ? (
        <div className="bidboard">{cols.map((col) => {
          const items = all.filter((e) => e.status === col.key).sort((a, b) => (a.dueDate ?? '9').localeCompare(b.dueDate ?? '9'));
          return <div className="bidcol" key={col.key}>
            <h3><span>{col.label} · {items.length}</span><span>{money(sum(items), 0)}</span></h3>
            {items.map((e) => {
              const d = e.dueDate ? daysBetween(t, e.dueDate) : null;
              return <Link key={e.id} to={`/estimates/${e.id}`} className="bidcard">
                <div className="row between"><b className="small">{e.number}</b><b className="mono small">{money(e.total, 0)}</b></div>
                <div className="mt8 strong small">{L.project(e.projectId)?.name}</div>
                <div className="muted small">{L.clientOfProject(e.projectId)?.name}</div>
                <div className="small mt8">
                  {col.key === 'Draft' && (d === null ? <span className="muted">No due date</span> : <span className={d < 0 ? 'due-past' : d <= 3 ? 'due-soon' : 'muted'}>{d < 0 ? `Was due ${fmtShort(e.dueDate)}` : d === 0 ? 'Due today' : `Due in ${d} day${d === 1 ? '' : 's'}`}</span>)}
                  {col.key === 'Sent' && <span className="muted">Sent {fmtShort(e.sentAt ?? e.createdAt)}{e.sentAt ? ` · ${daysBetween(e.sentAt, t)} days out` : ''}</span>}
                  {col.key === 'Approved' && <span className="muted">{e.jobId ? `On ${L.job(e.jobId)?.number}` : 'Ready for a job'}</span>}
                  {col.key === 'Declined' && <span style={{ color: 'var(--danger)' }}>{e.outcome?.reason ?? 'No reason recorded'}</span>}
                </div>
              </Link>;
            })}
            {!items.length && <div className="muted small" style={{ padding: 8 }}>Nothing here.</div>}
          </div>;
        })}</div>
      ) : <>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'all', label: 'All', count: base.length }, { key: 'Draft', label: 'Draft', count: c('Draft') }, { key: 'Sent', label: 'Sent', count: c('Sent') }, { key: 'Approved', label: 'Approved', count: c('Approved') }, { key: 'Declined', label: 'Declined', count: c('Declined') }]} />
      <Card pad={false}>
        <div className="toolbar"><SearchInput value={q} onChange={setQ} placeholder="Search estimates" /></div>
        {sorted.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr>{th('number', 'Estimate')}<th>Project</th><th>Status</th>{th('created', 'Created')}<th className="hide-sm">Bid due</th><th className="hide-sm">Job</th>{th('total', 'Total', 'num')}</tr></thead>
            <tbody>{sorted.map((e) => (
              <tr key={e.id} className="click" onClick={() => nav(`/estimates/${e.id}`)}>
                <td><b>{e.number}</b><div className="muted small">{e.title}</div></td>
                <td>{L.project(e.projectId)?.name}<div className="muted small">{L.clientOfProject(e.projectId)?.name}</div></td>
                <td><Badge>{e.status}</Badge></td>
                <td className="nowrap">{fmtDate(e.createdAt)}</td>
                <td className="nowrap hide-sm">{e.dueDate ? fmtDate(e.dueDate) : '—'}</td>
                <td className="hide-sm">{e.jobId ? L.job(e.jobId)?.number : '—'}</td>
                <td className="num strong">{money(e.total)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty icon={<Calculator />} title="No estimates here" action={<button className="btn btn-primary" onClick={() => setParams({ new: '1' })}>New estimate</button>}>Sign off an AI takeoff to generate an estimate automatically.</Empty>}
      </Card>
      </>}
      <NewEstimate open={params.get('new') === '1'} onClose={() => setParams({})} />
    </div>
  );
}
