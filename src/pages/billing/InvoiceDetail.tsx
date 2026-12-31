import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Printer, Send, DollarSign, Ban, Receipt, Mail, Link2 } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import { invoiceTotals, isOverdue } from '@/api/calc';
import { useLookup } from '@/lib/useLookup';
import { Badge, Empty, Field, Modal, PageHeader, useConfirm, useToast } from '@/components/ui';
import { fmtAddress, fmtDate, fmtPhone, money, today } from '@/lib/format';
import logo from '@/assets/breeze-logo.png';
import SendDialog from './SendDialog';

export default function InvoiceDetail() {
  const { id = '' } = useParams();
  const L = useLookup();
  const confirm = useConfirm();
  const { data: account } = useAccount();
  const inv = useList('invoices').data.find((i) => i.id === id);
  const act = useAction(api.invoices.setStatus, { success: (i) => `${i.number} marked ${i.status.toLowerCase()}` });
  const [paying, setPaying] = useState(false);
  const payments = useQuery({ queryKey: ['payments', id], queryFn: () => api.invoices.payments(id), enabled: !!id });
  const pay = useQuery({ queryKey: ['payLink', id, inv?.status], queryFn: () => api.invoices.payLink(id), enabled: inv?.status === 'Sent', staleTime: 5 * 60_000 });
  const toast = useToast();
  const copyPay = async () => {
    try { await navigator.clipboard.writeText(pay.data!.url!); toast.success('Payment link copied. Anyone with it can pay this invoice'); } catch { toast.error("Couldn't copy the link. Use Email again to send it instead."); }
  };
  const [params, setParams] = useSearchParams();
  const [sending, setSendingState] = useState(params.get('send') === '1');
  const setSending = (v: boolean) => { setSendingState(v); if (!v && params.has('send')) setParams({}, { replace: true }); };
  if (!inv || !account) return <div className="page"><Empty icon={<Receipt />} title="Invoice not found" action={<Link className="btn btn-secondary" to="/billing">Back to billing</Link>} /></div>;
  const t = invoiceTotals(inv);
  const client = L.client(inv.clientId);
  const job = L.job(inv.jobId);
  const overdue = isOverdue(inv, today());
  const co = account.company;
  const paid = inv.status === 'Paid' ? t.total : Math.min(t.total, inv.amountPaid ?? 0);
  const balance = Math.max(0, Math.round((t.total - paid) * 100) / 100);

  return (
    <div className="page" style={{ maxWidth: 960 }}>
      <PageHeader crumbs={[['Billing', '/billing'], [inv.number]]} title={inv.number} badge={<Badge>{overdue ? 'Overdue' : inv.status}</Badge>}
        actions={<>
          {inv.status === 'Draft' && <button className="btn btn-primary" onClick={() => setSending(true)}><Send size={15} />Send to client</button>}
          {inv.status === 'Sent' && <button className="btn btn-success" onClick={() => setPaying(true)}><DollarSign size={15} />Record payment</button>}
          {(inv.status === 'Sent' || inv.status === 'Draft') && <button className="btn btn-secondary" onClick={async () => { if (await confirm({ title: `Void ${inv.number}?`, body: 'Voided invoices stay on record but no longer count as billed.', confirmLabel: 'Void', danger: true })) act.run(inv.id, 'Void'); }}><Ban size={15} />Void</button>}
          {inv.status === 'Sent' && <button className="btn btn-secondary" onClick={() => setSending(true)}><Mail size={15} />Email again</button>}
          {inv.status === 'Sent' && pay.data?.url && <button className="btn btn-secondary" onClick={copyPay}><Link2 size={15} />Copy payment link</button>}
          <button className="btn btn-secondary" onClick={() => window.print()}><Printer size={15} />Print / PDF</button>
        </>} />
      {sending && <SendDialog what="invoice" number={inv.number} defaultTo={client?.email ?? ''} clientName={client?.name} onClose={() => setSending(false)}
        send={(to, message) => api.invoices.send(inv.id, to, message)}
        skip={inv.status === 'Draft' ? { label: 'Mark sent, no email', run: () => act.run(inv.id, 'Sent') } : undefined} />}
      {paying && <PaymentDialog number={inv.number} balance={balance} onClose={() => setPaying(false)}
        pay={(p) => api.invoices.addPayment(inv.id, p)} onDone={() => { void payments.refetch(); }} />}
      {overdue && <div className="alert danger mb16" style={{ marginBottom: 16 }}>This invoice was due {fmtDate(inv.dueDate)}. Consider a reminder to {client?.contactName} ({client?.email}).</div>}
      <div className="card" style={{ padding: 40 }}>
        <div className="row between" style={{ alignItems: 'flex-start' }}>
          <div>
            <h2 style={{ fontSize: 22 }}>{co.name}</h2>
            <div className="muted small mt8">{[co.address, fmtAddress({ city: co.city, state: co.state, zip: co.zip }), [fmtPhone(co.phone), co.email].filter(Boolean).join(' · '), co.licenseNo ? `License ${co.licenseNo}` : ''].filter(Boolean).map((x, i) => <div key={i}>{x}</div>)}</div>
          </div>
          <div className="right">
            <div style={{ fontSize: 28, fontWeight: 700, letterSpacing: '0.04em' }}>INVOICE</div>
            <div className="mt8"><b>{inv.number}</b></div>
            <div className="muted small">Issued {fmtDate(inv.issueDate)}<br />Due {fmtDate(inv.dueDate)}</div>
          </div>
        </div>
        <div className="grid g2 mt24">
          <div><div className="muted small">Bill to</div><b>{client?.name}</b><div className="small">{client?.contactName}<br />{client?.address}<br />{client?.email}</div></div>
          {job && <div><div className="muted small">Job</div><b>{job.name}</b><div className="small">{job.number}<br />{job.siteAddress}</div></div>}
        </div>
        <table className="table mt24">
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th className="num">Amount</th></tr></thead>
          <tbody>{inv.lines.map((l) => <tr key={l.id}><td>{l.description}</td><td className="num">{l.qty}</td><td className="num">{money(l.unitPrice)}</td><td className="num">{money(l.qty * l.unitPrice)}</td></tr>)}</tbody>
        </table>
        <div style={{ maxWidth: 300, marginLeft: 'auto' }} className="mt16">
          <div className="list-row"><span className="muted">Subtotal</span><span className="ml-auto mono">{money(t.subtotal)}</span></div>
          <div className="list-row"><span className="muted">Tax ({inv.taxPct}%)</span><span className="ml-auto mono">{money(t.tax)}</span></div>
          <div className="list-row"><span className="muted">Total</span><span className="ml-auto mono">{money(t.total)}</span></div>
          {paid > 0 && <div className="list-row" style={{ color: 'var(--ok)' }}><span>{inv.status === 'Paid' ? `Paid ${fmtDate(inv.paidAt)}` : 'Paid so far'}</span><span className="ml-auto mono">{money(paid)}</span></div>}
          <div className="list-row"><b>Balance due</b><b className="ml-auto mono" style={{ fontSize: 20 }} data-testid="balance">{money(inv.status === 'Void' ? 0 : balance)}</b></div>
        </div>
        {(payments.data?.length ?? 0) > 0 && <div className="mt24">
          <div className="muted small">Payments received</div>
          <table className="table mt8"><thead><tr><th>Date</th><th>How</th><th>Reference</th><th className="num">Amount</th></tr></thead>
            <tbody>{payments.data!.map((p) => <tr key={p.id}><td>{fmtDate(p.receivedAt)}</td><td>{p.method}</td><td>{p.reference}</td><td className="num mono">{money(Number(p.amount))}</td></tr>)}</tbody>
          </table>
        </div>}
        {inv.notes && <p className="muted small mt24">{inv.notes}</p>}
        <div className="row mt24 muted small" style={{ gap: 8 }}><img src={logo} alt="" style={{ height: 18, filter: 'grayscale(1)', opacity: 0.6 }} />Sent with Breeze.Ai</div>
      </div>
    </div>
  );
}

