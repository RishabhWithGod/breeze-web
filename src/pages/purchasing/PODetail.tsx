import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Send, Truck, FileText, Printer, Trash2, ShoppingCart, DollarSign } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useSnapshot } from '@/api/hooks';
import { costCodeName, round2 } from '@/api/calc';
import { Badge, Card, Empty, Field, Modal, PageHeader, Spinner, useConfirm } from '@/components/ui';
import { addDays, fmtDate, fmtDateTime, money, num, today } from '@/lib/format';

export default function PODetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const confirm = useConfirm();
  const { data: db } = useSnapshot();
  const { data: account } = useAccount();
  const send = useAction(api.purchaseOrders.send, { success: (p) => `${p.number} sent` });
  const remove = useAction(api.purchaseOrders.remove, { success: 'Draft deleted' });
  const payBill = useAction(api.bills.setStatus, { success: 'Bill marked paid' });
  const [receiving, setReceiving] = useState(false);
  const [billing, setBilling] = useState(false);
  if (!db || !account) return <div className="page"><Spinner /></div>;
  const po = db.purchaseOrders.find((p) => p.id === id);
  if (!po) return <div className="page"><Empty icon={<ShoppingCart />} title="Purchase order not found" action={<Link className="btn btn-secondary" to="/purchasing">Back to purchasing</Link>} /></div>;
  const job = db.jobs.find((j) => j.id === po.jobId);
  const bills = db.bills.filter((b) => b.poId === po.id);
  const total = po.lines.reduce((a, l) => a + l.qty * l.unitCost, 0);
  const receivedValue = po.lines.reduce((a, l) => a + l.received * l.unitCost, 0);
  const billed = bills.reduce((a, b) => a + b.amount, 0);

  return (
    <div className="page" style={{ maxWidth: 1080 }}>
      <PageHeader crumbs={[['Purchasing', '/purchasing'], [po.number]]} title={`${po.number} · ${po.supplier}`} badge={<Badge>{po.status}</Badge>}
        sub={<>{job && <Link to={`/jobs/${job.id}?tab=purchasing`}>{job.number} {job.name}</Link>} · {po.costCode} {costCodeName(po.costCode)} · need by {fmtDate(po.needBy)}</>}
        actions={<>
          {po.status === 'Draft' && <button className="btn btn-primary" onClick={() => send.run(po.id)}><Send size={15} />Send to supplier</button>}
          {(po.status === 'Sent' || po.status === 'Partially received') && <button className="btn btn-primary" onClick={() => setReceiving(true)}><Truck size={15} />Receive delivery</button>}
          {po.status !== 'Draft' && <button className="btn btn-secondary" onClick={() => setBilling(true)}><FileText size={15} />Enter supplier bill</button>}
          {po.status === 'Draft' && <button className="btn btn-ghost" aria-label="Delete draft" onClick={async () => { if (await confirm({ title: `Delete ${po.number}?`, confirmLabel: 'Delete', danger: true }) && await remove.run(po.id)) nav('/purchasing'); }}><Trash2 size={15} /></button>}
          <button className="btn btn-secondary" onClick={() => window.print()}><Printer size={15} />Print</button>
        </>} />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)', gap: 16 }}>
        <Card pad={false} title="Lines">
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Item</th><th className="num">Ordered</th><th className="num">Received</th><th className="num">Unit cost</th><th className="num">Amount</th></tr></thead>
            <tbody>{po.lines.map((l) => <tr key={l.id}>
              <td>{l.description}</td><td className="num">{num(l.qty)} {l.unit}</td>
              <td className="num" style={{ color: l.received >= l.qty ? 'var(--ok)' : l.received ? 'var(--warn)' : undefined }}>{num(l.received)}</td>
              <td className="num">{money(l.unitCost)}</td><td className="num">{money(l.qty * l.unitCost)}</td>
            </tr>)}</tbody>
            <tfoot><tr><td colSpan={4}><b>Total</b></td><td className="num"><b>{money(total)}</b></td></tr></tfoot>
          </table></div>
          {po.notes && <div className="card-body muted small">{po.notes}</div>}
        </Card>
        <div className="stack">
          <Card title="Three-way match" sub="Ordered, received and billed should agree before you pay.">
            <div className="list-row"><span className="muted">Ordered</span><span className="ml-auto mono">{money(total)}</span></div>
            <div className="list-row"><span className="muted">Received</span><span className="ml-auto mono">{money(receivedValue)}</span></div>
            <div className="list-row"><span className="muted">Billed</span><span className="ml-auto mono">{money(billed)}</span></div>
            {billed > receivedValue + 0.5 && <div className="alert warn mt8">Billed {money(billed - receivedValue)} more than received. Check the delivery before paying.</div>}
          </Card>
          <Card pad={false} title="Supplier bills">
            {bills.length ? bills.map((b) => <div className="list-row" key={b.id} style={{ padding: '10px 16px' }}>
              <div><b className="mono">{b.invoiceNo}</b><div className="muted small">{fmtDate(b.date)} · due {fmtDate(b.dueDate)}</div></div>
              <span className="ml-auto mono">{money(b.amount)}</span>
              {b.status === 'Open' ? <button className="btn btn-ghost btn-sm" onClick={() => payBill.run(b.id, 'Paid')}><DollarSign size={14} />Paid</button> : <Badge>Paid</Badge>}
            </div>) : <div className="card-body muted small">No bills entered yet.</div>}
          </Card>
          <Card title="History">
            <div className="timeline">{po.history.map((h, i) => <div className="item" key={i}><span className="dot" /><div><div>{h.text}</div><div className="meta">{h.by} · {fmtDateTime(h.at)}</div></div></div>)}</div>
          </Card>
        </div>
      </div>
      {receiving && <Receive po={po} onClose={() => setReceiving(false)} />}
      {billing && <EnterBill po={po} suggested={round2(receivedValue - billed)} onClose={() => setBilling(false)} />}
    </div>
  );
}

