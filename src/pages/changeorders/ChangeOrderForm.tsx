import { useEffect } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useFieldArray, useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { Plus, Trash2 } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { coTotals } from '@/api/calc';
import { useLookup } from '@/lib/useLookup';
import { Card, Field, PageHeader } from '@/components/ui';
import { money, uid } from '@/lib/format';

const schema = z.object({
  jobId: z.string().min(1, 'Choose a job'),
  title: z.string().trim().min(3, 'Describe the change in a few words'),
  reason: z.string().trim().min(3, 'Say why the scope changed'),
  requestedBy: z.string().trim().min(2, 'Who asked for it?'),
  materials: z.array(z.object({
    id: z.string(),
    description: z.string().trim().min(2, 'Describe the item'),
    qty: z.coerce.number().positive('> 0'),
    unit: z.string().trim().min(1, 'Unit'),
    unitCost: z.coerce.number().min(0, '≥ 0'),
  })),
  laborHours: z.coerce.number().min(0, 'Can’t be negative'),
  laborRate: z.coerce.number().positive('Enter a rate'),
  markupPct: z.coerce.number().min(0).max(200),
}).refine((v) => v.materials.length > 0 || v.laborHours > 0, { path: ['laborHours'], message: 'Add materials or labor' });
type F = z.infer<typeof schema>;

