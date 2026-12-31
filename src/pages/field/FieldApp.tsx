import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Home, Clock, User, MapPin, ChevronLeft, Wifi, WifiOff, CheckCircle2, Circle, Navigation, Timer, RefreshCw, ClipboardList, FilePen, Check, Minus, Users } from 'lucide-react';
import { DailyReportForm } from '../jobs/JobField';
import api from '@/api';
import { useAction, useSnapshot } from '@/api/hooks';
import { useServer } from '@/api/http';
import type { Task } from '@/api/types';
import { can, FIELD_ACCESS, FIELD_BASICS, FIELD_ROLES, isFieldRole, jobFinancials, timeSplit, type FieldPermission } from '@/api/calc';
import { useRole } from '@/lib/role';
import { Avatar, Badge, Card, Field, PageHeader, Progress, Spinner } from '@/components/ui';
import { fmtShort, hm, timeAgo, to12h, today } from '@/lib/format';

type Op = { kind: 'task'; id: string; patch: Partial<Task>; label: string } | { kind: 'time'; data: Parameters<typeof api.time.create>[0]; label: string };
interface Shift { taskId: string; checkInAt: number; offsetMin: number }
interface CrewState { shift: Shift | null; offline: boolean; queue: Op[] }

const load = (mid: string): CrewState => {
  try { return JSON.parse(localStorage.getItem(`breeze.crew.${mid}`) ?? '') as CrewState; } catch { return { shift: null, offline: false, queue: [] }; }
};
const save = (mid: string, s: CrewState) => { try { localStorage.setItem(`breeze.crew.${mid}`, JSON.stringify(s)); } catch { /* ignore */ } };
const hhmm = (ms: number) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

