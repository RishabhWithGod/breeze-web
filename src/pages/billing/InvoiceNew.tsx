import { useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useFieldArray, useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { Plus, Trash2, Send } from 'lucide-react';
import api from '@/api';
import { useAction, useSnapshot } from '@/api/hooks';
import { coTotals, jobFinancials } from '@/api/calc';
import { Card, Field, PageHeader, Spinner } from '@/components/ui';
import { addDays, money, today, uid } from '@/lib/format';

const schema = z.object({
  clientId: z.string().min(1, 'Choose a client'),
  jobId: z.string(),
  issueDate: z.string().min(1),
  dueDate: z.string().min(1),
  taxPct: z.coerce.number().min(0).max(25),
  notes: z.string().optional().default(''),
  lines: z.array(z.object({ id: z.string(), description: z.string().trim().min(2, 'Describe the line'), qty: z.coerce.number().positive('> 0'), unitPrice: z.coerce.number().min(0.01, '> $0'), ref: z.string().optional() })).min(1, 'Add at least one line'),
}).refine((v) => v.dueDate >= v.issueDate, { path: ['dueDate'], message: 'Due date can’t be before the issue date' });
type F = z.infer<typeof schema>;

export default function InvoiceNew() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const { data: db } = useSnapshot();
  const create = useAction(api.invoices.create, { success: (i) => `${i.number} created` });
  const { register, control, handleSubmit, watch, reset, setValue, formState: { errors, isSubmitting } } = useForm<F>({
    resolver: zodResolver(schema),
    defaultValues: { clientId: '', jobId: '', issueDate: today(), dueDate: addDays(today(), 30), taxPct: 0, notes: 'Thank you for your business. Payment due within 30 days.', lines: [] },
  });
  const { fields, append, remove } = useFieldArray({ control, name: 'lines' });

  const prefilled = useRef('');
  useEffect(() => {
    const key = params.toString();
    if (!db || !key || prefilled.current === key) return;
    const co = db.changeOrders.find((c) => c.id === params.get('co'));
    const job = db.jobs.find((j) => j.id === (co?.jobId ?? params.get('job')));
    if (!job) return;
    prefilled.current = key;
    const client = db.clients.find((c) => c.id === db.projects.find((p) => p.id === job.projectId)?.clientId);
    reset({ ...watch(), clientId: client?.id ?? '', jobId: job.id, lines: co ? [{ id: uid('il-'), description: `${co.number} · ${co.title}`, qty: 1, unitPrice: +coTotals(co).sell.toFixed(2), ref: co.id }] : [] });
  }, [db, params]); // eslint-disable-line react-hooks/exhaustive-deps

  const v = watch();
  const job = db?.jobs.find((j) => j.id === v.jobId);
  const fin = useMemo(() => (db && job ? jobFinancials(db, job) : null), [db, job]);
  if (!db) return <div className="page"><Spinner /></div>;
  const jobsForClient = db.jobs.filter((j) => db.projects.find((p) => p.id === j.projectId)?.clientId === v.clientId);
  const unbilledCOs = db.changeOrders.filter((c) => c.jobId === v.jobId && c.status === 'Approved' && !c.invoiceId && !v.lines.some((l) => l.ref === c.id));
  const subtotal = v.lines.reduce((a, l) => a + (+l.qty || 0) * (+l.unitPrice || 0), 0);
  const tax = subtotal * ((+v.taxPct || 0) / 100);
  const remaining = fin ? fin.contractValue - fin.billed : 0;

  const submit = (status: 'Draft' | 'Sent') => handleSubmit(async (f) => {
    const coIds = f.lines.map((l) => l.ref).filter((x): x is string => !!x);
    // "Create & send" saves a draft and opens the send dialog on the invoice, so the client really gets an email.
    const r = await create.run({ ...f, jobId: f.jobId || null, status: 'Draft', lines: f.lines.map(({ ref, ...l }) => ({ ...l, ref })) }, coIds);
    if (r) nav(`/billing/${r.id}${status === 'Sent' ? '?send=1' : ''}`);
  });

  return (
    <div className="page" style={{ maxWidth: 1100 }}>
      <PageHeader crumbs={[['Billing', '/billing'], ['New invoice']]} title="New invoice" />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) 300px', alignItems: 'start' }}>
        <form className="stack" noValidate onSubmit={submit('Sent')}>
          <Card title="Bill to">
            <div className="grid g2">
              <Field label="Client" error={errors.clientId?.message}>
                <select className={`select ${errors.clientId ? 'invalid' : ''}`} {...register('clientId', { onChange: () => setValue('jobId', '') })}><option value="">Choose…</option>{db.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
              </Field>
              <Field label="Job" optional hint={v.jobId ? <>Billing by percent complete per line? <Link to={`/jobs/${v.jobId}?tab=billing`}>Use an AIA pay application</Link> instead.</> : undefined}><select className="select" {...register('jobId')}><option value="">No job</option>{jobsForClient.map((j) => <option key={j.id} value={j.id}>{j.number} · {j.name}</option>)}</select></Field>
              <Field label="Issue date"><input type="date" className="input" {...register('issueDate')} /></Field>
              <Field label="Due date" error={errors.dueDate?.message}>
                <div className="row wrap"><input type="date" className={`input ${errors.dueDate ? 'invalid' : ''}`} {...register('dueDate')} />
                  {[15, 30, 45].map((d) => <button type="button" key={d} className="btn btn-ghost btn-sm" onClick={() => setValue('dueDate', addDays(v.issueDate, d))}>Net {d}</button>)}</div>
              </Field>
            </div>
          </Card>
          {fin && (
            <Card title="Quick add" sub={`${job?.name}: contract ${money(fin.contractValue)} · billed ${money(fin.billed)} · ${money(remaining)} left to bill`}>
              <div className="row wrap">
                {[10, 25, 50].map((p) => <button type="button" key={p} className="btn btn-secondary btn-sm" disabled={remaining <= 0} onClick={() => append({ id: uid('il-'), description: `Progress billing: ${p}% of contract (${job?.name})`, qty: 1, unitPrice: +Math.min(remaining, (fin.contractValue * p) / 100).toFixed(2) })}><Plus size={14} />{p}% progress</button>)}
                <button type="button" className="btn btn-secondary btn-sm" disabled={remaining <= 0} onClick={() => append({ id: uid('il-'), description: `Final billing: remaining contract balance (${job?.name})`, qty: 1, unitPrice: +remaining.toFixed(2) })}><Plus size={14} />Remaining balance</button>
                {unbilledCOs.map((c) => <button type="button" key={c.id} className="btn btn-secondary btn-sm" onClick={() => append({ id: uid('il-'), description: `${c.number} · ${c.title}`, qty: 1, unitPrice: +coTotals(c).sell.toFixed(2), ref: c.id })}><Plus size={14} />{c.number} ({money(coTotals(c).sell)})</button>)}
              </div>
            </Card>
          )}
          <Card title="Lines" pad={false} actions={<button type="button" className="btn btn-ghost btn-sm" onClick={() => append({ id: uid('il-'), description: '', qty: 1, unitPrice: 0 })}><Plus size={15} />Add line</button>}>
            {fields.length ? <div className="table-wrap"><table className="table">
              <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Unit price</th><th className="num">Amount</th><th /></tr></thead>
              <tbody>{fields.map((f, i) => (
                <tr key={f.id}>
                  <td><input className={`input input-sm ${errors.lines?.[i]?.description ? 'invalid' : ''}`} {...register(`lines.${i}.description`)} aria-label="Description" /></td>
                  <td className="num"><input className="input input-sm mono" style={{ width: 64, textAlign: 'right' }} {...register(`lines.${i}.qty`)} aria-label="Quantity" /></td>
                  <td className="num"><input className={`input input-sm mono ${errors.lines?.[i]?.unitPrice ? 'invalid' : ''}`} style={{ width: 110, textAlign: 'right' }} {...register(`lines.${i}.unitPrice`)} aria-label="Unit price" /></td>
                  <td className="num">{money((+v.lines[i]?.qty || 0) * (+v.lines[i]?.unitPrice || 0))}</td>
                  <td><button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => remove(i)} aria-label="Remove line"><Trash2 size={14} /></button></td>
                </tr>
              ))}</tbody>
            </table></div> : <div className="card-body muted">{errors.lines?.message ?? 'No lines yet. Use quick add, or add a line.'}</div>}
          </Card>
          <Card title="Notes"><textarea className="textarea" {...register('notes')} /></Card>
        </form>
        <div className="card card-pad" style={{ position: 'sticky', top: 80 }}>
          <h2>Total</h2>
          <div className="list-row"><span className="muted">Subtotal</span><span className="ml-auto mono">{money(subtotal)}</span></div>
          <div className="list-row"><span className="muted">Tax</span><div className="input-group ml-auto" style={{ width: 80 }}><input className="input input-sm has-post mono" {...register('taxPct')} /><span className="post">%</span></div><span className="mono" style={{ width: 90, textAlign: 'right' }}>{money(tax)}</span></div>
          <div className="list-row"><b>Total due</b><b className="ml-auto mono" style={{ fontSize: 20 }}>{money(subtotal + tax)}</b></div>
          <div className="stack mt16" style={{ gap: 8 }}>
            <button className="btn btn-primary btn-block" disabled={isSubmitting} onClick={submit('Sent')}><Send size={15} />Create & send</button>
            <button className="btn btn-secondary btn-block" disabled={isSubmitting} onClick={submit('Draft')}>Save as draft</button>
          </div>
        </div>
      </div>
    </div>
  );
}
