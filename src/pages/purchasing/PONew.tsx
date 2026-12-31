import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Send, Trash2, PackagePlus } from 'lucide-react';
import api from '@/api';
import { useAction, useSnapshot } from '@/api/hooks';
import { COST_CODES, costCodeFor, explodeLines } from '@/api/calc';
import type { POLine } from '@/api/types';
import { Card, Field, PageHeader, Spinner } from '@/components/ui';
import { addDays, money, num, today, uid } from '@/lib/format';

export default function PONew() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const { data: db } = useSnapshot();
  const create = useAction(api.purchaseOrders.create, { success: (p) => `${p.number} ${p.status === 'Sent' ? 'sent' : 'saved'}` });
  const [jobId, setJobId] = useState(params.get('job') ?? '');
  const [supplier, setSupplier] = useState('');
  const [costCode, setCostCode] = useState('26-400');
  const [needBy, setNeedBy] = useState(addDays(today(), 5));
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<POLine[]>([]);
  const job = db?.jobs.find((j) => j.id === jobId);

  // What the estimate calls for in this cost code, less what is already on a PO for the job.
  const remaining = useMemo(() => {
    if (!db || !job) return [];
    const ests = db.estimates.filter((e) => job.estimateIds.includes(e.id));
    const bom = explodeLines(ests.flatMap((e) => e.lines), db.assemblies, db.commodities).filter((r) => costCodeFor(r.section) === costCode && r.unit !== 'LS');
    const ordered = new Map<string, number>();
    db.purchaseOrders.filter((p) => p.jobId === job.id).forEach((p) => p.lines.forEach((l) => { const k = l.commodityId ?? l.description; ordered.set(k, (ordered.get(k) ?? 0) + l.qty); }));
    return bom.map((r) => ({ ...r, left: Math.max(0, r.qty - (ordered.get(r.commodityId ?? r.description) ?? 0)) })).filter((r) => r.left > 0);
  }, [db, job, costCode]);

  if (!db) return <div className="page"><Spinner /></div>;
  const suppliers = [...new Set(db.purchaseOrders.map((p) => p.supplier))];
  const total = lines.reduce((a, l) => a + l.qty * l.unitCost, 0);
  const setLine = (id: string, patch: Partial<POLine>) => setLines(lines.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const addRemaining = () => setLines([...lines, ...remaining.filter((r) => !lines.some((l) => (l.commodityId ?? l.description) === (r.commodityId ?? r.description)))
    .map((r) => ({ id: uid('pl-'), commodityId: r.commodityId, description: r.description, qty: Math.ceil(r.left), unit: r.unit, unitCost: r.unitCost, received: 0 }))]);
  const save = async (send: boolean) => {
    const po = await create.run({ jobId, supplier, costCode, orderDate: today(), needBy, notes, lines: lines.filter((l) => l.qty > 0) }, send);
    if (po) nav(`/purchasing/${po.id}`);
  };
  const num2 = (v: string) => Number(v.replace(/[^0-9.]/g, '')) || 0;

  return (
    <div className="page" style={{ maxWidth: 1080 }}>
      <PageHeader crumbs={[['Purchasing', '/purchasing'], ['New purchase order']]} title="New purchase order" />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)', gap: 16 }}>
        <div className="stack">
          <Card title="Order">
            <div className="grid g2">
              <Field label="Job"><select className="select" value={jobId} onChange={(e) => { setJobId(e.target.value); setLines([]); }}>
                <option value="">Choose a job</option>{db.jobs.filter((j) => j.status !== 'Completed').map((j) => <option key={j.id} value={j.id}>{j.number} {j.name}</option>)}
              </select></Field>
              <Field label="Supplier"><input className="input" list="suppliers" value={supplier} onChange={(e) => setSupplier(e.target.value)} placeholder="Graybar, CED, Crescent…" /><datalist id="suppliers">{suppliers.map((s) => <option key={s} value={s} />)}</datalist></Field>
              <Field label="Cost code"><select className="select" value={costCode} onChange={(e) => setCostCode(e.target.value)}>{COST_CODES.map((c) => <option key={c.code} value={c.code}>{c.code} {c.name}</option>)}</select></Field>
              <Field label="Need on site by"><input type="date" className="input" value={needBy} onChange={(e) => setNeedBy(e.target.value)} /></Field>
            </div>
          </Card>
          <Card pad={false} title="Lines" actions={<button className="btn btn-ghost btn-sm" onClick={() => setLines([...lines, { id: uid('pl-'), commodityId: null, description: '', qty: 1, unit: 'EA', unitCost: 0, received: 0 }])}><Plus size={14} />Custom line</button>}>
            {lines.length ? <div className="table-wrap"><table className="table">
              <thead><tr><th>Item</th><th className="num" style={{ width: 110 }}>Qty</th><th style={{ width: 60 }}>Unit</th><th className="num" style={{ width: 110 }}>Unit cost</th><th className="num">Amount</th><th /></tr></thead>
              <tbody>{lines.map((l) => <tr key={l.id}>
                <td><input className="input input-sm" value={l.description} onChange={(e) => setLine(l.id, { description: e.target.value })} aria-label="Item" /></td>
                <td><input className="input input-sm mono" style={{ textAlign: 'right' }} value={l.qty} onChange={(e) => setLine(l.id, { qty: num2(e.target.value) })} aria-label="Quantity" /></td>
                <td><input className="input input-sm" value={l.unit} onChange={(e) => setLine(l.id, { unit: e.target.value })} aria-label="Unit" /></td>
                <td><input className="input input-sm mono" style={{ textAlign: 'right' }} value={l.unitCost} onChange={(e) => setLine(l.id, { unitCost: num2(e.target.value) })} aria-label="Unit cost" /></td>
                <td className="num">{money(l.qty * l.unitCost)}</td>
                <td><button className="btn btn-ghost btn-sm" onClick={() => setLines(lines.filter((x) => x.id !== l.id))} aria-label="Remove line"><Trash2 size={14} /></button></td>
              </tr>)}</tbody>
            </table></div> : <div className="card-body muted">{job ? 'Add the material still to order from the estimate, or a custom line.' : 'Pick a job first.'}</div>}
          </Card>
          <Field label="Notes to supplier" optional><textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Deliver to the site trailer, call Matt at (614) 555-0110" /></Field>
        </div>
        <div className="stack">
          <Card title="Still to order" sub={job ? `From ${job.number}'s estimate, ${costCode}` : undefined}>
            {remaining.length ? <>
              {remaining.slice(0, 8).map((r) => <div className="list-row small" key={r.commodityId ?? r.description}><span>{r.description}</span><span className="ml-auto mono">{num(Math.ceil(r.left))} {r.unit}</span></div>)}
              {remaining.length > 8 && <div className="muted small">and {remaining.length - 8} more</div>}
              <button className="btn btn-secondary mt16" style={{ width: '100%' }} onClick={addRemaining}><PackagePlus size={15} />Add all to this PO</button>
            </> : <div className="muted small">{job ? 'Nothing left to order in this cost code.' : 'Pick a job to see its material.'}</div>}
          </Card>
          <Card>
            <div className="list-row"><b>Total</b><b className="ml-auto mono" style={{ fontSize: 18 }}>{money(total)}</b></div>
            <div className="stack mt16" style={{ gap: 8 }}>
              <button className="btn btn-primary" disabled={!jobId || !lines.length || create.pending} onClick={() => save(true)}><Send size={15} />Send to supplier</button>
              <button className="btn btn-secondary" disabled={!jobId || !lines.length || create.pending} onClick={() => save(false)}>Save draft</button>
              <Link className="btn btn-ghost" to="/purchasing">Cancel</Link>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
