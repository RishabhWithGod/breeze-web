import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Check, Clock, MessageSquareWarning, Plus, Wallet, X } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { daySplits, timeSplit } from '@/api/calc';
import type { TimeStatus } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { useRole } from '@/lib/role';
import { Avatar, Badge, Card, Empty, PageHeader, Stat, Tabs } from '@/components/ui';
import { fmtDate, hm, to12h } from '@/lib/format';
import TimeForm from './TimeForm';

export default function Time() {
  const [params, setParams] = useSearchParams();
  const nav = useNavigate();
  const L = useLookup();
  const { field, me, can } = useRole();
  const allEntries = useList('timeEntries', { refetchInterval: 30_000 }).data;
  const jobsList = useList('jobs').data;
  // Field roles see their own time; a foreman also sees the crew on their jobs.
  const entries = !field ? allEntries : allEntries.filter((e) => e.memberId === me?.id || (can('seeCrew') && jobsList.some((j) => j.id === e.jobId && me && j.memberIds.includes(me.id))));
  const status = (params.get('status') as TimeStatus | null) ?? 'all';
  const [who, setWho] = useState('');
  const [job, setJob] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const act = useAction(api.time.setStatus, { success: 'Done' });

  const base = entries.filter((e) => (!who || e.memberId === who) && (!job || e.jobId === job));
  const rows = base.filter((e) => status === 'all' || e.status === status).sort((a, b) => b.date.localeCompare(a.date) || b.number - a.number);
  const n = (s: TimeStatus) => base.filter((e) => e.status === s).length;
  const sum = (l: typeof entries) => l.reduce((a, e) => a + timeSplit(e).total, 0);
  // Overtime is counted over each person's whole day, so a day split across jobs still gets its overtime.
  const splits = daySplits(allEntries);
  const split = (e: (typeof entries)[number]) => splits.get(e.id) ?? timeSplit(e);
  const jobsThatDay = (e: (typeof entries)[number]) => new Set(allEntries.filter((x) => x.memberId === e.memberId && x.date === e.date && x.status !== 'Rejected').map((x) => x.jobId)).size;
  const submitted = rows.filter((e) => e.status === 'Submitted').map((e) => e.id);
  const setStatus = (s: string) => { setSel([]); setParams(s === 'all' ? {} : { status: s }); };
  const bulk = async (s: TimeStatus) => { if (await act.run(sel, s)) setSel([]); };

  return (
    <div className="page">
      <PageHeader title="Time" sub="Time from the Field App and the office. Regular and overtime are split automatically."
        actions={<>{!field && <Link className="btn btn-secondary" to="/time/payroll"><Wallet size={16} />Payroll export</Link>}<button className="btn btn-primary" onClick={() => setParams({ new: '1' })}><Plus size={16} />Log time</button></>} />
      <div className="grid g4 mb16" style={{ marginBottom: 16 }}>
        <Stat label="Waiting for approval" value={hm(sum(base.filter((e) => e.status === 'Submitted')))} delta={`${n('Submitted')} entries`} tone={n('Submitted') ? 'warn' : undefined} />
        <Stat label="Approved" value={hm(sum(base.filter((e) => e.status === 'Approved')))} delta={`${n('Approved')} entries`} />
        <Stat label="Overtime (all)" value={hm(base.reduce((a, e) => a + split(e).overtime, 0))} delta="Over 8 h a day, across all jobs" />
        <Stat label="Drafts" value={n('Draft')} />
      </div>
      <Tabs value={status} onChange={setStatus} tabs={[{ key: 'all', label: 'All', count: base.length }, { key: 'Submitted', label: 'To approve', count: n('Submitted') }, { key: 'Approved', label: 'Approved', count: n('Approved') }, { key: 'Draft', label: 'Draft', count: n('Draft') }, { key: 'Rejected', label: 'Rejected', count: n('Rejected') }]} />
      <Card pad={false}>
        <div className="toolbar">
          <select className="select" style={{ width: 200 }} value={who} onChange={(e) => setWho(e.target.value)} aria-label="Filter by person"><option value="">Everyone</option>{L.members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
          <select className="select" style={{ width: 220 }} value={job} onChange={(e) => setJob(e.target.value)} aria-label="Filter by job"><option value="">All jobs</option>{L.jobs.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}</select>
          {sel.length > 0 && can('approveTime') && <div className="row ml-auto"><b className="small">{sel.length} selected</b>
            <button className="btn btn-success btn-sm" onClick={() => bulk('Approved')}><Check size={14} />Approve</button>
            <button className="btn btn-secondary btn-sm" onClick={() => bulk('Rejected')}><X size={14} />Reject</button></div>}
        </div>
        {rows.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr>
              <th className="sel">{can('approveTime') && <input type="checkbox" aria-label="Select all submitted" disabled={!submitted.length} checked={!!submitted.length && submitted.every((x) => sel.includes(x))} onChange={(e) => setSel(e.target.checked ? submitted : [])} />}</th>
              <th>#</th><th>Who</th><th>Date</th><th className="hide-sm">Job / task</th><th className="hide-sm">Shift</th><th className="num">Regular</th><th className="num">OT</th><th>Status</th>
            </tr></thead>
            <tbody>{rows.map((e) => { const s = split(e); const m = L.member(e.memberId); const jobs = jobsThatDay(e); return (
              <tr key={e.id} className="click" onClick={() => nav(`/time/${e.id}`)}>
                <td className="sel" onClick={(ev) => ev.stopPropagation()}>{e.status === 'Submitted' && can('approveTime') && <input type="checkbox" checked={sel.includes(e.id)} onChange={() => setSel(sel.includes(e.id) ? sel.filter((x) => x !== e.id) : [...sel, e.id])} aria-label={`Select entry ${e.number}`} />}</td>
                <td className="muted">{e.number}</td>
                <td><div className="row"><Avatar name={m?.name ?? '?'} /><span className="strong">{m?.name}</span></div></td>
                <td className="nowrap">{fmtDate(e.date, { weekday: 'short', month: 'short', day: 'numeric' })}</td>
                <td className="hide-sm">{L.job(e.jobId)?.name}<div className="muted small">{e.source}{jobs > 1 ? ` · ${jobs} jobs that day` : ''}</div></td>
                <td className="nowrap hide-sm">{to12h(e.start)} – {to12h(e.end)}{e.breakMin ? <div className="muted small">{e.breakMin} min break</div> : null}</td>
                <td className="num">{hm(s.regular)}</td>
                <td className="num" style={{ color: s.overtime ? 'var(--warn)' : undefined }}>{s.overtime ? hm(s.overtime) : '—'}</td>
                <td><Badge>{e.status}</Badge>{e.changeRequest ? <div className="small" style={{ color: 'var(--warn)' }}><MessageSquareWarning size={12} /> Change asked</div> : null}</td>
              </tr>
            ); })}</tbody>
          </table></div>
        ) : <Empty icon={<Clock />} title="No time here">Time from the Field App shows up here for approval.</Empty>}
      </Card>
      <TimeForm open={params.get('new') === '1'} onClose={() => setParams({})} jobId={params.get('job') ?? undefined} onSaved={(t) => nav(`/time/${t.id}`)} />
    </div>
  );
}
