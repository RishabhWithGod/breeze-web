// Payroll export: approved time per person per week, regular hours up to 40 a week and overtime after, split by job.
// Only approved time is paid; anything still in draft or waiting is listed so it can be chased before payroll runs.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Download, Wallet } from 'lucide-react';
import api from '@/api';
import { useList } from '@/api/hooks';
import { weekOf } from '@/api/timeRules';
import { downloadText } from '@/lib/quickbooks';
import { useLookup } from '@/lib/useLookup';
import { useRole } from '@/lib/role';
import { Card, Empty, Field, PageHeader, Stat } from '@/components/ui';
import { addDays, fmtDate, num, today } from '@/lib/format';

export default function Payroll() {
  const L = useLookup();
  const { field } = useRole();
  const jobs = useList('jobs').data;
  const lastMon = addDays(weekOf(today()), -7);
  const [from, setFrom] = useState(lastMon);
  const [to, setTo] = useState(addDays(lastMon, 6));
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && from <= to;
  const q = useQuery({ queryKey: ['payroll', from, to], queryFn: () => api.time.payroll(from, to), enabled: ok && !field });
  const r = q.data;
  if (field) return <div className="page"><Empty icon={<Wallet />} title="Payroll is run by the office" /></div>;
  const tot = (k: 'regular' | 'overtime' | 'total') => (r?.rows ?? []).reduce((a, x) => a + x[k], 0);
  const preset = (weeksBack: number, len: number) => { const f = addDays(weekOf(today()), -7 * weeksBack); setFrom(f); setTo(addDays(f, len - 1)); };

  return (
    <div className="page">
      <PageHeader crumbs={[['Time', '/time'], ['Payroll export']]} title="Payroll export"
        sub="Approved time only. Regular hours up to 40 a week, overtime after that, split by job."
        actions={<button className="btn btn-primary" disabled={!r?.rows.length} onClick={() => r && downloadText(`payroll-${from}-to-${to}.csv`, r.csv)}><Download size={15} />Download CSV</button>} />
      <Card>
        <div className="row wrap" style={{ gap: 12, alignItems: 'flex-end' }}>
          <Field label="From"><input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To"><input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
          <button className="btn btn-secondary btn-sm" onClick={() => preset(1, 7)}>Last week</button>
          <button className="btn btn-secondary btn-sm" onClick={() => preset(0, 7)}>This week</button>
          <button className="btn btn-secondary btn-sm" onClick={() => preset(2, 14)}>Last two weeks</button>
        </div>
        {!ok && <div className="muted small mt8">Pick a start date on or before the end date.</div>}
        <div className="muted small mt8">Weeks run Monday to Sunday. Overtime here is weekly (over 40 hours), which is how most payroll is run; the Time page also shows hours over 8 in a day for job tracking. Check your state's rules before running payroll. Travel is the gap between leaving one job and starting another the same day (up to 90 minutes). It is shown on its own and is not added to the hours.</div>
      </Card>
      {r && <>
        <div className="grid g4 mt16">
          <Stat label="People" value={new Set(r.rows.map((x) => x.memberId)).size} />
          <Stat label="Regular hours" value={num(tot('regular'), 2)} />
          <Stat label="Overtime hours" value={num(tot('overtime'), 2)} tone={tot('overtime') ? 'warn' : undefined} />
          <Stat label="Not approved yet" value={r.notReady.length} delta="entries left out" tone={r.notReady.length ? 'warn' : undefined} />
        </div>
        {(r.notReady.length > 0 || r.overlaps.length > 0) && <div className="alert warn mt16"><AlertTriangle size={16} /><div>
          {r.notReady.length > 0 && <div>{r.notReady.length} entr{r.notReady.length === 1 ? 'y is' : 'ies are'} still in draft or waiting for approval and {r.notReady.length === 1 ? 'is' : 'are'} not in this export: {r.notReady.slice(0, 12).map((e, i) => <span key={e.id}>{i ? ', ' : ''}<Link to={`/time/${e.id}`}>#{e.number}</Link> ({L.member(e.memberId)?.name}, {e.status.toLowerCase()})</span>)}{r.notReady.length > 12 ? '…' : ''}</div>}
          {r.overlaps.length > 0 && <div>{r.overlaps.length} approved entr{r.overlaps.length === 1 ? 'y overlaps' : 'ies overlap'} another one for the same person. Check them before paying.</div>}
        </div></div>}
        <Card pad={false} className="mt16" title="Hours by person and week">
          {r.rows.length ? <div className="table-wrap"><table className="table">
            <thead><tr><th>Employee</th><th>Week of</th><th>Jobs</th><th className="num">Regular</th><th className="num">Overtime</th><th className="num">Total</th><th className="num" title="Drive time between job sites on the same day, worked out from the clocked times. Not added to the total.">Travel</th><th className="num">Entries</th></tr></thead>
            <tbody>{r.rows.map((x) => <tr key={`${x.memberId}|${x.weekOf}`}>
              <td className="strong">{x.name}</td>
              <td className="nowrap">{fmtDate(x.weekOf, { month: 'short', day: 'numeric' })}</td>
              <td className="small">{Object.entries(x.byJob).map(([j, h]) => { const job = jobs.find((y) => y.id === j); return <div key={j}>{job ? `${job.number} ${job.name}` : 'Unknown job'}: {num(h, 2)} h</div>; })}</td>
              <td className="num">{num(x.regular, 2)}</td>
              <td className="num" style={{ color: x.overtime ? 'var(--warn)' : undefined }}>{x.overtime ? num(x.overtime, 2) : '—'}</td>
              <td className="num strong">{num(x.total, 2)}</td>
              <td className="num muted" title={x.trips ? `${x.trips} drive${x.trips === 1 ? '' : 's'} between jobs` : undefined}>{x.travel ? num(x.travel, 2) : '—'}</td>
              <td className="num muted">{x.entries}</td>
            </tr>)}</tbody>
          </table></div> : <Empty icon={<Wallet />} title="No approved time in these dates">Approve time on the Time page first.</Empty>}
        </Card>
      </>}
      {q.isError && <div className="alert warn mt16">{(q.error as Error).message}</div>}
    </div>
  );
}
