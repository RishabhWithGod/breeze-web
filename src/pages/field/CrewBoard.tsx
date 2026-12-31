import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, ArrowRightLeft, Check, Clock, LogOut, MapPin, RefreshCw, Smartphone, Users } from 'lucide-react';
import api from '@/api';
import { useAction } from '@/api/hooks';
import { useServer } from '@/api/http';
import { STALE_CLOCK_IN_HOURS } from '@/api/calc';
import { CREW_TONE, crewRows, todaysAlerts, type CrewRow } from '@/api/crew';
import type { ClockIn, Job } from '@/api/types';
import { alertIcon, alertTone } from '@/components/layout/CrewAlerts';
import { Avatar, AvatarStack, Badge, Card, Empty, Field, Modal, PageHeader, SearchInput, Spinner, Stat, Tabs } from '@/components/ui';
import { hm, timeAgo } from '@/lib/format';
import { useRole } from '@/lib/role';

type Filter = 'all' | 'here' | 'attention' | 'missing' | 'moved';

/** One color per job, so a day split across jobs reads at a glance. */
const JOB_COLORS = ['#2563eb', '#ea580c', '#16a34a', '#9333ea', '#0891b2', '#db2777', '#ca8a04'];
const jobColor = (jobs: Job[], id: string) => JOB_COLORS[Math.max(0, jobs.findIndex((j) => j.id === id)) % JOB_COLORS.length];
const how = (s: ClockIn['source'] | ClockIn['endSource']) => (s === 'Auto' ? 'auto' : s === 'Office' ? 'by office' : '');

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** The office's view of the crew: who is on site right now, who hasn't shown up, and time waiting for approval. Refreshes every 30 seconds. */
export default function CrewBoard() {
  const { can } = useRole();
  const q = useQuery({ queryKey: ['snapshot'], queryFn: api.snapshot, refetchInterval: 30_000, refetchIntervalInBackground: false });
  const db = q.data;
  const [params, setParams] = useSearchParams();
  const jobId = params.get('job') ?? '';
  const [teamId, setTeamId] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [leaving, setLeaving] = useState<CrewRow | null>(null);
  const approve = useAction(api.time.setStatus, { success: 'Time approved' });

  const rows = useMemo(() => (db ? crewRows(db, q.dataUpdatedAt || Date.now()) : []), [db, q.dataUpdatedAt]);
  if (!db) return <div className="page"><Spinner /></div>;

  const scoped = rows.filter((r) => (!jobId || r.job?.id === jobId) && (!teamId || r.member.teamId === teamId)
    && (!search || r.member.name.toLowerCase().includes(search.toLowerCase())));
  const here = (r: CrewRow) => !!r.open && r.status !== 'Forgot to check out';
  const attention = (r: CrewRow) => r.status === 'Outside fence' || r.status === 'Forgot to check out' || r.status === 'No location';
  const missing = (r: CrewRow) => r.status === 'Not checked in';
  const moved = (r: CrewRow) => r.byJob.length > 1 || !!r.heading;
  const shown = scoped.filter((r) => filter === 'all' || (filter === 'here' ? here(r) : filter === 'attention' ? attention(r) : filter === 'moved' ? moved(r) : missing(r)));
  const expected = scoped.filter((r) => r.status !== 'Off today').length;
  const waitingIds = scoped.flatMap((r) => r.waiting);
  const sites = db.jobs.map((j) => ({
    job: j,
    rows: scoped.filter((r) => r.open && r.job?.id === j.id),
    // Worked here earlier today and moved on (or went home).
    left: scoped.filter((r) => r.open?.jobId !== j.id && r.segments.some((s) => s.clockIn.jobId === j.id)),
    coming: scoped.filter((r) => r.heading?.id === j.id),
  })).filter((s) => s.rows.length || s.left.length || s.coming.length)
    .sort((a, b) => b.rows.length - a.rows.length || b.left.length - a.left.length);
  const alerts = todaysAlerts(db.crewAlerts).filter((a) => (!jobId || a.jobId === jobId || a.fromJobId === jobId) && scoped.some((r) => r.member.id === a.memberId));
  const memberName = (id: string) => db.members.find((m) => m.id === id)?.name ?? 'Someone';
  const crewJobs = db.jobs.filter((j) => rows.some((r) => r.job?.id === j.id));
  const updated = q.dataUpdatedAt ? new Date(q.dataUpdatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '';

  if (!rows.length) {
    return (
      <div className="page">
        <PageHeader title="Crew on Site" />
        <Card><Empty icon={<Users />} title="No field crew yet">Foremen, journeymen and apprentices check in from the Field App. Invite them on the <Link to="/team">Team</Link> page.</Empty></Card>
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader title="Crew on Site" sub="Who is on site right now, from each check-in on the Field App. Updates every 30 seconds."
        actions={<>
          <span className="muted small hide-sm">Updated {updated}</span>
          {!useServer && <Link className="btn btn-secondary" to="/field/preview"><Smartphone size={15} />Preview the phone app</Link>}
          <button className="btn btn-secondary" onClick={() => q.refetch()} disabled={q.isFetching}><RefreshCw size={15} />Refresh</button>
        </>} />
      <div className="grid g4" style={{ marginBottom: 16 }}>
        <Stat label="On site now" icon={<MapPin size={14} />} value={<>{scoped.filter(here).length}<span className="muted" style={{ fontSize: '0.55em', fontWeight: 500 }}> of {expected}</span></>}
          delta={`${hm(scoped.reduce((a, r) => a + r.minutesToday, 0))} worked today${scoped.some(moved) ? ` · ${scoped.filter(moved).length} on 2+ jobs` : ''}`} />
        <Stat label="Not checked in" tone={scoped.some(missing) ? 'danger' : undefined} value={scoped.filter(missing).length} delta="Expected on a job today" />
        <Stat label="Needs a look" tone={scoped.some(attention) ? 'warn' : undefined} icon={<AlertTriangle size={14} />} value={scoped.filter(attention).length}
          delta={`${scoped.filter((r) => r.status === 'Outside fence').length} outside the fence · ${scoped.filter((r) => r.status === 'Forgot to check out').length} still checked in`} />
        <Stat label="Time to approve" tone={waitingIds.length ? 'warn' : undefined} value={waitingIds.length}
          delta={<Link to="/time?status=Submitted">Open time approvals</Link>} />
      </div>

      {sites.length > 0 && (
        <div className="grid g3" style={{ marginBottom: 16 }}>
          {sites.slice(0, 6).map(({ job, rows: on, left, coming }) => {
            const out = on.filter((r) => r.status === 'Outside fence').length;
            return (
              <Card key={job.id} title={<Link to={`/jobs/${job.id}`}>{job.name}</Link> } sub={job.siteAddress}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  {on.length ? <AvatarStack names={on.map((r) => r.member.name)} max={6} /> : <span className="muted small">Nobody on site now</span>}
                  <div className="row wrap">
                    {on.length > 0 && <Badge tone="ok">{on.length} on site</Badge>}
                    {out > 0 && <Badge tone="warn">{out} outside</Badge>}
                    {coming.length > 0 && <Badge tone="info">{coming.length} on the way</Badge>}
                    {left.length > 0 && <span title={left.map((r) => r.member.name).join(', ')}><Badge tone="gray">{left.length} left today</Badge></span>}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <Tabs value={filter} onChange={setFilter} tabs={[
        { key: 'all', label: 'Everyone', count: scoped.length },
        { key: 'here', label: 'On site', count: scoped.filter(here).length },
        { key: 'missing', label: 'Not checked in', count: scoped.filter(missing).length },
        { key: 'attention', label: 'Needs a look', count: scoped.filter(attention).length },
        { key: 'moved', label: 'Switched jobs', count: scoped.filter(moved).length },
      ]} />
      <Card pad={false}>
        <div className="toolbar">
          <SearchInput value={search} onChange={setSearch} placeholder="Find a person" />
          <select className="select" style={{ width: 220 }} value={jobId} onChange={(e) => setParams(e.target.value ? { job: e.target.value } : {})} aria-label="Filter by job">
            <option value="">All jobs</option>{crewJobs.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}
          </select>
          {db.teams.length > 0 && (
            <select className="select" style={{ width: 180 }} value={teamId} onChange={(e) => setTeamId(e.target.value)} aria-label="Filter by crew">
              <option value="">All crews</option>{db.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          )}
          {waitingIds.length > 0 && can('approveTime') && (
            <button className="btn btn-success btn-sm ml-auto" onClick={() => approve.run(waitingIds, 'Approved')}><Check size={14} />Approve all {waitingIds.length} entries</button>
          )}
        </div>
        {shown.length ? (
          <div className="table-wrap"><table className="table crew-board">
            <thead><tr>
              <th>Who</th><th>Status</th><th className="hide-sm">Job</th><th className="hide-sm">Since</th><th className="num hide-sm">Today</th><th className="hide-sm">Time</th><th />
            </tr></thead>
            <tbody>{shown.map((r) => (
              <tr key={r.member.id}>
                <td><div className="row"><Avatar name={r.member.name} /><div><div className="strong">{r.member.name}</div><div className="muted small">{r.member.role}</div></div></div></td>
                <td>
                  <Badge tone={CREW_TONE[r.status]}>{r.status}</Badge>
                  {r.open?.source === 'Auto' && <div className="muted small">Checked in automatically</div>}
                  {r.status === 'Outside fence' && r.open?.location && <div className="muted small">{fmtFeet(r.open.location.distanceFt)} from site</div>}
                  <div className="muted small show-sm">{[r.job?.name, r.minutesToday ? `${hm(r.minutesToday)} today` : ''].filter(Boolean).join(' · ')}</div>
                </td>
                <td className="hide-sm">
                  {r.heading
                    ? <div className="row" style={{ gap: 4 }}><ArrowRight size={14} />Heading to <Link to={`/jobs/${r.heading.id}`}>{r.heading.name}</Link></div>
                    : r.job ? <Link to={`/jobs/${r.job.id}`}>{r.job.name}</Link> : <span className="muted">—</span>}
                  {r.open?.taskId && <div className="muted small">{db.tasks.find((t) => t.id === r.open?.taskId)?.title}</div>}
                  {(r.segments.length > 1 || r.heading) && (
                    <ul className="segs">{r.segments.map((g) => (
                      <li key={g.clockIn.id}>
                        <span className="seg-dot" style={{ background: jobColor(db.jobs, g.clockIn.jobId) }} />
                        <span>{g.job?.name ?? 'Job'}</span>
                        <span className="muted">{clock(g.clockIn.at)}–{g.open ? 'now' : clock(g.clockIn.endedAt!)} · {hm(g.minutes)}</span>
                        {(g.clockIn.endReason || how(g.clockIn.endSource)) && !g.open && <span className="muted">· {[g.clockIn.endReason, how(g.clockIn.endSource)].filter(Boolean).join(', ')}</span>}
                      </li>
                    ))}</ul>
                  )}
                </td>
                <td className="hide-sm nowrap">{r.since ? <>{r.open ? 'In' : r.heading ? 'Left' : 'Out'} {clock(r.since)}<div className="muted small">{timeAgo(r.since)}</div></> : <span className="muted">—</span>}</td>
                <td className="num hide-sm">
                  {r.minutesToday ? hm(r.minutesToday) : '—'}
                  {r.byJob.length > 1 && (
                    <div className="day-bar" style={{ marginTop: 6 }} title={r.byJob.map((b) => `${b.job?.name ?? 'Job'}: ${hm(b.minutes)}`).join('\n')}>
                      {r.byJob.map((b) => <span key={b.jobId} style={{ width: `${(b.minutes / Math.max(1, r.minutesToday)) * 100}%`, background: jobColor(db.jobs, b.jobId) }} />)}
                    </div>
                  )}
                </td>
                <td className="hide-sm">{r.waiting.length ? <Link to={`/time?status=Submitted`}><Badge tone="warn">{r.waiting.length} to approve</Badge></Link> : <span className="muted">—</span>}</td>
                <td className="num nowrap">
                  {r.open && (
                    <button className={`btn btn-sm ${r.status === 'Forgot to check out' ? 'btn-primary' : 'btn-ghost'}`} title="Check them out" aria-label={`Check out ${r.member.name}`}
                      onClick={() => setLeaving(r)}><LogOut size={14} /><span className="hide-sm">Check out</span></button>
                  )}
                  {!r.open && r.waiting.length > 0 && can('approveTime') && (
                    <button className="btn btn-sm btn-ghost" aria-label={`Approve time for ${r.member.name}`} onClick={() => approve.run(r.waiting, 'Approved')}><Check size={14} /><span className="hide-sm">Approve</span></button>
                  )}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : <Empty icon={<Clock />} title="Nobody here">Nobody matches these filters right now.</Empty>}
      </Card>
      {alerts.length > 0 && (
        <div style={{ marginTop: 16 }}><Card title={<span className="row" style={{ gap: 6 }}><ArrowRightLeft size={16} />Crew moves today</span>} sub="Switches between jobs, automatic check-outs and check-ins off the schedule" pad={false}>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>{alerts.slice(0, 12).map((a) => (
            <li key={a.id} className="row" style={{ padding: '10px 16px', borderTop: '1px solid var(--border)', alignItems: 'flex-start' }}>
              <span className={`alert-ic tone-${alertTone(a.kind)}`}>{alertIcon(a.kind)}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div>{a.text}</div>
                <div className="muted small">{a.kind} · {clock(a.at)} · {timeAgo(a.at)}</div>
              </div>
              <Avatar name={memberName(a.memberId)} />
            </li>
          ))}</ul>
        </Card></div>
      )}
      <p className="muted small" style={{ marginTop: 12 }}>
        <Smartphone size={13} style={{ verticalAlign: '-2px' }} /> Check-ins arrive the moment the phone has signal. Someone who checked in with no signal shows up when their phone reconnects, with the time they actually checked in.
        {' '}Anyone still checked in after {STALE_CLOCK_IN_HOURS} hours is flagged so you can check them out.
        {' '}When someone leaves one job for another, the Field App checks them out (with their reason, or automatically on leaving the fence) and checks them in at the next site, so each job gets its own hours.
        {' '}Checking someone out here also sends their hours to Time for approval.
      </p>
      {leaving?.open && <CheckOutDialog row={leaving} onClose={() => setLeaving(null)} />}
    </div>
  );
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** The office checks someone out, now or at the time they really left, so the hours come out right. */
function CheckOutDialog({ row, onClose }: { row: CrewRow; onClose: () => void }) {
  const checkOut = useAction(api.clockIns.end, { success: 'Checked out. Their hours are in Time' });
  const since = new Date(row.open!.at);
  const [now] = useState(() => new Date());
  const [time, setTime] = useState(hhmm(now));
  // The first moment after check-in that the clock showed this time (a shift can run past midnight).
  const leftAt = useMemo(() => {
    const [h, m] = time.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    if (time === hhmm(now)) return now;
    const d = new Date(since); d.setHours(h, m, 0, 0);
    if (d <= since) d.setDate(d.getDate() + 1);
    return d;
  }, [time, now, since]);
  const error = !leftAt ? 'Enter the time they left' : leftAt > now ? `That is not between their check-in at ${clock(row.open!.at)} and now` : undefined;
  const submit = async () => {
    if (error || !leftAt) return;
    if (await checkOut.run({ memberId: row.member.id, at: leftAt === now ? undefined : leftAt.toISOString() })) onClose();
  };
  return (
    <Modal open title={`Check out ${row.member.name}`} onClose={onClose} sub={`Checked in at ${row.job?.name ?? 'the job'} at ${clock(row.open!.at)} (${timeAgo(row.open!.at)})`}
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!!error || checkOut.pending} onClick={submit}><LogOut size={15} />Check out</button></>}>
      <Field label="Time they left" error={error} hint={!error && leftAt ? `${hm(Math.max(0, Math.round((leftAt.getTime() - since.getTime()) / 60_000)))} go to Time for approval` : undefined}>
        <input className={`input ${error ? 'invalid' : ''}`} type="time" value={time} onChange={(e) => setTime(e.target.value)} />
      </Field>
    </Modal>
  );
}

const fmtFeet = (ft: number) => (ft >= 5280 ? `${(ft / 5280).toFixed(1)} mi` : `${Math.round(ft).toLocaleString()} ft`);
