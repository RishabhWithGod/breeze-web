import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FileDiff, Plus } from 'lucide-react';
import { useList } from '@/api/hooks';
import { coTotals } from '@/api/calc';
import type { COStatus } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { Badge, Card, Empty, PageHeader, Stat, Tabs } from '@/components/ui';
import { fmtDate, money } from '@/lib/format';

export default function ChangeOrders() {
  const nav = useNavigate();
  const L = useLookup();
  const cos = useList('changeOrders').data;
  const [tab, setTab] = useState<'all' | COStatus>('all');
  const rows = cos.filter((c) => tab === 'all' || c.status === tab);
  const sum = (s: COStatus) => cos.filter((c) => c.status === s).reduce((a, c) => a + coTotals(c).sell, 0);
  const n = (s: COStatus) => cos.filter((c) => c.status === s).length;
  return (
    <div className="page">
      <PageHeader title="Change orders" sub="Extra work after a job starts, priced, approved and billed. No drawing needed."
        actions={<Link className="btn btn-primary" to="/change-orders/new"><Plus size={16} />New change order</Link>} />
      <div className="grid g4 mb16" style={{ marginBottom: 16 }}>
        <Stat label="Waiting for approval" value={money(sum('Submitted'), 0)} delta={`${n('Submitted')} change order${n('Submitted') === 1 ? '' : 's'}`} />
        <Stat label="Approved" value={money(sum('Approved'), 0)} delta={`${n('Approved')} added to job value`} />
        <Stat label="Approved, not invoiced" value={money(cos.filter((c) => c.status === 'Approved' && !c.invoiceId).reduce((a, c) => a + coTotals(c).sell, 0), 0)} />
        <Stat label="Drafts" value={n('Draft')} />
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'all', label: 'All', count: cos.length }, { key: 'Draft', label: 'Draft', count: n('Draft') }, { key: 'Submitted', label: 'Submitted', count: n('Submitted') }, { key: 'Approved', label: 'Approved', count: n('Approved') }, { key: 'Rejected', label: 'Rejected', count: n('Rejected') }]} />
      <Card pad={false}>
        {rows.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Number</th><th>Title</th><th>Job</th><th>Created</th><th>Status</th><th className="num">Cost</th><th className="num">Sell</th></tr></thead>
            <tbody>{rows.map((c) => { const t = coTotals(c); return (
              <tr key={c.id} className="click" onClick={() => nav(`/change-orders/${c.id}`)}>
                <td><b>{c.number}</b></td><td>{c.title}</td><td>{L.job(c.jobId)?.name}</td><td>{fmtDate(c.createdAt)}</td>
                <td><Badge>{c.status}</Badge>{c.invoiceId && <span className="muted small"> · invoiced</span>}</td>
                <td className="num">{money(t.cost)}</td><td className="num strong">{money(t.sell)}</td>
              </tr>
            ); })}</tbody>
          </table></div>
        ) : <Empty icon={<FileDiff />} title="No change orders here" action={<Link className="btn btn-primary" to="/change-orders/new">New change order</Link>}>When the scope changes on site, capture it here so it gets approved and billed.</Empty>}
      </Card>
    </div>
  );
}