const METHODS = ['Check', 'ACH / bank transfer', 'Card', 'Cash', 'Other'];

/** Money received: all of it, or part of it. A part payment leaves a balance on the invoice. */
function PaymentDialog({ number, balance, pay, onClose, onDone }: {
  number: string; balance: number; onClose: () => void; onDone: () => void;
  pay: (p: { amount: number; method: string; reference: string; receivedAt: string }) => Promise<unknown>;
}) {
  const qc = useQueryClient();
  const [amount, setAmount] = useState(balance.toFixed(2));
  const [method, setMethod] = useState('Check');
  const [reference, setReference] = useState('');
  const [day, setDay] = useState(today());
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const n = Math.round(Number(amount.replace(/[$,\s]/g, '')) * 100) / 100;
  const ok = n > 0 && n <= balance + 0.005;
  const submit = async () => {
    if (!ok) return;
    setBusy(true); setErr('');
    try {
      await pay({ amount: n, method, reference, receivedAt: day });
      await qc.invalidateQueries({ queryKey: ['invoices'] });
      onDone(); onClose();
    } catch (e) { setErr((e as Error).message || 'That payment could not be saved. Please try again.'); } finally { setBusy(false); }
  };
  return (
    <Modal open title={`Record a payment on ${number}`} onClose={onClose} footer={<>
      <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
      <button className="btn btn-primary" disabled={!ok || busy} onClick={submit}><DollarSign size={15} />{n >= balance - 0.005 ? 'Record payment in full' : 'Record part payment'}</button>
    </>}>
      <div className="stack">
        <div className="muted small">Still owed: <b className="mono">{money(balance)}</b>. Enter less to record a part payment; the rest stays on the invoice.</div>
        <Field label="Amount received"><input className="input mono" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount received" /></Field>
        {n > balance + 0.005 && <div className="alert danger">That is more than the {money(balance)} still owed.</div>}
        <div className="grid g2">
          <Field label="How it was paid"><select className="select" value={method} onChange={(e) => setMethod(e.target.value)} aria-label="Payment method">{METHODS.map((m) => <option key={m}>{m}</option>)}</select></Field>
          <Field label="Date received"><input className="input" type="date" max={today()} value={day} onChange={(e) => setDay(e.target.value)} aria-label="Date received" /></Field>
        </div>
        <Field label="Check number or reference (optional)"><input className="input" value={reference} onChange={(e) => setReference(e.target.value)} aria-label="Payment reference" /></Field>
        {err && <div className="alert danger">{err}</div>}
      </div>
    </Modal>
  );
}