export default function ChangeOrderForm() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const nav = useNavigate();
  const L = useLookup();
  const commodities = useList('commodities').data;
  const existing = useList('changeOrders').data.find((c) => c.id === id);
  const create = useAction(api.changeOrders.create, { success: (c) => `${c.number} ${c.status === 'Submitted' ? 'submitted for approval' : 'saved as draft'}` });
  const update = useAction(api.changeOrders.update, { success: 'Change order saved' });
  const setStatus = useAction(api.changeOrders.setStatus);
  const { register, control, handleSubmit, watch, reset, setValue, formState: { errors, isSubmitting } } = useForm<F>({
    resolver: zodResolver(schema),
    defaultValues: { jobId: params.get('job') ?? '', title: '', reason: '', requestedBy: '', materials: [], laborHours: 0, laborRate: 50, markupPct: 15 },
  });
  const { fields, append, remove } = useFieldArray({ control, name: 'materials' });
  useEffect(() => { if (existing) reset(existing); }, [existing, reset]);
  const jobId = watch('jobId');
  useEffect(() => {
    if (existing || !jobId) return;
    const client = L.clientOfProject(L.job(jobId)?.projectId);
    if (client) setValue('laborRate', client.laborRate);
  }, [jobId]); // eslint-disable-line react-hooks/exhaustive-deps

  const v = watch();
  const t = coTotals({ materials: (v.materials ?? []).map((m) => ({ ...m, qty: +m.qty || 0, unitCost: +m.unitCost || 0 })), laborHours: +v.laborHours || 0, laborRate: +v.laborRate || 0, markupPct: +v.markupPct || 0 });

  const submit = (send: boolean) => handleSubmit(async (f) => {
    if (existing) {
      const r = await update.run(existing.id, f);
      if (r && send && existing.status === 'Draft') await setStatus.run(existing.id, 'Submitted');
      if (r) nav(`/change-orders/${existing.id}`);
    } else {
      const r = await create.run(f, send);
      if (r) nav(`/change-orders/${r.id}`);
    }
  });

  return (
    <div className="page" style={{ maxWidth: 1100 }}>
      <PageHeader crumbs={[['Change orders', '/change-orders'], [existing ? `Edit ${existing.number}` : 'New']]} title={existing ? `Edit ${existing.number}` : 'New change order'} sub="Add materials and labor. Markup sets the sell price." />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) 300px', alignItems: 'start' }}>
        <form className="stack" onSubmit={submit(true)} noValidate>
          <Card title="What changed">
            <div className="stack">
              <div className="grid g2">
                <Field label="Job" error={errors.jobId?.message}>
                  <select className={`select ${errors.jobId ? 'invalid' : ''}`} {...register('jobId')} disabled={!!existing}>
                    <option value="">Choose a job…</option>{L.jobs.filter((j) => j.status !== 'Completed').map((j) => <option key={j.id} value={j.id}>{j.number} · {j.name}</option>)}
                  </select>
                </Field>
                <Field label="Requested by" error={errors.requestedBy?.message}><input className={`input ${errors.requestedBy ? 'invalid' : ''}`} placeholder="e.g. Owner, GC, inspector" {...register('requestedBy')} /></Field>
              </div>
              <Field label="Title" error={errors.title?.message}><input className={`input ${errors.title ? 'invalid' : ''}`} placeholder="Add 4 receptacles in the break room" {...register('title')} /></Field>
              <Field label="Reason" error={errors.reason?.message}><textarea className={`textarea ${errors.reason ? 'invalid' : ''}`} {...register('reason')} /></Field>
            </div>
          </Card>
          <Card title="Materials" pad={false} actions={<>
            <select className="select input-sm" style={{ width: 220 }} value="" onChange={(e) => { const c = commodities.find((x) => x.id === e.target.value); if (c) append({ id: uid('cm-'), description: c.name, qty: 1, unit: c.unit, unitCost: c.unitCost }); }} aria-label="Add from price list">
              <option value="">+ From price list…</option>{commodities.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => append({ id: uid('cm-'), description: '', qty: 1, unit: 'EA', unitCost: 0 })}><Plus size={15} />Custom</button>
          </>}>
            {fields.length ? (
              <div className="table-wrap"><table className="table">
                <thead><tr><th>Description</th><th className="num">Qty</th><th>Unit</th><th className="num">Unit cost</th><th className="num">Total</th><th /></tr></thead>
                <tbody>{fields.map((f, i) => (
                  <tr key={f.id}>
                    <td><input className={`input input-sm ${errors.materials?.[i]?.description ? 'invalid' : ''}`} {...register(`materials.${i}.description`)} aria-label="Description" /></td>
                    <td className="num"><input className={`input input-sm mono ${errors.materials?.[i]?.qty ? 'invalid' : ''}`} style={{ width: 70, textAlign: 'right' }} {...register(`materials.${i}.qty`)} aria-label="Quantity" /></td>
                    <td><input className="input input-sm" style={{ width: 56 }} {...register(`materials.${i}.unit`)} aria-label="Unit" /></td>
                    <td className="num"><input className="input input-sm mono" style={{ width: 90, textAlign: 'right' }} {...register(`materials.${i}.unitCost`)} aria-label="Unit cost" /></td>
                    <td className="num">{money((+v.materials?.[i]?.qty || 0) * (+v.materials?.[i]?.unitCost || 0))}</td>
                    <td><button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => remove(i)} aria-label="Remove"><Trash2 size={14} /></button></td>
                  </tr>
                ))}</tbody>
              </table></div>
            ) : <div className="card-body muted">No materials yet. Add from your price list or a custom line.</div>}
          </Card>
          <Card title="Labor & markup">
            <div className="grid g3">
              <Field label="Labor hours" error={errors.laborHours?.message}><input className={`input mono ${errors.laborHours ? 'invalid' : ''}`} inputMode="decimal" {...register('laborHours')} /></Field>
              <Field label="Labor rate" error={errors.laborRate?.message} hint="From the client by default"><div className="input-group"><span className="pre">$</span><input className="input has-pre has-post mono" {...register('laborRate')} /><span className="post">/hr</span></div></Field>
              <Field label="Markup" error={errors.markupPct?.message}><div className="input-group"><input className="input has-post mono" {...register('markupPct')} /><span className="post">%</span></div></Field>
            </div>
          </Card>
        </form>
        <div className="card card-pad" style={{ position: 'sticky', top: 80 }}>
          <h2>Summary</h2>
          {[['Materials', t.material], [`Labor (${+v.laborHours || 0} h × ${money(+v.laborRate || 0)})`, t.labor], ['Cost', t.cost], [`Markup (${+v.markupPct || 0}%)`, t.markup]].map(([a, b]) => <div key={a as string} className="list-row"><span className="muted">{a}</span><span className="ml-auto mono">{money(b as number)}</span></div>)}
          <div className="list-row"><b>Sell amount</b><b className="ml-auto mono" style={{ fontSize: 20 }}>{money(t.sell)}</b></div>
          <div className="stack mt16" style={{ gap: 8 }}>
            {(!existing || existing.status === 'Draft') && <button className="btn btn-primary btn-block" disabled={isSubmitting} onClick={submit(true)}>Submit for approval</button>}
            <button className="btn btn-secondary btn-block" disabled={isSubmitting} onClick={submit(false)}>{existing && existing.status !== 'Draft' ? 'Save changes' : 'Save as draft'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
