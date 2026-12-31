import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CheckCircle2, ChevronLeft, ChevronRight } from 'lucide-react';
import api from '@/api';
import { useAction, useList, useSnapshot } from '@/api/hooks';
import { scheduleClashes, type ClashKind } from '@/api/schedule';
import { useLookup } from '@/lib/useLookup';
import { Badge, Card, PageHeader, Seg } from '@/components/ui';
import { addDays, daysBetween, fmtShort, parseDate, toISODate, today } from '@/lib/format';

const JOB_COLORS = ['#2563eb', '#0891b2', '#7c3aed', '#db2777', '#ea580c', '#16a34a'];

export default function Schedule() {
  const nav = useNavigate();
  const L = useLookup();
  const tasks = useList('tasks').data;
  const [view, setView] = useState<'day' | 'week' | 'month' | 'timeline' | 'checks'>('month');
  const [cursor, setCursor] = useState(() => today());
  const [crew, setCrew] = useState('');
  const [drag, setDrag] = useState<string | null>(null);
  const move = useAction(api.tasks.update, { success: (t) => `Moved “${t.title}” to ${fmtShort(t.startDate)}` });
  const t = today();
  const colorOf = (jobId: string) => JOB_COLORS[Math.max(0, L.jobs.findIndex((j) => j.id === jobId)) % JOB_COLORS.length];
  const visibleTasks = tasks.filter((x) => !crew || x.assigneeId === crew);
  const visibleJobs = L.jobs.filter((j) => !crew || j.memberIds.includes(crew));

  const clashes = useMemo(() => scheduleClashes(visibleTasks, visibleJobs, L.members, today()), [visibleTasks, visibleJobs, L.members]);

  const c = parseDate(cursor);
  const monthStart = (() => { const d = parseDate(cursor); d.setDate(1); return toISODate(d); })();
  const mondayOf = (iso: string) => addDays(iso, -((parseDate(iso).getDay() + 6) % 7));
  const first = mondayOf(monthStart);
  const week = mondayOf(cursor);
  const shift = (n: number) => {
    if (view === 'day') return setCursor(addDays(cursor, n));
    if (view === 'week') return setCursor(addDays(cursor, n * 7));
    const d = parseDate(monthStart); d.setMonth(d.getMonth() + n); setCursor(toISODate(d));
  };
  const heading = view === 'day' ? c.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    : view === 'week' ? `${fmtShort(week)} – ${fmtShort(addDays(week, 6))}, ${parseDate(addDays(week, 6)).getFullYear()}`
    : c.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  /** Everything on one day: jobs starting or finishing, and every task that runs over it. */
  const itemsOn = (day: string) => [
    ...visibleJobs.filter((j) => (j.startDate === day || j.endDate === day) && j.status !== 'Completed')
      .map((j) => ({ key: j.id, label: `${j.startDate === day ? 'Starts' : 'Finishes'}: ${j.name}`, color: colorOf(j.id), to: `/jobs/${j.id}`, taskId: null as string | null, faded: false })),
    ...visibleTasks.filter((x) => x.startDate <= day && x.dueDate >= day)
      .map((x) => ({ key: x.id, label: `${L.member(x.assigneeId)?.name.split(' ')[0] ?? '—'}: ${x.title}`, color: colorOf(x.jobId), to: `/tasks?task=${x.id}`, taskId: x.id, faded: x.status === 'Done' })),
  ];
  const drop = (day: string) => {
    const x = tasks.find((y) => y.id === drag);
    if (x) { const n = daysBetween(x.startDate, day); if (n) move.run(x.id, { startDate: addDays(x.startDate, n), dueDate: addDays(x.dueDate, n) }); }
    setDrag(null);
  };
  const dayCell = (day: string, max: number, out: boolean) => {
    const items = itemsOn(day);
    return (
      <div key={day} className={`day ${out ? 'out' : ''} ${day === t ? 'today' : ''}`} data-day={day} onDragOver={(e) => e.preventDefault()} onDrop={() => drop(day)}>
        <span className="dn">{parseDate(day).getDate()}</span>
        {items.slice(0, max).map((it) => (
          <div key={it.key} className="ev" title={it.label} draggable={!!it.taskId} onDragStart={(e) => { e.dataTransfer.setData('text/plain', it.taskId ?? ''); setDrag(it.taskId); }} onClick={() => nav(it.to)}
            style={{ borderLeftColor: it.color, background: it.taskId ? 'var(--surface-3)' : `${it.color}1f`, color: 'var(--text)', fontWeight: it.taskId ? 400 : 600, opacity: it.faded ? 0.5 : 1, textDecoration: it.faded ? 'line-through' : undefined }}>
            {it.label}
          </div>
        ))}
        {items.length > max && <span className="more">+{items.length - max} more</span>}
      </div>
    );
  };

  return (
    <div className="page">
      <PageHeader title="Schedule" sub="Jobs and tasks on the calendar. Drag a task to another day to reschedule it." />
      <div className="row wrap mb16" style={{ marginBottom: 16 }}>
        <Seg options={[{ key: 'day', label: 'Day' }, { key: 'week', label: 'Week' }, { key: 'month', label: 'Month' }, { key: 'timeline', label: 'Timeline' }, { key: 'checks', label: `Checks${clashes.length ? ` (${clashes.length})` : ''}` }]} value={view} onChange={setView} />
        <div className="row" style={{ gap: 4 }}>
          <button className="btn btn-secondary btn-icon btn-sm" onClick={() => shift(-1)} aria-label="Previous"><ChevronLeft size={16} /></button>
          <button className="btn btn-secondary btn-sm" onClick={() => setCursor(today())}>Today</button>
          <button className="btn btn-secondary btn-icon btn-sm" onClick={() => shift(1)} aria-label="Next"><ChevronRight size={16} /></button>
        </div>
        <h2>{heading}</h2>
        <select className="select ml-auto" style={{ width: 200 }} value={crew} onChange={(e) => setCrew(e.target.value)} aria-label="Filter by crew member">
          <option value="">Whole company</option>{L.members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </div>

      {view === 'checks' ? <Checks clashes={clashes} /> : view === 'month' ? (
        <Card pad={false}>
          <div className="cal">
            {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => <div key={d} className="dow">{d}</div>)}
            {/* Jobs show on their first and last day; the timeline view shows their full span. */}
            {Array.from({ length: 42 }, (_, i) => addDays(first, i)).map((day) => dayCell(day, 4, parseDate(day).getMonth() !== parseDate(monthStart).getMonth()))}
          </div>
        </Card>
      ) : view === 'week' ? (
        <Card pad={false}>
          <div className="cal cal-week">
            {Array.from({ length: 7 }, (_, i) => addDays(week, i)).map((day) => <div key={day} className="dow">{parseDate(day).toLocaleDateString('en-US', { weekday: 'short' })} {fmtShort(day)}</div>)}
            {Array.from({ length: 7 }, (_, i) => addDays(week, i)).map((day) => dayCell(day, 99, false))}
          </div>
        </Card>
      ) : view === 'day' ? (
        <DayView day={cursor} jobs={visibleJobs} tasks={visibleTasks} colorOf={colorOf} />
      ) : view === 'timeline' ? (
        <Timeline from={first} days={42} jobs={visibleJobs} tasks={visibleTasks} colorOf={colorOf} />
      ) : null}
      <div className="legend mt16">{L.jobs.filter((j) => j.status !== 'Completed').map((j) => <span key={j.id} style={{ ['--c' as string]: colorOf(j.id) }}>{j.name}</span>)}</div>
    </div>
  );
}

