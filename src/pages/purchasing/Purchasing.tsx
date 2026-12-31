import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, ShoppingCart, Truck, FileText, Wallet } from 'lucide-react';
import { useList } from '@/api/hooks';
import { useLookup } from '@/lib/useLookup';
import { Badge, Card, Empty, PageHeader, SearchInput, Seg, Stat } from '@/components/ui';
import { fmtShort, money, today } from '@/lib/format';

export default function Purchasing() {
  const nav = useNavigate();
  const L = useLookup();
  const [params, setParams] = useSearchParams();
  const view = params.get('view') === 'bills' ? 'bills' : 'pos';
  const [q, setQ] = useState('');
  const pos = useList('purchaseOrders').data;
  const bills = useList('bills').data;
  const t = today();
  const amount = (p: (typeof pos)[number]) => p.lines.reduce((a, l) => a + l.qty * l.unitCost, 0);
  const open = pos.filter((p) => p.status === 'Sent' || p.status === 'Partially received');
  const late = open.filter((p) => p.needBy < t);
  const unpaid = bills.filter((b) => b.status === 'Open');
  const match = (s: string[]) => !q || s.some((x) => x.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="page">
      <PageHeader title="Purchasing" sub="Purchase orders and supplier bills, coded to each job so job cost stays current."
        actions={<Link className="btn btn-primary" to="/purchasing/new"><Plus size={16} />New purchase order</Link>} />
      <div className="grid g4">
        <Stat label="Open POs" icon={<ShoppingCart size={15} />} value={money(open.reduce((a, p) => a + amount(p), 0), 0)} delta={`${open.length} awaiting delivery`} />
        <Stat label="Late deliveries" icon={<Truck size={15} />} value={late.length} delta={late.map((p) => p.number).join(', ') || 'None past need-by'} tone={late.length ? 'danger' : undefined} />
        <Stat label="Bills to pay" icon={<FileText size={15} />} value={money(unpaid.reduce((a, b) => a + b.amount, 0), 0)} delta={`${unpaid.length} open`} />
        <Stat label="Paid to suppliers" icon={<Wallet size={15} />} value={money(bills.filter((b) => b.status === 'Paid').reduce((a, b) => a + b.amount, 0), 0)} />
      </div>
      <div className="row mt16" style={{ marginBottom: 12 }}>
        <Seg value={view} onChange={(k) => setParams(k === 'bills' ? { view: k } : {})} options={[{ key: 'pos', label: `Purchase orders (${pos.length})` }, { key: 'bills', label: `Supplier bills (${bills.length})` }]} />
      </div>
      <Card pad={false}>
        <div className="toolbar"><SearchInput value={q} onChange={setQ} placeholder="Search suppliers, jobs or numbers" /></div>
        {view === 'pos' ? (pos.length ? <div className="table-wrap"><table className="table">
          <thead><tr><th>PO</th><th>Supplier</th><th>Job</th><th className="hide-sm">Cost code</th><th>Need by</th><th>Status</th><th className="num">Amount</th></tr></thead>
          <tbody>{pos.filter((p) => match([p.number, p.supplier, L.job(p.jobId)?.name ?? ''])).map((p) => (
            <tr key={p.id} className="click" onClick={() => nav(`/purchasing/${p.id}`)}>
              <td><b style={{ color: 'var(--brand)' }}>{p.number}</b></td><td>{p.supplier}</td><td>{L.job(p.jobId)?.name}</td><td className="hide-sm mono">{p.costCode}</td>
              <td className="nowrap" style={{ color: p.needBy < t && p.status !== 'Received' && p.status !== 'Draft' ? 'var(--danger)' : undefined }}>{fmtShort(p.needBy)}</td>
              <td><Badge>{p.status}</Badge></td><td className="num strong">{money(amount(p))}</td>
            </tr>
          ))}</tbody>
        </table></div> : <Empty icon={<ShoppingCart />} title="No purchase orders yet" action={<Link className="btn btn-primary" to="/purchasing/new">New purchase order</Link>}>Order material from a job's estimate.</Empty>)
        : (bills.length ? <div className="table-wrap"><table className="table">
          <thead><tr><th>Supplier</th><th>Invoice</th><th>Job</th><th>PO</th><th>Due</th><th>Status</th><th className="num">Amount</th></tr></thead>
          <tbody>{bills.filter((b) => match([b.supplier, b.invoiceNo, L.job(b.jobId)?.name ?? ''])).map((b) => (
            <tr key={b.id} className={b.poId ? 'click' : ''} onClick={() => b.poId && nav(`/purchasing/${b.poId}`)}>
              <td>{b.supplier}</td><td className="mono">{b.invoiceNo}</td><td>{L.job(b.jobId)?.name}</td><td>{pos.find((p) => p.id === b.poId)?.number ?? '—'}</td>
              <td className="nowrap">{fmtShort(b.dueDate)}</td><td><Badge>{b.status}</Badge></td><td className="num strong">{money(b.amount)}</td>
            </tr>
          ))}</tbody>
        </table></div> : <Empty icon={<FileText />} title="No supplier bills">Enter bills from a purchase order when the supplier invoices you.</Empty>)}
      </Card>
    </div>
  );
}
