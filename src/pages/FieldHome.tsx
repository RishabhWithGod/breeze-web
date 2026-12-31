import { Link, useNavigate } from 'react-router-dom';
import { Clock, ListChecks, ShieldCheck, ClipboardList, Smartphone, MapPin, FilePen } from 'lucide-react';
import { useSnapshot } from '@/api/hooks';
import { can, taskProgress, timeSplit } from '@/api/calc';
import type { Member } from '@/api/types';
import { Badge, Card, Empty, PageHeader, Progress, Spinner, Stat } from '@/components/ui';
import { addDays, fmtShort, hm, parseDate, today } from '@/lib/format';

/** The home screen for foremen, journeymen and apprentices: today's work, hours and inspections. No money. */
export default function FieldHome({ me }: { me: Member | undefined }) {
  const { data: db } = useSnapshot();
  const nav = useNavigate();
  if (!db) return <div className="page"><Spinner /></div>;
  if (!me) return <div className="page"><Empty icon={<ListChecks />} title="You're not on the team list yet">Ask the office to add you on the Team page.</Empty></div>;
  const t = today();
  const monday = addDays(t, -((parseDate(t).getDay() + 6) % 7));
  const jobs = db.jobs.filter((j) => j.memberIds.includes(me.id) && j.status !== 'Completed');
  const tasks = db.tasks.filter((x) => x.assigneeId === me.id && x.status !== 'Done').sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const week = db.timeEntries.filter((e) => e.memberId === me.id && e.date >= monday && e.status !== 'Rejected');
  const inspections = db.permits.filter((p) => jobs.some((j) => j.id === p.jobId)).flatMap((p) => p.inspections.filter((i) => i.result === 'Scheduled').map((i) => ({ ...i, job: jobs.find((j) => j.id === p.jobId)! }))).sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
  const reportsDue = me.role === 'Foreman' ? jobs.filter((j) => j.status === 'In Progress' && !db.dailyReports.some((d) => d.jobId === j.id && d.date === t)) : [];
  const tickets = db.tmTickets.filter((x) => jobs.some((j) => j.id === x.jobId)).slice(0, 4);
  const hour = new Date().getHours();
  return (
    <div className="page">
      <PageHeader title={`Good ${hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'}, ${me.name.split(' ')[0]}`} sub={`${me.role} · ${fmtShort(t)}`}
        actions={<Link className="btn btn-primary" to="/field"><Smartphone size={16} />Open Field App</Link>} />
      <div className="grid g4">
        <Stat label="My open tasks" icon={<ListChecks size={15} />} value={tasks.length} delta={tasks.filter((x) => x.dueDate < t).length ? `${tasks.filter((x) => x.dueDate < t).length} past due` : 'None past due'} tone={tasks.some((x) => x.dueDate < t) ? 'danger' : undefined} />
        <Stat label="My hours this week" icon={<Clock size={15} />} value={hm(week.reduce((a, e) => a + timeSplit(e).total, 0))} delta={`${week.filter((e) => e.status === 'Submitted').length} waiting for approval`} />
        <Stat label="Next inspection" icon={<ShieldCheck size={15} />} value={inspections[0] ? fmtShort(inspections[0].date) : '—'} delta={inspections[0] ? `${inspections[0].kind} · ${inspections[0].job.name}` : 'Nothing scheduled'} />
        <Stat label="Daily reports due" icon={<ClipboardList size={15} />} value={reportsDue.length} delta={reportsDue.map((j) => j.name).join(', ') || (me.role === 'Foreman' ? 'All filed today' : 'Filed by your foreman')} tone={reportsDue.length ? 'warn' : undefined} />
      </div>
      <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,1.4fr) minmax(0,1fr)' }}>
        <Card pad={false} title="My tasks">
          {tasks.length ? <table className="table"><tbody>{tasks.map((x) => (
            <tr key={x.id} className="click" onClick={() => nav(`/jobs/${x.jobId}?tab=tasks`)}>
              <td><b>{x.title}</b><div className="muted small">{db.jobs.find((j) => j.id === x.jobId)?.name} · {x.plannedHours}h planned</div></td>
              <td className="nowrap" style={{ color: x.dueDate < t ? 'var(--danger)' : undefined }}>Due {fmtShort(x.dueDate)}</td><td><Badge>{x.status}</Badge></td>
            </tr>
          ))}</tbody></table> : <Empty icon={<ListChecks />} title="No open tasks">Nice work.</Empty>}
        </Card>
        <div className="stack">
          <Card title="My jobs">
            {jobs.map((j) => { const p = taskProgress(db.tasks.filter((x) => x.jobId === j.id)); return (
              <Link key={j.id} to={`/jobs/${j.id}`} className="list-row" style={{ color: 'inherit', display: 'block' }}>
                <div className="row between"><b>{j.name}</b><Badge>{j.status}</Badge></div>
                <div className="muted small row" style={{ gap: 4 }}><MapPin size={12} />{j.siteAddress}</div>
                <div className="row mt8"><Progress value={p} /><span className="small mono">{p}%</span></div>
              </Link>
            ); })}
            {!jobs.length && <div className="muted small">You're not crewed on an active job.</div>}
          </Card>
          <Card title="Inspections coming up">
            {inspections.length ? inspections.map((i) => <div key={i.id} className="list-row small"><ShieldCheck size={15} className="muted" /><div><b>{i.kind}</b> · {i.job.name}{i.notes && <div className="muted">{i.notes}</div>}</div><span className="ml-auto">{fmtShort(i.date)}</span></div>) : <div className="muted small">None scheduled.</div>}
          </Card>
          <Card title="T&M tickets" actions={can(me.role, 'writeTM', db.account?.company.permissions) && <Link className="btn btn-ghost btn-sm" to="/tm/new"><FilePen size={14} />New</Link>}>
            {tickets.length ? tickets.map((x) => <Link key={x.id} to={`/tm/${x.id}`} className="list-row small" style={{ color: 'inherit' }}><b>{x.number}</b><span className="ellipsis" style={{ flex: 1, minWidth: 0 }}>{x.description}</span><Badge>{x.status}</Badge></Link>) : <div className="muted small">None on your jobs.</div>}
          </Card>
        </div>
      </div>
    </div>
  );
}
