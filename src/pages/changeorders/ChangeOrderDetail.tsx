import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Check, X, Pencil, Receipt, Send, Printer, FileDiff } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { coTotals } from '@/api/calc';
import { useLookup } from '@/lib/useLookup';
import { Badge, Card, Empty, Field, Kv, Modal, PageHeader } from '@/components/ui';
import { fmtDate, fmtDateTime, money } from '@/lib/format';

export default function ChangeOrderDetail() {
  const { id = '' } = useParams();
  const L = useLookup();
  const co = useList('changeOrders').data.find((c) => c.id === id);
  const [decide, setDecide] = useState<null | 'Approved' | 'Rejected'>(null);
  const [note, setNote] = useState('');
  const [approver, setApprover] = useState('');
  const setStatus = useAction(api.changeOrders.setStatus, { success: (c) => `${c.number} ${c.status.toLowerCase()}` });
  if (!co) return <div className="page"><Empty icon={<FileDiff />} title="Change order not found" action={<Link className="btn btn-secondary" to="/change-orders">Back</Link>} /></div>;
  const t = coTotals(co);
  const job = L.job(co.jobId);
  const client = L.clientOfProject(job?.projectId);

  const submitDecision = async () => {
    if (decide === 'Approved' && approver.trim().length < 2) return;
    const text = decide === 'Approved' ? `by ${approver.trim()}${note ? ` (${note})` : ''}` : note;
    if (await setStatus.run(co.id, decide!, text || undefined)) { setDecide(null); setNote(''); }
  };

  return (
    <div className="page">
      <PageHeader crumbs={[['Change orders', '/change-orders'], [co.number]]} title={`${co.number}: ${co.title}`} badge={<Badge>{co.status}</Badge>}
        sub={<>{job && <Link to={`/jobs/${job.id}`}>{job.name}</Link>} · {client?.name} · requested by {co.requestedBy} on {fmtDate(co.createdAt)}</>}
        actions={<>
          {co.status !== 'Approved' && <Link className="btn btn-secondary" to={`/change-orders/${co.id}/edit`}><Pencil size={15} />Edit</Link>}
          {co.status === 'Draft' && <button className="btn btn-primary" onClick={() => setStatus.run(co.id, 'Submitted')}><Send size={15} />Submit for approval</button>}
          {co.status === 'Submitted' && <>
            <button className="btn btn-secondary" onClick={() => { setDecide('Rejected'); setNote(''); }}><X size={15} />Reject</button>
            <button className="btn btn-success" onClick={() => { setDecide('Approved'); setApprover(client?.contactName ?? ''); setNote(''); }}><Check size={15} />Record approval</button>
          </>}
          {co.status === 'Rejected' && <button className="btn btn-secondary" onClick={() => setStatus.run(co.id, 'Draft')}>Reopen as draft</button>}
          {co.status === 'Approved' && !co.invoiceId && <Link className="btn btn-primary" to={`/billing/new?co=${co.id}`}><Receipt size={15} />Create invoice</Link>}
          {co.invoiceId && <Link className="btn btn-secondary" to={`/billing/${co.invoiceId}`}><Receipt size={15} />View invoice</Link>}
          <button className="btn btn-ghost btn-icon" onClick={() => window.print()} aria-label="Print"><Printer size={17} /></button>
        </>} />
      {co.status === 'Approved' && <div className="alert ok mb16" style={{ marginBottom: 16 }}><Check size={16} />Approved. {money(t.sell)} was added to {job?.name}'s job value.</div>}
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1.6fr) minmax(0,1fr)', alignItems: 'start' }}>
        <div className="stack">
          <Card title="Reason"><p>{co.reason}</p></Card>
          <Card title="Materials" pad={false}>
            {co.materials.length ? <table className="table"><thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Unit cost</th><th className="num">Total</th></tr></thead><tbody>
              {co.materials.map((m) => <tr key={m.id}><td>{m.description}</td><td className="num">{m.qty} {m.unit}</td><td className="num">{money(m.unitCost)}</td><td className="num">{money(m.qty * m.unitCost)}</td></tr>)}
            </tbody><tfoot><tr><td colSpan={3}>Materials</td><td className="num">{money(t.material)}</td></tr></tfoot></table> : <div className="card-body muted">Labor only.</div>}
          </Card>
          <Card title="History">
            <div className="timeline">{co.history.map((h, i) => <div className="item" key={i}><span className="dot" style={{ background: h.text.startsWith('Approved') ? 'var(--ok)' : h.text.startsWith('Rejected') ? 'var(--danger)' : undefined }} /><div><div>{h.text}</div><div className="meta">{h.by} · {fmtDateTime(h.at)}</div></div></div>)}</div>
          </Card>
        </div>
        <Card title="Pricing">
          <Kv cols1 items={[['Materials', money(t.material)], ['Labor', `${co.laborHours} h × ${money(co.laborRate)} = ${money(t.labor)}`], ['Cost', money(t.cost)], [`Markup (${co.markupPct}%)`, money(t.markup)]]} />
          <div className="divider" />
          <div className="row between"><b>Sell amount</b><b style={{ fontSize: 22 }} className="mono">{money(t.sell)}</b></div>
        </Card>
      </div>
      <Modal open={!!decide} onClose={() => setDecide(null)} title={decide === 'Approved' ? `Record approval of ${co.number}` : `Reject ${co.number}`} size="narrow"
        sub={decide === 'Approved' ? `Adds ${money(t.sell)} to the job value and makes it ready to invoice.` : 'The change order goes back to the team with your note.'}
        footer={<><button className="btn btn-secondary" onClick={() => setDecide(null)}>Cancel</button><button className={`btn ${decide === 'Approved' ? 'btn-success' : 'btn-danger'}`} onClick={submitDecision} disabled={decide === 'Approved' && approver.trim().length < 2}>{decide === 'Approved' ? 'Approve' : 'Reject'}</button></>}>
        <div className="stack">
          {decide === 'Approved' && <Field label="Approved by" hint="The client contact who signed off" error={approver.trim().length < 2 ? 'Enter who approved it' : undefined}><input className="input" value={approver} onChange={(e) => setApprover(e.target.value)} /></Field>}
          <Field label={decide === 'Approved' ? 'Note' : 'Reason'} optional={decide === 'Approved'}><textarea className="textarea" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        </div>
      </Modal>
    </div>
  );
}
