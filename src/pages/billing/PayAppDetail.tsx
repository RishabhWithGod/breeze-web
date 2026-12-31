import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { DollarSign, FileSpreadsheet, Mail, Printer, Send, Trash2, Undo2, Save } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useSnapshot } from '@/api/hooks';
import { payAppMath, round2 } from '@/api/calc';
import type { PayAppLine } from '@/api/types';
import { Badge, Empty, PageHeader, Spinner, useConfirm } from '@/components/ui';
import { fmtAddress, fmtDate, fmtDateTime, money } from '@/lib/format';
import SendDialog from './SendDialog';

/** One AIA-style pay application: the G702 summary on top, the G703 continuation sheet below. */
export default function PayAppDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const confirm = useConfirm();
  const { data: db } = useSnapshot();
  const { data: account } = useAccount();
  const save = useAction(api.payApps.update, { success: 'Draft saved' });
  const status = useAction(api.payApps.setStatus, { success: (p) => `${p.number}: ${p.status.toLowerCase()}` });
  const remove = useAction(api.payApps.remove, { success: 'Draft deleted' });
  const app = db?.payApps.find((p) => p.id === id);
  const [lines, setLines] = useState<PayAppLine[] | null>(null);
  const [release, setRelease] = useState(false);
  const [sending, setSending] = useState(false);
  useEffect(() => { if (app) { setLines(app.lines); setRelease(app.releaseRetainage); } }, [app?.id, app?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const job = db?.jobs.find((j) => j.id === app?.jobId);
  const draft = app?.status === 'Draft';
  const working = useMemo(() => (app && lines ? { ...app, lines, releaseRetainage: release } : app), [app, lines, release]);
  if (!db || !account) return <div className="page"><Spinner /></div>;
  if (!app || !job || !working) return <div className="page"><Empty icon={<FileSpreadsheet />} title="Pay application not found" action={<Link className="btn btn-secondary" to="/billing">Back to billing</Link>} /></div>;

  const m = payAppMath(db, job, working);
  const client = db.clients.find((c) => c.id === app.clientId);
  const project = db.projects.find((p) => p.id === job.projectId);
  const dirty = draft && (JSON.stringify(lines) !== JSON.stringify(app.lines) || release !== app.releaseRetainage);
  const co = account.company;

  const setThis = (sovId: string, v: number) => setLines((ls) => [...(ls ?? []).filter((l) => l.sovId !== sovId), { sovId, thisPeriod: round2(v) }]);
  const persist = () => save.run(app.id, { lines: lines ?? [], releaseRetainage: release });
  const submit = async () => {
    if (dirty && !(await persist())) return;
    if (await confirm({ title: `Submit ${app.number}?`, body: `${money(m.currentDue)} will be requested from ${client?.name}. The application is locked once submitted, and we'll email it to them next.`, confirmLabel: 'Continue' })) setSending(true);
  };
  const over = m.rows.filter((r) => r.completed > r.line.scheduledValue + 0.005);

  return (
    <div className="page" style={{ maxWidth: 1180 }}>
      <PageHeader crumbs={[['Billing', '/billing?view=payapps'], [job.name, `/jobs/${job.id}?tab=billing`], [app.number]]} title={`Pay application #${app.appNo}`} badge={<Badge>{app.status}</Badge>}
        sub={`${job.number} ${job.name} · period to ${fmtDate(app.periodTo)}`}
        actions={<>
          {draft && <button className="btn btn-secondary" disabled={!dirty || save.pending} onClick={persist}><Save size={15} />Save draft</button>}
          {draft && <button className="btn btn-primary" onClick={submit} disabled={over.length > 0}><Send size={15} />Submit to {client?.name ?? 'client'}</button>}
          {app.status === 'Submitted' && <button className="btn btn-success" onClick={() => status.run(app.id, 'Paid')}><DollarSign size={15} />Record payment</button>}
          {app.status === 'Submitted' && <button className="btn btn-secondary" onClick={() => status.run(app.id, 'Draft')}><Undo2 size={15} />Reopen</button>}
          {draft && <button className="btn btn-ghost" aria-label="Delete draft" onClick={async () => { if (await confirm({ title: `Delete ${app.number}?`, confirmLabel: 'Delete', danger: true })) { if (await remove.run(app.id)) nav(`/jobs/${job.id}?tab=billing`); } }}><Trash2 size={15} /></button>}
          {app.status === 'Submitted' && <button className="btn btn-secondary" onClick={() => setSending(true)}><Mail size={15} />Email again</button>}
          <button className="btn btn-secondary" onClick={() => window.print()}><Printer size={15} />Print / PDF</button>
        </>} />
      {sending && <SendDialog what="pay application" number={app.number} defaultTo={client?.email ?? ''} clientName={client?.name} onClose={() => setSending(false)}
        send={(to, message) => api.payApps.send(app.id, to, message)}
        skip={draft ? { label: 'Submit, no email', run: () => status.run(app.id, 'Submitted') } : undefined} />}

      {over.length > 0 && <div className="alert danger mb16">{over.map((r) => r.line.description).join(', ')}: billed past 100% of the scheduled value.</div>}

      <div className="card payapp" style={{ padding: 32 }}>
        <div className="row between wrap" style={{ alignItems: 'flex-start', gap: 16 }}>
          <div>
            <div className="pa-form">Application and certificate for payment</div>
            <h2 style={{ fontSize: 20, marginTop: 4 }}>{co.name}</h2>
            <div className="muted small">{[fmtAddress(co), co.licenseNo ? `License ${co.licenseNo}` : ''].filter(Boolean).join(' · ')}</div>
          </div>
          <div className="pa-meta">
            <div><span>Application no.</span><b>{app.appNo}</b></div>
            <div><span>Period to</span><b>{fmtDate(app.periodTo)}</b></div>
            <div><span>Issued</span><b>{fmtDate(app.issueDate)}</b></div>
            <div><span>Contract for</span><b>{project?.name}</b></div>
          </div>
        </div>
        <div className="grid g2 mt16">
          <div><div className="muted small">To owner / contractor</div><b>{client?.name}</b><div className="small">{client?.contactName} · {client?.address}</div></div>
          <div><div className="muted small">Project</div><b>{job.name}</b><div className="small">{job.siteAddress}</div></div>
        </div>

        <div className="grid mt24" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 24 }}>
          <div className="g702">
            {([
              ['1', 'Original contract sum', m.original],
              ['2', 'Net change by change orders', m.changeOrders],
              ['3', 'Contract sum to date (1 + 2)', m.contractSum],
              ['4', 'Total completed to date', m.completed],
              ['5', `Retainage (${release ? 'released' : `${app.retainagePct}% of completed work`})`, m.retainage],
              ['6', 'Total earned less retainage (4 − 5)', m.earnedLessRetainage],
              ['7', 'Less previous certificates for payment', m.previousCertificates],
              ['8', 'Current payment due (6 − 7)', m.currentDue],
              ['9', 'Balance to finish, including retainage (3 − 6)', m.balanceToFinish],
            ] as const).map(([n, label, v]) => (
              <div key={n} className={`g702-row ${n === '8' ? 'due' : ''}`}><span className="n">{n}</span><span>{label}</span><b className="mono">{money(v)}</b></div>
            ))}
          </div>
          <div className="stack">
            {draft ? (
              <label className="radio-card" style={{ alignItems: 'flex-start' }}>
                <input type="checkbox" checked={release} onChange={(e) => setRelease(e.target.checked)} />
                <div><b>Release retainage on this application</b><div className="muted small">Use on the final application at substantial completion. Retainage drops to zero and the held amount is billed.</div></div>
              </label>
            ) : null}
            <div className="small muted">
              <b>Contractor's certification.</b> The undersigned certifies that, to the best of the contractor's knowledge, the work covered by this application has been completed in accordance with the contract documents, and that amounts previously billed have been paid to subcontractors and suppliers.
            </div>
            <div className="pa-sign"><span>{account.user.name}, {account.user.title}</span><span>{fmtDate(app.status === 'Draft' ? null : app.issueDate)}</span></div>
            {app.history.length > 0 && <div className="timeline no-print">{app.history.slice(0, 5).map((h, i) => <div className="item" key={i}><span className="dot" /><div><div>{h.text}</div><div className="meta">{h.by} · {fmtDateTime(h.at)}</div></div></div>)}</div>}
          </div>
        </div>

        <h3 className="mt24" style={{ fontSize: 14 }}>Continuation sheet</h3>
        <div className="table-wrap mt8"><table className="table g703">
          <thead><tr>
            <th>Item</th><th>Description of work</th><th className="num">Scheduled value</th><th className="num">From previous</th>
            <th className="num">This period</th><th className="num">Completed to date</th><th className="num">%</th><th className="num">Balance to finish</th><th className="num">Retainage</th>
          </tr></thead>
          <tbody>{m.rows.map((r) => (
            <tr key={r.line.id} className={r.completed > r.line.scheduledValue + 0.005 ? 'row-error' : ''}>
              <td>{r.line.item}</td>
              <td>{r.line.description}</td>
              <td className="num">{money(r.line.scheduledValue)}</td>
              <td className="num">{money(r.previous)}</td>
              <td className="num">{draft
                ? <input className="input input-sm mono" style={{ width: 120, textAlign: 'right' }} value={r.thisPeriod || ''} placeholder="0.00" aria-label={`This period for ${r.line.description}`}
                    onChange={(e) => setThis(r.line.id, Number(e.target.value.replace(/[^0-9.-]/g, '')) || 0)} />
                : money(r.thisPeriod)}</td>
              <td className="num">{money(r.completed)}</td>
              <td className="num">{draft
                ? <input className="input input-sm mono" style={{ width: 70, textAlign: 'right' }} value={r.line.scheduledValue ? Math.round(r.pct * 10) / 10 : 0} aria-label={`Percent complete for ${r.line.description}`}
                    onChange={(e) => { const p = Math.min(100, Math.max(0, Number(e.target.value) || 0)); setThis(r.line.id, r.line.scheduledValue * p / 100 - r.previous); }} />
                : `${r.pct.toFixed(0)}%`}</td>
              <td className="num">{money(r.balance)}</td>
              <td className="num">{money(r.retainage)}</td>
            </tr>
          ))}</tbody>
          <tfoot><tr>
            <td /><td><b>Totals</b></td><td className="num"><b>{money(m.contractSum)}</b></td><td className="num">{money(m.rows.reduce((a, r) => a + r.previous, 0))}</td>
            <td className="num"><b>{money(m.rows.reduce((a, r) => a + r.thisPeriod, 0))}</b></td><td className="num"><b>{money(m.completed)}</b></td>
            <td className="num">{m.contractSum ? ((m.completed / m.contractSum) * 100).toFixed(0) : 0}%</td><td className="num">{money(m.contractSum - m.completed)}</td><td className="num">{money(m.retainage)}</td>
          </tr></tfoot>
        </table></div>
        {draft && <p className="muted small mt8 no-print">Type the amount for this period, or the percent complete to date and Breeze works out the amount.</p>}
      </div>
    </div>
  );
}