const CLASH_LABEL: Record<ClashKind, string> = {
  double_booked: 'Double-booked', not_on_crew: 'Not on the crew', outside_job: 'Outside the job dates', unassigned: 'Nobody assigned', job_unscheduled: 'Nothing scheduled',
};

/** Clashes to fix before the crew sees the week, and the history of every schedule change. */
function Checks({ clashes }: { clashes: ReturnType<typeof scheduleClashes> }) {
  const { data: db } = useSnapshot();
  const moves = (db?.activity ?? []).filter((a) => a.entity?.type === 'task').slice(0, 40);
  return (
    <>
      <Card title="Schedule checks" sub="From today on: one person on two jobs the same day, work outside the job's dates, someone scheduled who isn't on the crew, work with nobody assigned, and live jobs with nothing scheduled.">
        {clashes.length ? <div className="table-wrap"><table className="table">
          <thead><tr><th>What</th><th>Details</th><th /></tr></thead>
          <tbody>{clashes.map((x, i) => <tr key={i}>
            <td className="nowrap"><Badge tone={x.kind === 'double_booked' || x.kind === 'not_on_crew' ? 'warn' : undefined}>{CLASH_LABEL[x.kind]}</Badge></td>
            <td>{x.text}</td>
            <td className="nowrap">{x.taskIds.length ? <Link to={`/tasks?task=${x.taskIds[0]}`}>Open task</Link> : x.jobId ? <Link to={`/jobs/${x.jobId}`}>Open job</Link> : null}</td>
          </tr>)}</tbody>
        </table></div> : <div className="row" style={{ gap: 8 }}><CheckCircle2 size={16} style={{ color: 'var(--ok)' }} /><span>No clashes in the schedule from today on.</span></div>}
      </Card>
      <Card className="mt16" title="Schedule history" sub="Every date and crew change on a task, newest first.">
        {moves.length ? <div className="timeline">{moves.map((a) => (
          <div className="item" key={a.id}><span className="dot" /><div><div>{a.text}</div><div className="meta">{a.by} · {fmtShort(a.at.slice(0, 10))}</div></div></div>
        ))}</div> : <div className="muted">No schedule changes yet. Drag a task to another day and it will show here.</div>}
      </Card>
    </>
  );
}

