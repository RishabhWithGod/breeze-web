import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { HardHat, Plus, FileDiff, Clock, Receipt, Pencil, MapPin, CalendarDays, Smartphone, ListChecks, DollarSign, TrendingUp, Calculator } from 'lucide-react';
import api from '@/api';
import { useAction, useSnapshot } from '@/api/hooks';
import { coTotals, explodeLines, invoiceTotals, jobFinancials, timeSplit } from '@/api/calc';
import JobBilling from './JobBilling';
import { JobCost, JobPurchasing } from './JobCost';
import JobField from './JobField';
import JobPlans from './JobPlans';
import { useRole } from '@/lib/role';
import { JOB_TYPES, type Job, type JobStatus } from '@/api/types';
import { AddressInput, Avatar, Badge, Card, Empty, Field, Modal, PageHeader, Progress, Spinner, Stat, Tabs } from '@/components/ui';
import { fmtDate, fmtShort, hm, money, num, timeAgo } from '@/lib/format';
import TaskForm from '../tasks/TaskForm';
import DocumentBrowser from '../documents/DocumentBrowser';

type Tab = 'overview' | 'tasks' | 'crew' | 'time' | 'field' | 'docs' | 'cos' | 'billing' | 'cost' | 'purchasing' | 'boq';

export default function JobDetail() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab = (raw === 'invoices' ? 'billing' : raw as Tab) ?? 'overview';
  const nav = useNavigate();
  const { field, can } = useRole();
  const { data: db } = useSnapshot();
  const [taskForm, setTaskForm] = useState<{ open: boolean; taskId?: string }>({ open: false });
  const [edit, setEdit] = useState(false);
  const update = useAction(api.jobs.update, { success: 'Job updated' });
  if (!db) return <div className="page"><Spinner /></div>;
  const job = db.jobs.find((j) => j.id === id);
  if (!job) return <div className="page"><Empty icon={<HardHat />} title="Job not found" action={<Link className="btn btn-secondary" to="/jobs">Back to jobs</Link>} /></div>;

  const f = jobFinancials(db, job);
  const project = db.projects.find((p) => p.id === job.projectId);
  const client = db.clients.find((c) => c.id === project?.clientId);
  const tasks = db.tasks.filter((t) => t.jobId === id);
  const time = db.timeEntries.filter((t) => t.jobId === id);
  const cos = db.changeOrders.filter((c) => c.jobId === id);
  const invs = db.invoices.filter((i) => i.jobId === id);
  const ests = db.estimates.filter((e) => job.estimateIds.includes(e.id));
  const member = (mid?: string | null) => db.members.find((m) => m.id === mid);
  const activity = db.activity.filter((a) => a.entity && (a.entity.id === id || tasks.some((t) => t.id === a.entity!.id) || cos.some((c) => c.id === a.entity!.id) || invs.some((i) => i.id === a.entity!.id) || time.some((t) => t.id === a.entity!.id))).slice(0, 10);
  const setTab = (t: Tab) => setParams(t === 'overview' ? {} : { tab: t }, { replace: true });

  const boq = explodeLines(ests.flatMap((e) => e.lines), db.assemblies, db.commodities);
  const payapp = job.billing === 'payapp';
  const fieldCount = db.dailyReports.filter((d) => d.jobId === id).length + db.tmTickets.filter((x) => x.jobId === id).length;

  return (
    <div className="page">
      <PageHeader crumbs={[['Jobs', '/jobs'], [job.number]]} title={job.name}
        badge={<select className="select input-sm" style={{ width: 'auto' }} value={job.status} onChange={(e) => update.run(id, { status: e.target.value as JobStatus })} aria-label="Job status">
          {['Scheduled', 'In Progress', 'On Hold', 'Completed'].map((s) => <option key={s}>{s}</option>)}
        </select>}
        sub={<span className="row wrap" style={{ gap: 14 }}>
          <span>{job.number} · {client && <Link to={`/clients/${client.id}`}>{client.name}</Link>}</span>
          <span className="row" style={{ gap: 4 }}><MapPin size={13} />{job.siteAddress}</span>
          <span className="row" style={{ gap: 4 }}><CalendarDays size={13} />{fmtDate(job.startDate)} – {fmtDate(job.endDate)}</span>
        </span>}
        actions={<>
          {field ? can('writeTM') && <Link className="btn btn-primary" to={`/tm/new?job=${id}`}><FileDiff size={15} />T&amp;M ticket</Link> : <>
          <button className="btn btn-secondary" onClick={() => setEdit(true)}><Pencil size={15} />Edit</button>
          <Link className="btn btn-secondary" to={`/change-orders/new?job=${id}`}><FileDiff size={15} />Change order</Link>
          {payapp
            ? <Link className="btn btn-primary" to={`/jobs/${id}?tab=billing`}><Receipt size={15} />Pay application</Link>
            : <Link className="btn btn-primary" to={`/billing/new?job=${id}`}><Receipt size={15} />Invoice</Link>}
          </>}
        </>} />

      <Tabs value={tab} onChange={setTab} tabs={([
        { key: 'overview', label: 'Overview' }, { key: 'tasks', label: 'Tasks', count: tasks.length }, { key: 'crew', label: 'Crew', count: job.memberIds.length },
        { key: 'time', label: 'Time', count: time.length }, { key: 'field', label: 'Field', count: fieldCount }, { key: 'docs', label: 'Documents' }, { key: 'cos', label: 'Change orders', count: cos.length },
        { key: 'billing', label: 'Billing' }, { key: 'cost', label: 'Job cost' }, { key: 'purchasing', label: 'Purchasing', count: db.purchaseOrders.filter((p) => p.jobId === id).length },
        { key: 'boq', label: 'Bill of quantities', count: boq.length },
      ] as { key: Tab; label: string; count?: number }[]).filter((x) => !field || !['cos', 'billing', 'cost', 'purchasing'].includes(x.key))} />

      {tab === 'overview' && <>
        {!field && <div className="blueprint kpi-band grid g4">
          <Stat label="Job value" icon={<DollarSign size={15} />} value={money(f.value, 0)} delta={f.approvedCOs ? `incl. ${money(f.approvedCOs, 0)} in change orders` : `${ests.map((e) => e.number).join(', ') || 'No estimate'}`} />
          <Stat label="Billed to date" icon={<Receipt size={15} />} value={money(f.billed, 0)} delta={`${f.value ? ((f.billed / f.value) * 100).toFixed(1) : 0}% of value · ${money(f.paid, 0)} paid`} />
          <Stat label="Cost to date" icon={<Calculator size={15} />} value={money(f.actualCost, 0)} delta={`of ${money(f.estimatedCost, 0)} budget · ${money(f.committed, 0)} committed`} />
          <Stat label="Projected margin" icon={<TrendingUp size={15} />} value={`${f.projectedMarginPct.toFixed(1)}%`} delta={`${money(f.projectedMargin, 0)} · bid at ${f.marginPct.toFixed(1)}%`} tone={f.projectedMarginPct < f.marginPct - 2 ? 'danger' : undefined} />
        </div>}
        <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,1.5fr) minmax(0,1fr)' }}>
          <div className="stack">
            <Card title="Progress">
              <div className="row"><Progress value={f.progress} size="lg" tone={f.progress === 100 ? 'ok' : undefined} /><b className="mono">{f.progress}%</b></div>
              <div className="grid g3 mt16">
                <div><div className="muted small">Tasks done</div><b>{tasks.filter((t) => t.status === 'Done').length} / {tasks.length}</b></div>
                <div><div className="muted small">Approved hours</div><b>{num(f.approvedHours, 1)} / {num(f.plannedHours)} planned</b></div>
                <div><div className="muted small">Days left</div><b>{Math.max(0, Math.ceil((new Date(job.endDate).getTime() - Date.now()) / 864e5))}</b></div>
              </div>
              {f.plannedHours > 0 && f.approvedHours > f.plannedHours * (f.progress / 100) * 1.15 && f.progress < 100 && (
                <div className="alert warn mt16">Hours are running ahead of progress. {num(f.approvedHours, 1)} hours used for {f.progress}% complete.</div>
              )}
            </Card>
            <Card title="Tasks" pad={false} actions={<button className="btn btn-ghost btn-sm" onClick={() => setTaskForm({ open: true })}><Plus size={15} />Add</button>}>
              <TaskTable tasks={tasks} member={member} onOpen={(tid) => setTaskForm({ open: true, taskId: tid })} />
            </Card>
          </div>
          <div className="stack">
            <Card title="Quick actions">
              <div className="grid g2" style={{ gap: 8 }}>
                {can('manageTasks') && <button className="btn btn-secondary" onClick={() => setTaskForm({ open: true })}><ListChecks size={15} />Add task</button>}
                <Link className="btn btn-secondary" to={`/time?new=1&job=${id}`}><Clock size={15} />Log time</Link>
                {field ? can('writeTM') && <Link className="btn btn-secondary" to={`/tm/new?job=${id}`}><FileDiff size={15} />T&amp;M ticket</Link> : <Link className="btn btn-secondary" to={`/change-orders/new?job=${id}`}><FileDiff size={15} />Change order</Link>}
                <Link className="btn btn-secondary" to={`/field?job=${id}`}><Smartphone size={15} />Field App</Link>
              </div>
            </Card>
            <Card title="Crew on this job">
              {job.memberIds.map((mid) => { const m = member(mid); return m && <div className="list-row" key={mid}><Avatar name={m.name} /><div><b>{m.name}</b><div className="muted small">{m.role}</div></div></div>; })}
            </Card>
            <Card title="Activity">
              {activity.length ? <div className="timeline">{activity.map((a) => <div className="item" key={a.id}><span className="dot" /><div><div>{a.text}</div><div className="meta">{a.by} · {timeAgo(a.at)}</div></div></div>)}</div> : <div className="muted">No activity yet.</div>}
            </Card>
          </div>
        </div>
      </>}

      {tab === 'tasks' && (
        <Card pad={false} title="Tasks" actions={can('manageTasks') && <button className="btn btn-primary btn-sm" onClick={() => setTaskForm({ open: true })}><Plus size={15} />Add task</button>}>
          <TaskTable tasks={tasks} member={member} onOpen={(tid) => setTaskForm({ open: true, taskId: tid })} />
        </Card>
      )}

      {tab === 'crew' && (
        <Card pad={false} title="Crew" sub="Change the crew from Edit.">
          <table className="table"><thead><tr><th>Name</th><th>Role</th><th className="num">Open tasks</th><th className="num">Approved hours</th></tr></thead><tbody>
            {job.memberIds.map((mid) => {
              const m = member(mid);
              if (!m) return null;
              const mins = time.filter((t) => t.memberId === mid && t.status === 'Approved').reduce((a, t) => a + timeSplit(t).total, 0);
              return <tr key={mid}><td><div className="row"><Avatar name={m.name} /><b>{m.name}</b></div></td><td>{m.role}</td><td className="num">{tasks.filter((t) => t.assigneeId === mid && t.status !== 'Done').length}</td><td className="num">{hm(mins)}</td></tr>;
            })}
          </tbody></table>
        </Card>
      )}

      {tab === 'time' && (
        <Card pad={false} title="Time on this job" actions={<Link className="btn btn-primary btn-sm" to={`/time?new=1&job=${id}`}><Plus size={15} />Log time</Link>}>
          {time.length ? <table className="table"><thead><tr><th>#</th><th>Date</th><th>Who</th><th>Task</th><th className="num">Hours</th><th>Status</th></tr></thead><tbody>
            {time.map((t) => <tr key={t.id} className="click" onClick={() => nav(`/time/${t.id}`)}><td>{t.number}</td><td>{fmtShort(t.date)}</td><td>{member(t.memberId)?.name}</td><td>{db.tasks.find((x) => x.id === t.taskId)?.title ?? '—'}</td><td className="num">{hm(timeSplit(t).total)}</td><td><Badge>{t.status}</Badge></td></tr>)}
          </tbody></table> : <Empty icon={<Clock />} title="No time logged yet" />}
        </Card>
      )}

      {tab === 'cos' && (
        <Card pad={false} title="Change orders" actions={<Link className="btn btn-primary btn-sm" to={`/change-orders/new?job=${id}`}><Plus size={15} />New</Link>}>
          {cos.length ? <table className="table"><thead><tr><th>Number</th><th>Title</th><th>Status</th><th className="num">Sell</th></tr></thead><tbody>
            {cos.map((c) => <tr key={c.id} className="click" onClick={() => nav(`/change-orders/${c.id}`)}><td><b>{c.number}</b></td><td>{c.title}</td><td><Badge>{c.status}</Badge></td><td className="num">{money(coTotals(c).sell)}</td></tr>)}
          </tbody></table> : <Empty icon={<FileDiff />} title="No change orders" action={<Link className="btn btn-primary" to={`/change-orders/new?job=${id}`}>Create change order</Link>}>Capture extra work after the job starts so it gets approved and billed.</Empty>}
        </Card>
      )}

      {tab === 'field' && <JobField db={db} job={job} />}
      {tab === 'docs' && <JobPlans db={db} job={job} />}
      {tab === 'docs' && <DocumentBrowser jobId={job.id} title="Job documents" sub="Drawings, permits, submittals and site photos for this job. Mark a file office only to keep it from the field crew." />}
      {tab === 'cost' && <JobCost db={db} job={job} />}
      {tab === 'purchasing' && <JobPurchasing db={db} job={job} />}
      {tab === 'billing' && <JobBilling db={db} job={job} />}
      {tab === 'billing' && (invs.length > 0 || !payapp) && (
        <div className="mt16"><Card pad={false} title="Invoices" actions={<Link className="btn btn-secondary btn-sm" to={`/billing/new?job=${id}`}><Plus size={15} />New invoice</Link>}>
          {invs.length ? <table className="table"><thead><tr><th>Invoice</th><th>Issued</th><th>Due</th><th>Status</th><th className="num">Amount</th></tr></thead><tbody>
            {invs.map((i) => <tr key={i.id} className="click" onClick={() => nav(`/billing/${i.id}`)}><td><b>{i.number}</b></td><td>{fmtShort(i.issueDate)}</td><td>{fmtShort(i.dueDate)}</td><td><Badge>{i.status}</Badge></td><td className="num">{money(invoiceTotals(i).total)}</td></tr>)}
          </tbody></table> : <Empty icon={<Receipt />} title="Nothing billed yet" />}
        </Card></div>
      )}

      {tab === 'boq' && (
        <Card pad={false} title="Bill of quantities" sub={`Material on this job from ${ests.map((e) => e.number).join(', ')}, with assemblies broken into their parts`}>
          <table className="table"><thead><tr><th>Item</th><th>Section</th><th className="num">Quantity</th></tr></thead><tbody>
            {boq.map((b) => <tr key={b.description + b.unit}><td>{b.description}</td><td className="muted">{b.section}</td><td className="num">{num(b.qty, b.qty % 1 ? 2 : 0)} {b.unit}</td></tr>)}
          </tbody></table>
        </Card>
      )}

      <TaskForm open={taskForm.open} onClose={() => setTaskForm({ open: false })} jobId={id} task={tasks.find((t) => t.id === taskForm.taskId)} />
      <EditJob open={edit} onClose={() => setEdit(false)} job={job} />
    </div>
  );
}

