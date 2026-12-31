import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Receipt, AlertTriangle, DollarSign, Hourglass } from 'lucide-react';
import { useList, useSnapshot } from '@/api/hooks';
import { invoiceTotals, isOverdue, payAppMath } from '@/api/calc';
import { useLookup } from '@/lib/useLookup';
import { Badge, Card, Empty, PageHeader, SearchInput, Seg, Stat, Tabs, useSort } from '@/components/ui';
import { daysBetween, fmtDate, money, today } from '@/lib/format';

type F = 'all' | 'Draft' | 'Sent' | 'Overdue' | 'Paid';

export default function Billing() {
  const [params, setParams] = useSearchParams();
  const nav = useNavigate();
  const L = useLookup();
  const invoices = useList('invoices').data;
  const { data: db } = useSnapshot();
  const view = params.get('view') === 'payapps' ? 'payapps' : 'invoices';
  const apps = (db?.payApps ?? []).map((p) => {
    const job = db!.jobs.find((j) => j.id === p.jobId)!;
    return { ...p, job, due: payAppMath(db!, job, p).currentDue };
  }).sort((a, b) => b.issueDate.localeCompare(a.issueDate));
  const appsOut = apps.filter((p) => p.status === 'Submitted');
  const appsOverdue = appsOut.filter((p) => p.dueDate < today());
  const [q, setQ] = useState('');
  const tab = (params.get('status') as F) ?? 'all';
  const t = today();
  const statusOf = (i: (typeof invoices)[number]) => (isOverdue(i, t) ? 'Overdue' : i.status);
  const base = invoices.filter((i) => !q || [i.number, L.client(i.clientId)?.name ?? '', L.job(i.jobId)?.name ?? ''].some((x) => x.toLowerCase().includes(q.toLowerCase())));
  const rows = base.filter((i) => tab === 'all' || statusOf(i) === tab || (tab === 'Sent' && statusOf(i) === 'Overdue')).map((i) => ({ ...i, total: invoiceTotals(i).total, st: statusOf(i) }));
  const { sorted, th } = useSort(rows, { number: (i) => i.number, due: (i) => i.dueDate, total: (i) => i.total }, { key: 'number', dir: -1 });
  const outstanding = invoices.filter((i) => i.status === 'Sent');
  const overdue = outstanding.filter((i) => isOverdue(i, t));
  const month = t.slice(0, 7);
  const paidMonth = invoices.filter((i) => i.status === 'Paid' && i.paidAt?.startsWith(month));
  const paid = invoices.filter((i) => i.status === 'Paid' && i.paidAt);
  const avgDays = paid.length ? Math.round(paid.reduce((a, i) => a + Math.max(0, daysBetween(i.issueDate, i.paidAt!)), 0) / paid.length) : 0;
  const total = (l: typeof invoices) => l.reduce((a, i) => a + invoiceTotals(i).total, 0);
  /** What is still owed on open invoices: part payments already received come off. */
  const owed = (l: typeof invoices) => l.reduce((a, i) => a + Math.max(0, invoiceTotals(i).total - (i.amountPaid ?? 0)), 0);
  const n = (s: F) => base.filter((i) => statusOf(i) === s).length;
  const appSum = (l: typeof apps) => l.reduce((a, p) => a + p.due, 0);
  const appsPaidMonth = apps.filter((p) => p.status === 'Paid' && p.paidAt?.startsWith(month));

  return (
    <div className="page">
      <PageHeader title="Billing" sub="Invoices and AIA pay applications across every client and job."
        actions={<>
          <Link className="btn btn-secondary" to="/billing/reconcile" title="Check Breeze against a QuickBooks report, and find double billing or duplicates">Reconcile</Link>
          <Link className="btn btn-secondary" to="/billing?view=payapps" title="AIA G702/G703: bill a percent complete on each line">AIA pay apps</Link>
          <Link className="btn btn-primary" to="/billing/new"><Plus size={16} />New invoice</Link>
        </>} />
      <div className="grid g4">
        <Stat label="Outstanding" icon={<Receipt size={15} />} value={money(owed(outstanding) + appSum(appsOut))} delta={`${outstanding.length} invoice${outstanding.length === 1 ? '' : 's'} · ${appsOut.length} pay app${appsOut.length === 1 ? '' : 's'}`} />
        <Stat label="Overdue" icon={<AlertTriangle size={15} />} value={money(owed(overdue) + appSum(appsOverdue))} delta={`${overdue.length + appsOverdue.length} open past due`} tone={overdue.length + appsOverdue.length ? 'danger' : undefined} />
        <Stat label="Paid this month" icon={<DollarSign size={15} />} value={money(total(paidMonth) + appSum(appsPaidMonth))} />
        <Stat label="Average days to pay" icon={<Hourglass size={15} />} value={`${avgDays} days`} delta="Invoices" />
      </div>
      <div className="row mt16 mb16" style={{ marginBottom: 12 }}>
        <Seg value={view} onChange={(k) => setParams(k === 'payapps' ? { view: k } : {})} options={[{ key: 'invoices', label: `Invoices (${invoices.length})` }, { key: 'payapps', label: `Pay applications (${apps.length})` }]} />
      </div>
      {view === 'payapps' ? (
        <Card pad={false} sub="Progress billing against a schedule of values, with retainage. Start one from the job's Billing tab.">
          {apps.length ? <div className="table-wrap"><table className="table">
            <thead><tr><th>Application</th><th>Client</th><th className="hide-sm">Job</th><th>Period to</th><th>Due</th><th>Status</th><th className="num">Payment due</th></tr></thead>
            <tbody>{apps.map((p) => (
              <tr key={p.id} className="click" onClick={() => nav(`/billing/payapps/${p.id}`)}>
                <td><b style={{ color: 'var(--brand)' }}>{p.number}</b></td><td>{L.client(p.clientId)?.name}</td><td className="hide-sm">{p.job.name}</td>
                <td className="nowrap">{fmtDate(p.periodTo)}</td><td className="nowrap">{fmtDate(p.dueDate)}</td>
                <td><Badge>{p.status === 'Submitted' && p.dueDate < t ? 'Overdue' : p.status}</Badge></td><td className="num strong">{money(p.due)}</td>
              </tr>
            ))}</tbody>
          </table></div> : <Empty icon={<Receipt />} title="No pay applications">To bill a percent complete on each line (AIA G702/G703), open a job, go to its Billing tab and pick “Use progress billing on this job”. You can edit each line's scheduled value there.</Empty>}
        </Card>
      ) : <>
      <Tabs value={tab} onChange={(k) => setParams(k === 'all' ? {} : { status: k })} tabs={[{ key: 'all', label: 'All', count: base.length }, { key: 'Draft', label: 'Draft', count: n('Draft') }, { key: 'Sent', label: 'Sent', count: n('Sent') + n('Overdue') }, { key: 'Overdue', label: 'Overdue', count: n('Overdue') }, { key: 'Paid', label: 'Paid', count: n('Paid') }]} />
      <Card pad={false}>
        <div className="toolbar"><SearchInput value={q} onChange={setQ} placeholder="Search clients, jobs or invoice numbers" /></div>
        {sorted.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr>{th('number', 'Invoice')}<th>Client</th><th className="hide-sm">Job</th><th>Issued</th>{th('due', 'Due')}<th>Status</th>{th('total', 'Amount', 'num')}</tr></thead>
            <tbody>{sorted.map((i) => (
              <tr key={i.id} className="click" onClick={() => nav(`/billing/${i.id}`)}>
                <td><b style={{ color: 'var(--brand)' }}>{i.number}</b></td><td>{L.client(i.clientId)?.name}</td><td className="hide-sm">{L.job(i.jobId)?.name ?? '—'}</td>
                <td className="nowrap">{fmtDate(i.issueDate)}</td><td className="nowrap">{fmtDate(i.dueDate)}</td><td><Badge>{i.st}</Badge></td><td className="num strong">{money(i.total)}{i.st !== 'Paid' && (i.amountPaid ?? 0) > 0 && <div className="muted small">{money(Math.max(0, i.total - (i.amountPaid ?? 0)))} left</div>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty icon={<Receipt />} title="No invoices here" action={<Link className="btn btn-primary" to="/billing/new">New invoice</Link>}>Bill progress on a job, or an approved change order.</Empty>}
      </Card>
      </>}
    </div>
  );
}