/** The Field App: the phone app for foremen, journeymen and apprentices. Office roles see it here to preview each person's screen. */
export default function FieldApp() {
  const { data: db } = useSnapshot();
  const [params] = useSearchParams();
  const viewer = useRole();
  // A field user only ever sees their own app; the office can switch between field members.
  const self = viewer.field ? viewer.me : undefined;
  const crew = db?.members.filter((m) => isFieldRole(m.role) && (!self || m.id === self.id)) ?? [];
  const jobParam = params.get('job');
  const defaultMember = self?.id ?? crew.find((m) => db?.tasks.some((t) => t.assigneeId === m.id && t.status !== 'Done' && (!jobParam || t.jobId === jobParam)))?.id ?? crew[0]?.id ?? '';
  const [memberId, setMemberId] = useState('');
  const mid = memberId || defaultMember;
  const [state, setState] = useState<CrewState>({ shift: null, offline: false, queue: [] });
  const startTab = params.get('tab') === 'report' ? 'report' : 'today';
  const [screen, setScreen] = useState<{ tab: 'today' | 'time' | 'report' | 'me'; taskId?: string }>({ tab: startTab });
  const [filing, setFiling] = useState(false);
  const [locating, setLocating] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [breakMin, setBreakMin] = useState('30');
  const [complete, setComplete] = useState(false);
  const updateTask = useAction(api.tasks.update);
  const createTime = useAction(api.time.create);
  const startClock = useAction(api.clockIns.start);
  const endClock = useAction(api.clockIns.end);

  useEffect(() => { if (mid) { setState(load(mid)); setScreen({ tab: startTab }); } }, [mid]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(i); }, []);
  const set = (s: CrewState) => { setState(s); save(mid, s); };

  const member = db?.members.find((m) => m.id === mid);
  const myTasks = useMemo(() => (db?.tasks ?? []).filter((t) => t.assigneeId === mid && t.status !== 'Done').sort((a, b) => a.startDate.localeCompare(b.startDate)), [db, mid]);
  if (!db) return <div className="page"><Spinner /></div>;
  if (!crew.length) return <div className="page"><PageHeader title="Field App" /><Card><p className="muted">{viewer.field ? 'You are not on the team list yet. Ask the office to add you.' : <>The Field App is for foremen, journeymen and apprentices. Add one on the <Link to="/team">Team</Link> page to see their app.</>}</p></Card></div>;
  const allow = (p: FieldPermission) => can(member?.role ?? 'Apprentice', p, db.account?.company.permissions);

  const task = db.tasks.find((t) => t.id === (screen.taskId ?? state.shift?.taskId));
  const job = db.jobs.find((j) => j.id === (task?.jobId ?? myTasks[0]?.jobId ?? jobParam));
  const shift = state.shift;
  const elapsedMin = shift ? Math.floor((now - shift.checkInAt) / 60000) + shift.offsetMin : 0;
  // Optimistic view of a task: server copy + any queued patches
  const view = (t: Task): Task => state.queue.reduce((acc, op) => (op.kind === 'task' && op.id === t.id ? { ...acc, ...op.patch } : acc), t);

  /** Runs now when online, or queues for later when "no signal". */
  const perform = async (op: Op) => {
    if (state.offline) { set({ ...state, queue: [...state.queue, op] }); return; }
    if (op.kind === 'task') await updateTask.run(op.id, op.patch); else await createTime.run(op.data);
  };
  const sync = async (s: CrewState) => {
    for (const op of s.queue) { if (op.kind === 'task') await updateTask.run(op.id, op.patch); else await createTime.run(op.data); }
    set({ ...s, offline: false, queue: [] });
  };

  const checkIn = (t: Task) => {
    setLocating(true);
    setTimeout(async () => {
      setLocating(false);
      const s = { ...state, shift: { taskId: t.id, checkInAt: Date.now(), offsetMin: 0 } };
      set(s);
      // Shows on the office's Crew on Site page. The sample-data preview stands at the site; a real browser has no checked position.
      const fence = db.jobs.find((j) => j.id === t.jobId)?.geofence;
      if (!s.offline) await startClock.run({ memberId: mid, jobId: t.jobId, taskId: t.id, location: !useServer && !self && fence ? { lat: fence.lat, lng: fence.lng, accuracyFt: 16 } : null });
      if (t.status === 'To do') {
        const op: Op = { kind: 'task', id: t.id, patch: { status: 'In progress' }, label: `Started “${t.title}”` };
        if (s.offline) set({ ...s, queue: [...s.queue, op] }); else await updateTask.run(t.id, op.patch);
      }
    }, 1400);
  };
  const toggleStep = (t: Task, cid: string) => perform({ kind: 'task', id: t.id, patch: { checklist: view(t).checklist.map((c) => (c.id === cid ? { ...c, done: !c.done } : c)) }, label: 'Checklist updated' });
  const checkOut = async (t: Task) => {
    if (!shift) return;
    const start = hhmm(shift.checkInAt);
    const end = hhmm(shift.checkInAt + elapsedMin * 60000);
    const ops: Op[] = [{ kind: 'time', label: `Time entry ${hm(elapsedMin)}`, data: { memberId: mid, jobId: t.jobId, taskId: t.id, date: today(), start, end, breakMin: Math.min(+breakMin || 0, elapsedMin), billable: true, description: `${t.title} (from Field App)`, status: 'Submitted', source: 'Mobile app (geofenced)' } }];
    if (complete) ops.push({ kind: 'task', id: t.id, patch: { status: 'Done', checklist: view(t).checklist.map((c) => ({ ...c, done: true })) }, label: `Completed “${t.title}”` });
    if (!state.offline) await endClock.run({ memberId: mid });
    if (state.offline) set({ ...state, shift: null, queue: [...state.queue, ...ops] });
    else { set({ ...state, shift: null }); for (const op of ops) await perform(op); }
    setComplete(false);
    setScreen({ tab: 'today' });
  };

  const myWeek = db.timeEntries.filter((e) => e.memberId === mid).slice(0, 8);
  const jobFin = job ? jobFinancials(db, job) : null;
  const jobActivity = job ? db.activity.filter((a) => a.entity && (a.entity.id === job.id || db.tasks.some((t) => t.jobId === job.id && t.id === a.entity!.id) || db.timeEntries.some((e) => e.jobId === job.id && e.id === a.entity!.id))).slice(0, 6) : db.activity.slice(0, 6);

  const T = task && screen.taskId ? view(task) : undefined;
  const inFence = !!shift && shift.taskId === T?.id;

  return (
    <div className="page">
      <PageHeader crumbs={self ? undefined : [['Crew on Site', '/field'], ['Phone preview']]} title="Field App" sub={self ? `Your tasks, time and reports for today. Signed in as ${member?.role}.` : 'The phone app for foremen, journeymen and apprentices. Each role sees only what it is allowed to. Try checking in, ticking steps, going offline and syncing.'}
        actions={!self && <div className="row"><span className="muted small">View as</span>
          <select className="select" style={{ width: 210 }} value={mid} onChange={(e) => setMemberId(e.target.value)}>{crew.map((m) => <option key={m.id} value={m.id}>{m.name} · {m.role}</option>)}</select></div>} />
      <div className="row wrap" style={{ alignItems: 'flex-start', gap: 24 }}>
        <div className={`phone ${self ? 'bare' : ''}`}>
          <div className="phone-screen">
            <div className="phone-status"><span>{new Date(now).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span><span className="row" style={{ gap: 6 }}>{state.offline ? <WifiOff size={14} /> : <Wifi size={14} />}100%</span></div>
            {state.offline && <div className="offline-bar">No signal · {state.queue.length} update{state.queue.length === 1 ? '' : 's'} saved on phone</div>}
            <div className="phone-head">
              {screen.taskId ? (
                <button className="btn btn-ghost btn-sm" style={{ color: '#fff', padding: 0 }} onClick={() => setScreen({ tab: 'today' })}><ChevronLeft size={18} />Back</button>
              ) : (
                <div className="row"><Avatar name={member?.name ?? '?'} /><div><div className="strong">Hi, {member?.name.split(' ')[0]}</div><div className="small" style={{ color: '#a9b8d6' }}>{fmtShort(today())} · {member?.role}</div></div></div>
              )}
            </div>
            <div className="phone-body">
              {screen.tab === 'today' && !screen.taskId && <>
                {shift && (() => { const st = db.tasks.find((t) => t.id === shift.taskId); return st && (
                  <div className="pcard" style={{ background: '#0a1430', color: '#fff', cursor: 'pointer' }} onClick={() => setScreen({ tab: 'today', taskId: st.id })}>
                    <div className="row"><Timer size={18} color="#34e1f2" /><b>On the clock · {hm(elapsedMin)}</b></div>
                    <div className="small mt8" style={{ color: '#c7d3ea' }}>{st.title}</div>
                  </div>
                ); })()}
                <div className="strong" style={{ margin: '6px 2px 8px' }}>My tasks</div>
                {myTasks.length ? myTasks.map((t0) => { const t = view(t0); const j = db.jobs.find((x) => x.id === t.jobId); return (
                  <div key={t.id} className="pcard" style={{ cursor: 'pointer' }} onClick={() => setScreen({ tab: 'today', taskId: t.id })}>
                    <div className="row between"><b style={{ fontSize: 14 }}>{t.title}</b><Badge>{t.status}</Badge></div>
                    <div className="small muted mt8">{j?.name} · due {fmtShort(t.dueDate)} · {t.plannedHours}h</div>
                    {t.checklist.length > 0 && <div className="mt8"><Progress value={(t.checklist.filter((c) => c.done).length / t.checklist.length) * 100} /></div>}
                  </div>
                ); }) : <div className="pcard muted">No open tasks. Nice work.</div>}
                {allow('seeCrew') && (() => {
                  const myJobs = db.jobs.filter((j) => j.memberIds.includes(mid) && j.status !== 'Completed');
                  const mates = db.members.filter((m) => m.id !== mid && isFieldRole(m.role) && myJobs.some((j) => j.memberIds.includes(m.id)));
                  if (!mates.length) return null;
                  return <>
                    <div className="strong row" style={{ margin: '14px 2px 8px', gap: 6 }}><Users size={16} />My crew</div>
                    {mates.map((m) => { const open = db.tasks.filter((t) => t.assigneeId === m.id && t.status !== 'Done'); const waiting = db.timeEntries.filter((e) => e.memberId === m.id && e.status === 'Submitted').length; return (
                      <div key={m.id} className="pcard row" style={{ gap: 10 }}>
                        <Avatar name={m.name} /><div style={{ minWidth: 0 }}><b>{m.name}</b><div className="small muted">{m.role} · {open.length} open task{open.length === 1 ? '' : 's'}{waiting ? ` · ${waiting} time entr${waiting === 1 ? 'y' : 'ies'} submitted` : ''}</div></div>
                      </div>
                    ); })}
                  </>;
                })()}
              </>}

              {T && job && <>
                <div className="pcard">
                  <b style={{ fontSize: 16 }}>{T.title}</b>
                  <div className="small muted mt8">{job.name} · {job.number}</div>
                  <div className="small row mt8" style={{ gap: 4 }}><MapPin size={13} />{job.siteAddress}</div>
                  {T.description && <p className="small mt8">{T.description}</p>}
                </div>
                <div className="pcard" style={{ padding: 8 }}>
                  <div className="map"><div className="fence" /><div className="me" style={inFence ? { left: '52%', top: '48%' } : { left: '18%', top: '78%' }} /></div>
                  <div className="small muted" style={{ padding: '8px 6px 2px' }}>{inFence ? `Checked in inside the ${job.geofence.radiusFt} ft job-site fence at ${to12h(hhmm(shift!.checkInAt))}` : `Check-in works within ${job.geofence.radiusFt} ft of the site`}</div>
                </div>
                {!shift && <button className="btn btn-primary btn-lg btn-block" disabled={locating} onClick={() => checkIn(T)}>{locating ? <><Navigation size={16} />Confirming location…</> : <><Navigation size={16} />Check in</>}</button>}
                {shift && shift.taskId !== T.id && <div className="pcard small">You're checked in on another task. Check out there first.</div>}
                {inFence && <>
                  <div className="pcard row between"><div><div className="small muted">On the clock</div><b style={{ fontSize: 22 }} className="mono">{hm(elapsedMin)}</b></div>
                    <button className="btn btn-ghost btn-sm" title="Demo helper to skip ahead" onClick={() => set({ ...state, shift: { ...shift!, offsetMin: shift!.offsetMin + 60 } })}>+1h (demo)</button></div>
                  {T.checklist.length > 0 && <div className="pcard">
                    <b>Steps</b>
                    {T.checklist.map((c) => (
                      <button key={c.id} className="row" style={{ width: '100%', border: 0, background: 'none', padding: '9px 0', cursor: 'pointer', color: 'inherit', textAlign: 'left' }} onClick={() => toggleStep(T, c.id)}>
                        {c.done ? <CheckCircle2 size={20} color="var(--ok)" /> : <Circle size={20} color="#94a3b8" />}<span style={{ textDecoration: c.done ? 'line-through' : undefined }}>{c.label}</span>
                      </button>
                    ))}
                  </div>}
                  <div className="pcard stack" style={{ gap: 10 }}>
                    <Field label="Break (minutes)"><input className="input" inputMode="numeric" value={breakMin} onChange={(e) => setBreakMin(e.target.value.replace(/\D/g, ''))} /></Field>
                    {allow('completeTask')
                      ? <label className="check"><input type="checkbox" checked={complete} onChange={(e) => setComplete(e.target.checked)} />Task is complete</label>
                      : <div className="small muted">When the work is done, tell your foreman. They close out the task.</div>}
                    <button className="btn btn-success btn-lg btn-block" onClick={() => checkOut(T)}>Check out</button>
                  </div>
                </>}
              </>}

              {screen.tab === 'time' && <>
                <div className="strong" style={{ margin: '6px 2px 8px' }}>My time</div>
                {myWeek.map((e) => (
                  <div key={e.id} className="pcard row between">
                    <div><b>{fmtShort(e.date)}</b><div className="small muted">{to12h(e.start)} – {to12h(e.end)} · {db.jobs.find((j) => j.id === e.jobId)?.name}</div></div>
                    <div className="right"><b>{hm(timeSplit(e).total)}</b><div><Badge>{e.status}</Badge></div></div>
                  </div>
                ))}
                {!myWeek.length && <div className="pcard muted">No time yet.</div>}
              </>}

              {screen.tab === 'report' && (() => {
                const rj = job ?? db.jobs.find((j) => j.memberIds.includes(mid) && j.status !== 'Completed');
                if (!rj) return <div className="pcard muted">You're not on a job right now.</div>;
                const filed = db.dailyReports.find((d) => d.jobId === rj.id && d.date === today() && d.authorId === mid);
                const tickets = db.tmTickets.filter((x) => x.jobId === rj.id).slice(0, 4);
                return <>
                  <div className="strong" style={{ margin: '6px 2px 8px' }}>{rj.name}</div>
                  <div className="pcard">
                    <div className="row"><ClipboardList size={18} /><b>Daily report</b>{filed && <span className="ml-auto"><Badge>Done</Badge></span>}</div>
                    <div className="small muted mt8">{filed ? filed.workDone : member?.role === 'Foreman' ? 'File before you leave site: crew, work done, issues and photos.' : 'Your foreman files the daily report.'}</div>
                    {!filed && allow('dailyReport') && <button className="btn btn-primary btn-block mt8" onClick={() => setFiling(true)}>File today's report</button>}
                  </div>
                  <div className="pcard">
                    <div className="row"><FilePen size={18} /><b>T&amp;M tickets</b></div>
                    <div className="small muted mt8">{allow('writeTM') ? (allow('signTM') ? 'GC asked for something extra? Write it up and get it signed on the spot.' : 'GC asked for something extra? Write it up; your foreman gets it signed.') : 'GC asked for something extra? Tell your foreman before you start it.'}</div>
                    {allow('writeTM') && <Link className="btn btn-secondary btn-block mt8" to={`/tm/new?job=${rj.id}`}>Write a T&amp;M ticket</Link>}
                    {tickets.map((x) => <Link key={x.id} to={`/tm/${x.id}`} className="list-row small" style={{ color: 'inherit' }}><b>{x.number}</b><span className="ellipsis" style={{ flex: 1, minWidth: 0 }}>{x.description}</span><Badge>{x.status}</Badge></Link>)}
                  </div>
                  {filing && <DailyReportForm job={rj} db={db} authorId={mid} onClose={() => setFiling(false)} />}
                </>;
              })()}

              {screen.tab === 'me' && <div className="pcard stack" style={{ gap: 10 }}>
                <div className="row"><Avatar name={member?.name ?? ''} size="lg" /><div><b>{member?.name}</b><div className="small muted">{member?.role}</div></div></div>
                <div className="small">{member?.email}<br />{member?.phone}</div>
                <label className="check"><input type="checkbox" checked={state.offline} onChange={(e) => (e.target.checked ? set({ ...state, offline: true }) : sync(state))} />Simulate no signal on site</label>
              </div>}
            </div>
            <div className="phone-tabs">
              <button className={screen.tab === 'today' ? 'on' : ''} onClick={() => setScreen({ tab: 'today' })}><Home size={20} />Today</button>
              <button className={screen.tab === 'time' ? 'on' : ''} onClick={() => setScreen({ tab: 'time' })}><Clock size={20} />Time</button>
              <button className={screen.tab === 'report' ? 'on' : ''} onClick={() => setScreen({ tab: 'report' })}><ClipboardList size={20} />Report</button>
              <button className={screen.tab === 'me' ? 'on' : ''} onClick={() => setScreen({ tab: 'me' })}><User size={20} />Me</button>
            </div>
          </div>
        </div>

        {!self && <div className="stack" style={{ flex: '1 1 340px', minWidth: 0 }}>
          {member && <Card title={`What ${member.role === "Apprentice" ? "an" : "a"} ${member.role.toLowerCase()} can do`} sub="Nobody in the field sees prices, costs, margins or billing.">
            <div className="access">
              {FIELD_BASICS.map((b) => <div key={b} className="access-row"><Check size={15} className="yes" aria-hidden /><span>{b}</span></div>)}
              {(Object.keys(FIELD_ACCESS) as FieldPermission[]).map((k) => { const ok = allow(k); return (
                <div key={k} className={`access-row ${ok ? '' : 'off'}`}>{ok ? <Check size={15} className="yes" aria-hidden /> : <Minus size={15} aria-hidden />}<span>{FIELD_ACCESS[k].label}</span><span className="sr-only">{ok ? 'allowed' : 'not allowed'}</span></div>
              ); })}
            </div>
            <div className="muted small mt8">Change someone's role on the <Link to="/team">Team</Link> page. Roles: {FIELD_ROLES.join(', ')}.</div>
          </Card>}
          <Card title="Signal" sub="Field sites often have no coverage. Updates are saved on the phone and sync when it reconnects.">
            <div className="row wrap">
              {state.offline
                ? <button className="btn btn-primary" onClick={() => sync(state)}><RefreshCw size={15} />Signal is back: sync {state.queue.length} update{state.queue.length === 1 ? '' : 's'}</button>
                : <button className="btn btn-secondary" onClick={() => set({ ...state, offline: true })}><WifiOff size={15} />Simulate no signal</button>}
              <Badge tone={state.offline ? 'warn' : 'ok'}>{state.offline ? 'Offline' : 'Online'}</Badge>
            </div>
            {state.queue.length > 0 && <div className="mt16">{state.queue.map((q, i) => <div key={i} className="list-row small"><Clock size={14} className="muted" />{q.label}<span className="ml-auto muted">waiting</span></div>)}</div>}
          </Card>
          <Card title="Office view" sub={job ? `${job.name} · live` : 'Pick a task on the phone'}>
            {job && jobFin && <>
              <div className="row"><Progress value={jobFin.progress} size="lg" /><b className="mono">{jobFin.progress}%</b></div>
              <div className="muted small mt8">{jobFin.approvedHours.toFixed(1)} approved hours · {db.timeEntries.filter((e) => e.jobId === job.id && e.status === 'Submitted').length} entries waiting for approval</div>
              <div className="divider" />
              {db.tasks.filter((t) => t.jobId === job.id).map((t) => <div key={t.id} className="list-row small"><span style={{ flex: 1 }}>{t.title}</span><span className="muted">{db.members.find((m) => m.id === t.assigneeId)?.name}</span><Badge>{t.status}</Badge></div>)}
            </>}
          </Card>
          <Card title="Live feed">
            <div className="timeline">{jobActivity.map((a) => <div className="item" key={a.id}><span className="dot" /><div><div>{a.text}</div><div className="meta">{a.by} · {timeAgo(a.at)}</div></div></div>)}</div>
            <Link to="/time?status=Submitted" className="btn btn-secondary btn-sm mt8">Approve submitted time</Link>
          </Card>
        </div>}
      </div>
    </div>
  );
}
