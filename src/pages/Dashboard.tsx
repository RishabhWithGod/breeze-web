import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, Clock, FileDiff, ScanLine, Receipt, HardHat, Calculator, UserPlus, ArrowRight, CalendarClock } from 'lucide-react';
import { useAccount, useSnapshot } from '@/api/hooks';
import { estimateTotals, invoiceTotals, isOverdue, jobFinancials, daySplits, timeSplit } from '@/api/calc';
import { Avatar, Badge, Card, Empty, Progress, Spinner } from '@/components/ui';
import { addDays, fmtDate, fmtShort, hm, money, parseDate, timeAgo, today } from '@/lib/format';
import { useRole } from '@/lib/role';
import FieldHome from './FieldHome';

export default function Dashboard() {
  const { field, me } = useRole();
  return field ? <FieldHome me={me} /> : <OfficeDashboard />;
}

function OfficeDashboard() {
  const { data: db } = useSnapshot();
  const { data: account } = useAccount();
  const nav = useNavigate();
  if (!db || !account) return <div className="page"><Spinner /></div>;
  const t = today();

  const activeJobs = db.jobs.filter((j) => j.status === 'In Progress' || j.status === 'Scheduled');
  const fin = new Map(db.jobs.map((j) => [j.id, jobFinancials(db, j)]));
  const activeValue = activeJobs.reduce((a, j) => a + fin.get(j.id)!.value, 0);
  const pipeline = db.estimates.filter((e) => !e.jobId && (e.status === 'Draft' || e.status === 'Sent'));
  const outstanding = db.invoices.filter((i) => i.status === 'Sent');
  const overdue = outstanding.filter((i) => isOverdue(i, t));

  // Week starting Monday
  const d = parseDate(t);
  const monday = addDays(t, -((d.getDay() + 6) % 7));
  const week = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const weekEntries = db.timeEntries.filter((e) => e.date >= monday && e.date <= week[6] && e.status !== 'Rejected');
  const weekMin = weekEntries.reduce((a, e) => a + timeSplit(e).total, 0);
  const splits = daySplits(db.timeEntries); // overtime over each person's whole day, across jobs
  const weekOT = weekEntries.reduce((a, e) => a + (splits.get(e.id) ?? timeSplit(e)).overtime, 0);
  const last7 = Array.from({ length: 7 }, (_, i) => addDays(t, i - 6));
  const perDay = last7.map((day) => {
    const es = db.timeEntries.filter((e) => e.date === day && e.status !== 'Rejected');
    return { day, reg: es.reduce((a, e) => a + (splits.get(e.id) ?? timeSplit(e)).regular, 0) / 60, ot: es.reduce((a, e) => a + (splits.get(e.id) ?? timeSplit(e)).overtime, 0) / 60 };
  });
  const maxH = Math.max(8, ...perDay.map((p) => p.reg + p.ot));

  const pendingTime = db.timeEntries.filter((e) => e.status === 'Submitted');
  const pendingCO = db.changeOrders.filter((c) => c.status === 'Submitted');
  const reviewTO = db.takeoffs.filter((x) => x.status === 'Ready for review');
  const analyzing = db.takeoffs.filter((x) => x.status === 'Analyzing');
  const overdueTasks = db.tasks.filter((x) => x.status !== 'Done' && x.dueDate < t);
  const invited = db.members.filter((m) => m.status === 'Invited');
  const coReadyToBill = db.changeOrders.filter((c) => c.status === 'Approved' && !c.invoiceId && db.jobs.find((j) => j.id === c.jobId)?.billing !== 'payapp');

  const attention = [
    pendingTime.length && { icon: <Clock size={17} />, tone: 'warn', text: `${pendingTime.length} time entr${pendingTime.length === 1 ? 'y' : 'ies'} waiting for approval`, sub: `${hm(pendingTime.reduce((a, e) => a + timeSplit(e).total, 0))} total`, to: '/time?status=Submitted' },
    pendingCO.length && { icon: <FileDiff size={17} />, tone: 'warn', text: `${pendingCO.length} change order${pendingCO.length === 1 ? '' : 's'} waiting for client approval`, sub: pendingCO.map((c) => c.number).join(', '), to: pendingCO.length === 1 ? `/change-orders/${pendingCO[0].id}` : '/change-orders' },
    reviewTO.length && { icon: <ScanLine size={17} />, tone: 'violet', text: `${reviewTO.length} AI takeoff${reviewTO.length === 1 ? '' : 's'} ready for review`, sub: reviewTO.map((x) => x.fileName).join(', '), to: `/takeoffs/${reviewTO[0].id}` },
    coReadyToBill.length && { icon: <Receipt size={17} />, tone: 'info', text: `${coReadyToBill.length} approved change order${coReadyToBill.length === 1 ? '' : 's'} not invoiced yet`, sub: coReadyToBill.map((c) => c.number).join(', '), to: `/billing/new?co=${coReadyToBill[0].id}` },
    overdue.length && { icon: <AlertTriangle size={17} />, tone: 'danger', text: `${overdue.length} overdue invoice${overdue.length === 1 ? '' : 's'}`, sub: money(overdue.reduce((a, i) => a + invoiceTotals(i).total, 0)), to: '/billing?status=Overdue' },
    overdueTasks.length && { icon: <CalendarClock size={17} />, tone: 'danger', text: `${overdueTasks.length} task${overdueTasks.length === 1 ? '' : 's'} past due`, sub: overdueTasks.map((x) => x.title).slice(0, 2).join(', '), to: '/tasks' },
    invited.length && { icon: <UserPlus size={17} />, tone: 'gray', text: `${invited.length} invitation${invited.length === 1 ? '' : 's'} not accepted yet`, sub: invited.map((m) => m.name).join(', '), to: '/team' },
  ].filter(Boolean) as { icon: JSX.Element; tone: string; text: string; sub: string; to: string }[];

  const todays = db.tasks.filter((x) => x.status !== 'Done' && x.startDate <= t && x.dueDate >= t);
  const hour = new Date().getHours();

  return (
    <div className="page">
      <section className="blueprint dash-hero">
        <span className="bp-corner tl" /><span className="bp-corner br" />
        <div style={{ minWidth: 0 }}>
          <span className="eyebrow">{fmtDate(t, { weekday: 'long', month: 'long', day: 'numeric' })} · {account.company.name}</span>
          <h1>Good {hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'}, {account.user.name.split(' ')[0]}.</h1>
          <p>{attention.length ? `${attention.length} thing${attention.length === 1 ? ' needs' : 's need'} you today${reviewTO.length ? `, including ${reviewTO.length} AI takeoff${reviewTO.length === 1 ? '' : 's'} ready for review` : ''}.` : "You're all caught up. Nothing is waiting on you."}</p>
          <div className="actions">
            {reviewTO.length > 0 && <Link className="btn btn-primary btn-lg" to={`/takeoffs/${reviewTO[0].id}`}><ScanLine size={17} />Review {reviewTO[0].fileName.length > 26 ? 'takeoff' : reviewTO[0].fileName}</Link>}
            <Link className={`btn ${reviewTO.length ? 'btn-secondary' : 'btn-primary'} btn-lg`} to="/takeoffs?new=1"><ScanLine size={17} />New takeoff</Link>
            <Link className="btn btn-secondary btn-lg" to="/jobs/new"><HardHat size={17} />New job</Link>
          </div>
        </div>
        <div className="kpis">
          <div className="kpi"><div className="l"><HardHat size={13} />Active jobs</div><div className="v">{activeJobs.length}</div><div className="d">{money(activeValue, 0)} contract value</div></div>
          <div className="kpi"><div className="l"><Calculator size={13} />Open estimates</div><div className="v">{money(pipeline.reduce((a, e) => a + estimateTotals(e).total, 0), 0)}</div><div className="d">{pipeline.length} not yet won</div></div>
          <div className="kpi"><div className="l"><Receipt size={13} />Outstanding</div><div className="v">{money(outstanding.reduce((a, i) => a + invoiceTotals(i).total, 0), 0)}</div><div className="d" style={overdue.length ? { color: '#fca5a5' } : undefined}>{overdue.length ? `${overdue.length} overdue` : 'Nothing overdue'}</div></div>
          <div className="kpi"><div className="l"><Clock size={13} />Hours since Monday</div><div className="v">{hm(weekMin)}</div><div className="d">{hm(weekOT)} overtime · {pendingTime.length} to approve</div></div>
        </div>
      </section>

      <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,1.6fr) minmax(0,1fr)' }}>
        <Card title="Jobs at a glance" actions={<Link to="/jobs" className="btn btn-ghost btn-sm">All jobs<ArrowRight size={14} /></Link>} pad={false}>
          {db.jobs.length ? (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Job</th><th>Status</th><th style={{ width: 160 }}>Progress</th><th className="num">Value</th><th className="num">Margin</th><th>Ends</th></tr></thead>
                <tbody>
                  {db.jobs.filter((j) => j.status !== 'Completed').concat(db.jobs.filter((j) => j.status === 'Completed')).slice(0, 6).map((j) => {
                    const f = fin.get(j.id)!;
                    const c = db.clients.find((x) => x.id === db.projects.find((p) => p.id === j.projectId)?.clientId);
                    return (
                      <tr key={j.id} className="click" onClick={() => nav(`/jobs/${j.id}`)}>
                        <td><b>{j.name}</b><div className="muted small">{j.number} · {c?.name}</div></td>
                        <td><Badge>{j.status}</Badge></td>
                        <td><div className="row"><Progress value={f.progress} tone={f.progress === 100 ? 'ok' : undefined} /><span className="small mono">{f.progress}%</span></div></td>
                        <td className="num">{money(f.value, 0)}</td>
                        <td className="num">{f.marginPct.toFixed(1)}%</td>
                        <td className="nowrap">{fmtShort(j.endDate)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : <Empty icon={<HardHat />} title="No jobs yet" action={<Link className="btn btn-primary" to="/jobs/new">Create a job</Link>}>Turn an approved estimate into a job to schedule crews and track progress.</Empty>}
        </Card>

        <Card title="Needs your attention" sub={attention.length ? `${attention.length} item${attention.length === 1 ? '' : 's'}` : undefined}>
          {attention.length ? attention.map((a, i) => (
            <Link key={i} to={a.to} className="list-row" style={{ color: 'inherit', textDecoration: 'none' }}>
              <span className={`badge plain b-${a.tone}`} style={{ width: 32, height: 32, justifyContent: 'center', padding: 0 }}>{a.icon}</span>
              <div style={{ minWidth: 0, flex: 1 }}><div className="strong">{a.text}</div><div className="muted small truncate">{a.sub}</div></div>
              <ArrowRight size={15} className="muted" />
            </Link>
          )) : <div className="muted">You're all caught up.</div>}
          {analyzing.map((x) => (
            <Link key={x.id} to={`/takeoffs/${x.id}`} className="list-row" style={{ color: 'inherit' }}>
              <span className="badge plain b-violet" style={{ width: 32, height: 32, justifyContent: 'center', padding: 0 }}><ScanLine size={17} /></span>
              <div style={{ flex: 1 }}><div className="strong">AI is reading {x.fileName}</div><Progress value={x.progress} /></div>
            </Link>
          ))}
        </Card>
      </div>

      <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr) minmax(0,1fr)' }}>
        <Card title="Crew hours" sub="Last 7 days">
          <div className="bars">
            {perDay.map((p) => (
              <div className="b" key={p.day} title={`${fmtShort(p.day)}: ${p.reg.toFixed(1)}h regular, ${p.ot.toFixed(1)}h overtime`}>
                <span className="small mono muted">{p.reg + p.ot ? (p.reg + p.ot).toFixed(1) : ''}</span>
                <div style={{ width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                  {p.ot > 0 && <i className="ot" style={{ height: `${(p.ot / maxH) * 110}px` }} />}
                  <i style={{ height: `${(p.reg / maxH) * 110}px`, borderRadius: p.ot ? 0 : undefined }} />
                </div>
                <small>{parseDate(p.day).toLocaleDateString('en-US', { weekday: 'short' })}</small>
              </div>
            ))}
          </div>
          <div className="legend mt8"><span style={{ ['--c' as string]: 'var(--brand)' }}>Regular</span><span style={{ ['--c' as string]: 'var(--warn)' }}>Overtime</span></div>
        </Card>
        <Card title="On site today" sub={`${todays.length} active task${todays.length === 1 ? '' : 's'}`} actions={<Link to="/schedule" className="btn btn-ghost btn-sm">Schedule</Link>}>
          {todays.length ? todays.slice(0, 5).map((x) => {
            const m = db.members.find((y) => y.id === x.assigneeId);
            const j = db.jobs.find((y) => y.id === x.jobId);
            return (
              <div className="list-row" key={x.id}>
                <Avatar name={m?.name ?? '?'} />
                <div style={{ minWidth: 0, flex: 1 }}><div className="strong truncate">{x.title}</div><div className="muted small">{m?.name ?? 'Unassigned'} · {j?.name}</div></div>
                <Badge>{x.status}</Badge>
              </div>
            );
          }) : <div className="muted">No tasks scheduled for today.</div>}
        </Card>
        <Card title="Recent activity">
          <div className="timeline">
            {db.activity.slice(0, 6).map((a) => (
              <div className="item" key={a.id}><span className="dot" /><div><div>{a.text}</div><div className="meta">{a.by} · {timeAgo(a.at)}</div></div></div>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}
