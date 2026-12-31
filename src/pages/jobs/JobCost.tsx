import { Link, useNavigate } from 'react-router-dom';
import { Plus, ShoppingCart, TrendingUp, Wallet, PackageCheck, AlertTriangle } from 'lucide-react';
import { costCodeName, jobFinancials } from '@/api/calc';
import type { Database, Job } from '@/api/types';
import { Badge, Card, Empty, Stat } from '@/components/ui';
import { fmtShort, money, pct } from '@/lib/format';

/** Job > Job cost: budget vs committed vs actual by cost code, and where the job will land. */
export function JobCost({ db, job }: { db: Database; job: Job }) {
  const f = jobFinancials(db, job);
  const over = f.costCodes.filter((r) => r.projected > (r.budgetMaterial + r.budgetLabor) * 1.03);
  const budget = f.materialBudget + f.laborBudget;
  return (
    <div className="stack">
      <div className="grid g4">
        <Stat label="Cost budget" icon={<Wallet size={15} />} value={money(budget, 0)} delta={`${money(f.materialBudget, 0)} material · ${money(f.laborBudget, 0)} labor`} />
        <Stat label="Committed" icon={<ShoppingCart size={15} />} value={money(f.committed, 0)} delta={`${f.materialBudget ? pct((f.committed / f.materialBudget) * 100, 0) : '0%'} of material budget on POs`} />
        <Stat label="Actual cost to date" icon={<PackageCheck size={15} />} value={money(f.actualCost, 0)} delta={`${money(f.actualMaterial, 0)} supplier bills · ${money(f.actualLaborCost, 0)} labor`} />
        <Stat label="Projected margin" icon={<TrendingUp size={15} />} value={pct(f.projectedMarginPct)} delta={`${money(f.projectedMargin, 0)} · bid at ${pct(f.marginPct)}`} tone={f.projectedMarginPct < f.marginPct - 2 ? 'danger' : undefined} />
      </div>
      {over.length > 0 && <div className="alert warn"><AlertTriangle size={15} /> {over.map((r) => r.name).join(', ')} {over.length === 1 ? 'is' : 'are'} projected over budget.</div>}
      <Card pad={false} title="Cost by cost code" sub={`Labor is projected from approved hours at ${f.progress}% complete; material from the larger of budget, POs and bills.`}>
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Cost code</th><th className="num">Budget</th><th className="num">Committed</th><th className="num">Actual material</th><th className="num">Actual labor</th><th className="num">Projected</th><th className="num">Variance</th><th className="hide-sm" style={{ width: 140 }}>Spent of budget</th></tr></thead>
          <tbody>{f.costCodes.map((r) => {
            const b = r.budgetMaterial + r.budgetLabor;
            const spent = r.actualMaterial + r.actualLabor;
            const v = b - r.projected;
            return <tr key={r.code}>
              <td><b className="mono">{r.code}</b> {r.name}</td>
              <td className="num">{money(b, 0)}</td><td className="num">{money(r.committed, 0)}</td><td className="num">{money(r.actualMaterial, 0)}</td><td className="num">{money(r.actualLabor, 0)}</td>
              <td className="num strong">{money(r.projected, 0)}</td>
              <td className="num" style={{ color: v < -0.5 ? 'var(--danger)' : 'var(--ok)' }}>{v < 0 ? '−' : '+'}{money(Math.abs(v), 0)}</td>
              <td className="hide-sm"><div className="cc-bar" title={`${b ? Math.round((spent / b) * 100) : 0}% spent`}><span style={{ width: `${Math.min(100, b ? (spent / b) * 100 : 0)}%` }} /><i style={{ left: `${Math.min(100, b ? (r.committed / b) * 100 : 0)}%` }} /></div></td>
            </tr>;
          })}</tbody>
          <tfoot><tr><td><b>Total</b></td><td className="num"><b>{money(budget, 0)}</b></td><td className="num">{money(f.committed, 0)}</td><td className="num">{money(f.actualMaterial, 0)}</td><td className="num">{money(f.actualLaborCost, 0)}</td><td className="num"><b>{money(f.projectedCost, 0)}</b></td><td className="num"><b>{money(budget - f.projectedCost, 0)}</b></td><td className="hide-sm" /></tr></tfoot>
        </table></div>
      </Card>
      <p className="muted small">Bar: filled is spent, the tick is committed on purchase orders.</p>
    </div>
  );
}

/** Job > Purchasing: the job's POs and supplier bills. */
export function JobPurchasing({ db, job }: { db: Database; job: Job }) {
  const nav = useNavigate();
  const pos = db.purchaseOrders.filter((p) => p.jobId === job.id);
  const bills = db.bills.filter((b) => b.jobId === job.id);
  return (
    <div className="stack">
      <Card pad={false} title="Purchase orders" actions={<Link className="btn btn-primary btn-sm" to={`/purchasing/new?job=${job.id}`}><Plus size={15} />New PO</Link>}>
        {pos.length ? <div className="table-wrap"><table className="table">
          <thead><tr><th>PO</th><th>Supplier</th><th>Cost code</th><th>Need by</th><th>Status</th><th className="num">Amount</th></tr></thead>
          <tbody>{pos.map((p) => <tr key={p.id} className="click" onClick={() => nav(`/purchasing/${p.id}`)}>
            <td><b style={{ color: 'var(--brand)' }}>{p.number}</b></td><td>{p.supplier}</td><td title={costCodeName(p.costCode)}>{p.costCode}</td><td>{fmtShort(p.needBy)}</td><td><Badge>{p.status}</Badge></td>
            <td className="num">{money(p.lines.reduce((a, l) => a + l.qty * l.unitCost, 0))}</td>
          </tr>)}</tbody>
        </table></div> : <Empty icon={<ShoppingCart />} title="No purchase orders" action={<Link className="btn btn-primary" to={`/purchasing/new?job=${job.id}`}>Order material</Link>}>Order material against the estimate so committed cost shows up in job cost.</Empty>}
      </Card>
      <Card pad={false} title="Supplier bills">
        {bills.length ? <div className="table-wrap"><table className="table">
          <thead><tr><th>Supplier</th><th>Invoice</th><th>PO</th><th>Date</th><th>Status</th><th className="num">Amount</th></tr></thead>
          <tbody>{bills.map((b) => <tr key={b.id} className={b.poId ? 'click' : ''} onClick={() => b.poId && nav(`/purchasing/${b.poId}`)}>
            <td>{b.supplier}</td><td className="mono">{b.invoiceNo}</td><td>{db.purchaseOrders.find((p) => p.id === b.poId)?.number ?? '—'}</td><td>{fmtShort(b.date)}</td><td><Badge>{b.status}</Badge></td><td className="num">{money(b.amount)}</td>
          </tr>)}</tbody>
        </table></div> : <div className="card-body muted">Enter supplier invoices from a purchase order.</div>}
      </Card>
    </div>
  );
}