function Receive({ po, onClose }: { po: import('@/api/types').PurchaseOrder; onClose: () => void }) {
  const receive = useAction(api.purchaseOrders.receive, { success: 'Delivery recorded' });
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(po.lines.map((l) => [l.id, l.qty - l.received])));
  return (
    <Modal open onClose={onClose} title={`Receive against ${po.number}`} size="wide" footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={async () => { if (await receive.run(po.id, qty)) onClose(); }}>Record delivery</button></>}>
      <p className="muted small">Quantities default to everything still open. Change any line that came short.</p>
      <table className="table mt8"><thead><tr><th>Item</th><th className="num">Open</th><th className="num" style={{ width: 120 }}>Received now</th></tr></thead>
        <tbody>{po.lines.map((l) => <tr key={l.id}><td>{l.description}</td><td className="num">{num(l.qty - l.received)} {l.unit}</td>
          <td><input className="input input-sm mono" style={{ textAlign: 'right' }} value={qty[l.id] ?? 0} disabled={l.received >= l.qty} onChange={(e) => setQty({ ...qty, [l.id]: Number(e.target.value.replace(/[^0-9.]/g, '')) || 0 })} aria-label={`Received ${l.description}`} /></td></tr>)}</tbody>
      </table>
    </Modal>
  );
}

function EnterBill({ po, suggested, onClose }: { po: import('@/api/types').PurchaseOrder; suggested: number; onClose: () => void }) {
  const create = useAction(api.bills.create, { success: 'Bill entered' });
  const [invoiceNo, setInvoiceNo] = useState('');
  const [amount, setAmount] = useState(String(Math.max(0, suggested)));
  const [date, setDate] = useState(today());
  return (
    <Modal open onClose={onClose} title={`Enter ${po.supplier} bill`} footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button>
      <button className="btn btn-primary" onClick={async () => { if (await create.run({ jobId: po.jobId, poId: po.id, supplier: po.supplier, invoiceNo, costCode: po.costCode, date, dueDate: addDays(date, 30), amount: Number(amount) || 0 })) onClose(); }}>Save bill</button></>}>
      <div className="stack">
        <Field label="Supplier invoice number"><input className="input mono" value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} autoFocus /></Field>
        <div className="grid g2">
          <Field label="Amount" hint="Defaults to received but not yet billed."><input className="input mono" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))} /></Field>
          <Field label="Invoice date" hint="Due net 30."><input type="date" className="input" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        </div>
        <div className="muted small">Coded to {po.costCode} {costCodeName(po.costCode)} on this job.</div>
      </div>
    </Modal>
  );
}