function Timeline({ from, days, jobs, tasks, colorOf }: { from: string; days: number; jobs: ReturnType<typeof useLookup>['jobs']; tasks: ReturnType<typeof useList<'tasks'>>['data']; colorOf: (id: string) => string }) {
  const nav = useNavigate();
  const L = useLookup();
  const to = addDays(from, days - 1);
  const pos = (s: string, e: string) => {
    const a = Math.max(0, daysBetween(from, s)), b = Math.min(days - 1, daysBetween(from, e));
    return b < a ? null : { left: `${(a / days) * 100}%`, width: `${((b - a + 1) / days) * 100}%` };
  };
  const todayOff = daysBetween(from, today());
  const rows = jobs.filter((j) => j.endDate >= from && j.startDate <= to);
  return (
    <Card pad={false}>
      <div className="gantt"><div className="gantt-grid" style={{ gridTemplateColumns: '220px 1fr' }}>
        <div className="lbl" style={{ fontWeight: 600 }}>Job / task</div>
        <div className="hdr">{Array.from({ length: days / 7 }, (_, w) => <span key={w}>{fmtShort(addDays(from, w * 7))}</span>)}</div>
        {rows.map((j) => {
          const p = pos(j.startDate, j.endDate);
          const jt = tasks.filter((x) => x.jobId === j.id);
          return [
            <div key={j.id + 'l'} className="lbl strong">{j.name}</div>,
            <div key={j.id + 't'} className="track">
              {todayOff >= 0 && todayOff < days && <div className="today-line" style={{ left: `${((todayOff + 0.5) / days) * 100}%` }} />}
              {p && <div className="bar" style={{ ...p, background: colorOf(j.id) }} onClick={() => nav(`/jobs/${j.id}`)}>{j.number}</div>}
            </div>,
            ...jt.flatMap((x) => {
              const q = pos(x.startDate, x.dueDate);
              return [
                <div key={x.id + 'l'} className="lbl small muted truncate" style={{ paddingLeft: 26 }}>{x.title}</div>,
                <div key={x.id + 't'} className="track">
                  {q && <div className="bar" style={{ ...q, background: colorOf(j.id), opacity: x.status === 'Done' ? 0.45 : 0.8 }} onClick={() => nav(`/tasks?task=${x.id}`)}>{L.member(x.assigneeId)?.name ?? ''}</div>}
                </div>,
              ];
            }),
          ];
        })}
        {!rows.length && <div className="muted" style={{ padding: 20, gridColumn: 'span 2' }}>No jobs in this window.</div>}
      </div></div>
    </Card>
  );
}

/** One day: every job on site that day, and who is doing what, person by person. */
function DayView({ day, jobs, tasks, colorOf }: { day: string; jobs: ReturnType<typeof useLookup>['jobs']; tasks: ReturnType<typeof useList<'tasks'>>['data']; colorOf: (id: string) => string }) {
  const L = useLookup();
  const onSite = jobs.filter((j) => j.startDate <= day && j.endDate >= day && j.status !== 'Completed');
  const todays = tasks.filter((x) => x.startDate <= day && x.dueDate >= day);
  const people = [...new Set(todays.map((x) => x.assigneeId ?? ''))].sort((a, b) => (L.member(a)?.name ?? '~').localeCompare(L.member(b)?.name ?? '~'));
  return (
    <div className="grid g2">
      <Card title="Jobs on site" sub={`${onSite.length} job${onSite.length === 1 ? '' : 's'} running this day`}>
        {onSite.length ? onSite.map((j) => (
          <Link key={j.id} to={`/jobs/${j.id}`} className="list-row" style={{ borderLeft: `3px solid ${colorOf(j.id)}`, paddingLeft: 10 }}>
            <div><b>{j.name}</b><div className="muted small">{j.number} · {fmtShort(j.startDate)} to {fmtShort(j.endDate)}{j.startDate === day ? ' · starts today' : j.endDate === day ? ' · finishes today' : ''}</div></div>
          </Link>
        )) : <div className="muted">No jobs on site this day.</div>}
      </Card>
      <Card title="Who is doing what" sub={`${todays.length} task${todays.length === 1 ? '' : 's'} this day`}>
        {people.length ? people.map((pid) => (
          <div key={pid || 'nobody'} className="mt8" data-person={L.member(pid)?.name ?? 'Nobody assigned'}>
            <b>{L.member(pid)?.name ?? 'Nobody assigned'}</b>
            {todays.filter((x) => (x.assigneeId ?? '') === pid).map((x) => (
              <Link key={x.id} to={`/tasks?task=${x.id}`} className="list-row" style={{ borderLeft: `3px solid ${colorOf(x.jobId)}`, paddingLeft: 10 }}>
                <span className="grow">{x.title}<span className="muted small"> · {L.job(x.jobId)?.name}</span></span><Badge>{x.status}</Badge>
              </Link>
            ))}
          </div>
        )) : <div className="muted">Nothing scheduled this day.</div>}
      </Card>
    </div>
  );
}