function TaskTable({ tasks, member, onOpen }: { tasks: import('@/api/types').Task[]; member: (id?: string | null) => { name: string } | undefined; onOpen: (id: string) => void }) {
  if (!tasks.length) return <Empty icon={<ListChecks />} title="No tasks yet">Break the job into tasks for the crew.</Empty>;
  return (
    <div className="table-wrap"><table className="table">
      <thead><tr><th>Task</th><th>Assigned</th><th>Due</th><th className="num hide-sm">Planned</th><th>Status</th></tr></thead>
      <tbody>{tasks.map((t) => (
        <tr key={t.id} className="click" onClick={() => onOpen(t.id)}>
          <td><b>{t.title}</b>{t.checklist.length > 0 && <div className="muted small">{t.checklist.filter((c) => c.done).length}/{t.checklist.length} steps</div>}</td>
          <td>{member(t.assigneeId)?.name ?? <span className="muted">Unassigned</span>}</td>
          <td className="nowrap">{fmtShort(t.dueDate)}</td>
          <td className="num hide-sm">{t.plannedHours}h</td>
          <td><Badge>{t.status}</Badge></td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

function EditJob({ open, onClose, job }: { open: boolean; onClose: () => void; job: Job }) {
  const { data: db } = useSnapshot();
  const update = useAction(api.jobs.update, { success: 'Job updated' });
  const { register, handleSubmit, reset, watch, setValue, formState: { errors } } = useForm<Job>();
  useEffect(() => { if (open) reset(job); }, [open, job, reset]);
  const members = watch('memberIds') ?? [];
  const [locating, setLocating] = useState(false);
  const [locErr, setLocErr] = useState('');
  const useHere = () => {
    if (!navigator.geolocation) { setLocErr('This browser cannot share its location.'); return; }
    setLocating(true); setLocErr('');
    navigator.geolocation.getCurrentPosition(
      (p) => { setValue('geofence.lat', +p.coords.latitude.toFixed(6)); setValue('geofence.lng', +p.coords.longitude.toFixed(6)); setLocating(false); },
      () => { setLocErr('Location was blocked or unavailable. Allow location for this site, or type the coordinates.'); setLocating(false); },
      { enableHighAccuracy: true, timeout: 15000 },
    );
  };
  const submit = async (v: Job) => {
    if (v.endDate < v.startDate) return;
    const geofence = { lat: Number(v.geofence.lat), lng: Number(v.geofence.lng), radiusFt: Number(v.geofence.radiusFt) };
    if (await update.run(job.id, { name: v.name, siteAddress: v.siteAddress, startDate: v.startDate, endDate: v.endDate, description: v.description, memberIds: v.memberIds, type: v.type, geofence })) onClose();
  };
  const endErr = watch('endDate') < watch('startDate') ? 'End date must be after the start date' : errors.endDate?.message;
  return (
    <Modal open={open} onClose={onClose} title="Edit job" size="wide" footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={handleSubmit(submit)}>Save</button></>}>
      <div className="stack">
        <div className="grid g2">
          <Field label="Job name" error={errors.name?.message}><input className="input" {...register('name', { required: 'Enter a name' })} /></Field>
          <Field label="Site address"><AddressInput className="input" {...register('siteAddress', { required: true })} /></Field>
          <Field label="Start date"><input type="date" className="input" {...register('startDate', { required: true })} /></Field>
          <Field label="End date" error={endErr}><input type="date" className={`input ${endErr ? 'invalid' : ''}`} {...register('endDate', { required: true })} /></Field>
        </div>
        <Field label="Check-in fence" hint="Crew can check in from the Field App inside this circle. Paste the site's coordinates from a map app, or use this computer's location when you're on site. A foreman can also set it from the Field App.">
          <div className="grid g3" style={{ gap: 8 }}>
            <input className="input" type="number" step="any" aria-label="Latitude" placeholder="Latitude" {...register('geofence.lat', { required: true, min: -90, max: 90 })} />
            <input className="input" type="number" step="any" aria-label="Longitude" placeholder="Longitude" {...register('geofence.lng', { required: true, min: -180, max: 180 })} />
            <select className="select" aria-label="Radius" {...register('geofence.radiusFt')}>{[...new Set([250, 500, 1000, 2640, job.geofence.radiusFt])].sort((a, b) => a - b).map((r) => <option key={r} value={r}>{r === 2640 ? 'Half a mile' : `${r} ft`}</option>)}</select>
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={useHere} disabled={locating}>{locating ? 'Finding you…' : 'Use this computer’s location'}</button>
            {locErr ? <span className="small" style={{ color: 'var(--danger)' }}>{locErr}</span> : null}
          </div>
        </Field>
        <Field label="Job type"><select className="select" {...register('type')}>{JOB_TYPES.map((t) => <option key={t}>{t}</option>)}</select></Field>
        <Field label="Crew">
          <div className="grid g3" style={{ gap: 8 }}>
            {db?.members.filter((m) => m.role !== 'Owner').map((m) => {
              const on = members.includes(m.id);
              return <label key={m.id} className={`radio-card ${on ? 'on' : ''}`} style={{ padding: '8px 10px', alignItems: 'center' }}>
                <input type="checkbox" checked={on} onChange={() => setValue('memberIds', on ? members.filter((x) => x !== m.id) : [...members, m.id])} /><Avatar name={m.name} /><div className="small"><b>{m.name}</b><div className="muted">{m.role}</div></div>
              </label>;
            })}
          </div>
        </Field>
        <Field label="Description"><textarea className="textarea" {...register('description')} /></Field>
      </div>
    </Modal>
  );
}
