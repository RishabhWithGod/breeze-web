import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { FileSpreadsheet, Plus, Pencil, Receipt, Landmark } from 'lucide-react';
import api from '@/api';
import { useAction } from '@/api/hooks';
import { costCodeName, jobSOV, payAppMath, round2, sovFromEstimates } from '@/api/calc';
import type { Database, Job, SOVLine } from '@/api/types';
import { Badge, Card, Empty, Field, Stat } from '@/components/ui';
import { fmtDate, money, pct } from '@/lib/format';

/** Job > Billing tab: the schedule of values and the job's AIA pay applications. */
export default function JobBilling({ db, job }: { db: Database; job: Job }) {
  const nav = useNavigate();
  const [retainage, setRetainage] = useState(job.retainagePct ?? 10);
  const [editing, setEditing] = useState<SOVLine[] | null>(null);
  const setup = useAction(api.jobs.setupSOV, { success: 'Schedule of values saved' });
  const create = useAction(api.payApps.create);
  const ests = db.estimates.filter((e) => job.estimateIds.includes(e.id));
  const apps = db.payApps.filter((p) => p.jobId === job.id).sort((a, b) => b.appNo - a.appNo);

  if (job.billing !== 'payapp' || !job.sov?.length) {
    const preview = sovFromEstimates(ests);
    return (
      <Card title="Progress billing (AIA G702/G703)" sub="Bill a percentage of each line every month, hold retainage, and add change orders as new lines.">
        <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1.4fr) minmax(0,1fr)', gap: 24 }}>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>#</th><th>Description of work</th><th>Cost code</th><th className="num">Scheduled value</th></tr></thead>
              <tbody>{preview.map((l) => <tr key={l.item}><td>{l.item}</td><td>{l.description}</td><td className="muted mono">{l.costCode}</td><td className="num">{money(l.scheduledValue)}</td></tr>)}</tbody>
              <tfoot><tr><td /><td><b>Contract sum</b></td><td /><td className="num"><b>{money(preview.reduce((a, l) => a + l.scheduledValue, 0))}</b></td></tr></tfoot>
            </table>
          </div>
          <div className="stack">
            <p className="muted small">Breeze splits the estimate into one line per cost code, with mobilization and closeout carved out so you are paid for them. You can adjust any line after setup, until the first application is submitted.</p>
            <Field label="Retainage" hint="Held from each application and released at substantial completion.">
              <div className="row"><input className="input mono" style={{ width: 90 }} type="number" min={0} max={20} step={0.5} value={retainage} onChange={(e) => setRetainage(Number(e.target.value))} /><span className="muted">%</span></div>
            </Field>
            <button className="btn btn-primary" disabled={!preview.length || setup.pending} onClick={() => setup.run(job.id, retainage)}><FileSpreadsheet size={15} />Use progress billing on this job</button>
            {!preview.length && <div className="alert warn">This job has no estimate lines to build a schedule of values from.</div>}
            <Link className="btn btn-ghost" to={`/billing/new?job=${job.id}`}><Receipt size={15} />Or send a regular invoice</Link>
          </div>
        </div>
      </Card>
    );
  }

  const sov = jobSOV(db, job);
  const latest = apps[0];
  const m = latest ? payAppMath(db, job, latest) : null;
  const done = (id: string) => m?.rows.find((r) => r.line.id === id)?.completed ?? 0;
  const locked = apps.some((p) => p.status !== 'Draft');
  const draft = apps.find((p) => p.status === 'Draft');
  const original = job.sov.reduce((a, l) => a + l.scheduledValue, 0);

  const startApp = async () => {
    if (draft) return nav(`/billing/payapps/${draft.id}`);
    const p = await create.run(job.id);
    if (p) nav(`/billing/payapps/${p.id}`);
  };

  return (
    <div className="stack">
      <div className="grid g4">
        <Stat label="Contract sum to date" icon={<Landmark size={15} />} value={money(sov.reduce((a, l) => a + l.scheduledValue, 0), 0)} delta={`${money(original, 0)} original + change orders`} />
        <Stat label="Completed to date" value={money(m?.completed ?? 0, 0)} delta={m ? pct(m.contractSum ? (m.completed / m.contractSum) * 100 : 0) + ' complete' : 'No applications yet'} />
        <Stat label="Retainage held" value={money(m?.retainage ?? 0, 0)} delta={`${job.retainagePct}% of completed work`} />
        <Stat label="Balance to finish" value={money(m?.balanceToFinish ?? sov.reduce((a, l) => a + l.scheduledValue, 0), 0)} delta="Including retainage" />
      </div>

      <Card pad={false} title="Pay applications" actions={<button className="btn btn-primary btn-sm" onClick={startApp} disabled={create.pending}><Plus size={15} />{draft ? `Open ${draft.number}` : 'New pay application'}</button>}>
        {apps.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Application</th><th>Period to</th><th>Status</th><th className="num">Completed to date</th><th className="num">Retainage</th><th className="num">Payment due</th></tr></thead>
            <tbody>{apps.map((p) => {
              const x = payAppMath(db, job, p);
              return <tr key={p.id} className="click" onClick={() => nav(`/billing/payapps/${p.id}`)}>
                <td><b style={{ color: 'var(--brand)' }}>{p.number}</b><div className="muted small">Application #{p.appNo}{p.releaseRetainage ? ' · retainage release' : ''}</div></td>
                <td>{fmtDate(p.periodTo)}</td><td><Badge>{p.status}</Badge></td>
                <td className="num">{money(x.completed)}</td><td className="num">{money(x.retainage)}</td><td className="num strong">{money(x.currentDue)}</td>
              </tr>;
            })}</tbody>
          </table></div>
        ) : <Empty icon={<FileSpreadsheet />} title="No pay applications yet">Start one at the end of the billing period and enter the work completed on each line.</Empty>}
      </Card>

      <Card pad={false} title="Schedule of values" sub={locked ? 'Locked after the first submitted application. New scope comes in as change order lines.' : `Retainage ${job.retainagePct}%. Adjust lines until the first application is submitted.`}
        actions={!locked && !editing && <button className="btn btn-ghost btn-sm" onClick={() => setEditing(structuredClone(job.sov!))}><Pencil size={14} />Edit lines</button>}>
        {editing ? (
          <div className="card-body stack">
            <div className="table-wrap"><table className="table">
              <thead><tr><th style={{ width: 60 }}>#</th><th>Description of work</th><th style={{ width: 120 }}>Cost code</th><th className="num" style={{ width: 160 }}>Scheduled value</th><th /></tr></thead>
              <tbody>{editing.map((l, i) => {
                const set = (patch: Partial<SOVLine>) => setEditing(editing.map((x) => (x.id === l.id ? { ...x, ...patch } : x)));
                return <tr key={l.id}>
                  <td><input className="input input-sm" value={l.item} onChange={(e) => set({ item: e.target.value })} aria-label="Item" /></td>
                  <td><input className="input input-sm" value={l.description} onChange={(e) => set({ description: e.target.value })} aria-label="Description" /></td>
                  <td><input className="input input-sm mono" value={l.costCode} onChange={(e) => set({ costCode: e.target.value })} aria-label="Cost code" /></td>
                  <td className="num"><input className="input input-sm mono" style={{ textAlign: 'right' }} value={l.scheduledValue} onChange={(e) => set({ scheduledValue: Number(e.target.value.replace(/[^0-9.]/g, '')) || 0 })} aria-label="Scheduled value" /></td>
                  <td><button className="btn btn-ghost btn-sm" onClick={() => setEditing(editing.filter((_, j) => j !== i))} aria-label="Remove line">×</button></td>
                </tr>;
              })}</tbody>
            </table></div>
            <div className="row wrap">
              <button className="btn btn-ghost btn-sm" onClick={() => setEditing([...editing, { id: 'new-' + editing.length, item: String(editing.length + 1), description: '', costCode: '26-900', scheduledValue: 0 }])}><Plus size={14} />Add line</button>
              <span className="muted small ml-auto">Total {money(editing.reduce((a, l) => a + l.scheduledValue, 0))} · was {money(original)}{Math.abs(round2(editing.reduce((a, l) => a + l.scheduledValue, 0) - original)) > 0.004 && <b style={{ color: 'var(--warn)' }}> · the total changed</b>}</span>
              <button className="btn btn-secondary" onClick={() => setEditing(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={async () => { if (await setup.run(job.id, job.retainagePct ?? 10, editing.map((l) => (l.id.startsWith('new-') ? { item: l.item, description: l.description, costCode: l.costCode, scheduledValue: l.scheduledValue } : l)))) setEditing(null); }}>Save schedule</button>
            </div>
          </div>
        ) : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>#</th><th>Description of work</th><th className="hide-sm">Cost code</th><th className="num">Scheduled value</th><th className="num">Completed to date</th><th className="num">%</th><th className="num hide-sm">Balance</th></tr></thead>
            <tbody>{sov.map((l) => {
              const c = done(l.id);
              return <tr key={l.id}>
                <td>{l.item}</td><td>{l.description}{l.costCode === 'CO' && <Badge tone="violet">Change order</Badge>}</td>
                <td className="muted hide-sm" title={costCodeName(l.costCode)}>{l.costCode}</td>
                <td className="num">{money(l.scheduledValue)}</td><td className="num">{money(c)}</td>
                <td className="num">{l.scheduledValue ? pct((c / l.scheduledValue) * 100, 0) : '—'}</td><td className="num hide-sm">{money(l.scheduledValue - c)}</td>
              </tr>;
            })}</tbody>
          </table></div>
        )}
      </Card>
    </div>
  );
}
