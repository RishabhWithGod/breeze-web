import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Check, X, Send, Pencil, Trash2, Clock, Hourglass, DollarSign, User, HardHat, ListChecks, MapPin, MessageSquareWarning } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { daySplits, timeSplit } from '@/api/calc';
import { approversFor } from '@/api/timeRules';
import { useLookup } from '@/lib/useLookup';
import { Badge, Card, Empty, Field, Kv, Modal, PageHeader, Stat, useConfirm } from '@/components/ui';
import { fmtDate, fmtDateTime, hm, to12h } from '@/lib/format';
import { useRole } from '@/lib/role';
import TimeForm from './TimeForm';

export default function TimeDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const { can } = useRole();
  const confirm = useConfirm();
  const L = useLookup();
  const entries = useList('timeEntries').data;
  const tasks = useList('tasks').data;
  const e = entries.find((x) => x.id === id);
  const [edit, setEdit] = useState(false);
  const [reject, setReject] = useState(false);
  const [why, setWhy] = useState('');
  const act = useAction(api.time.setStatus, { success: 'Time entry updated' });
  const remove = useAction(api.time.remove, { success: 'Time entry deleted' });
  const members = useList('members').data;
  const ask = useAction(api.time.requestChange, { success: 'Change requested. The original time stays until it is approved.' });
  const decide = useAction(api.time.decideChange, { success: 'Saved' });
  const [chg, setChg] = useState<{ start: string; end: string; breakMin: number; reason: string } | null>(null);
  const [turnDown, setTurnDown] = useState(false);
  if (!e) return <div className="page"><Empty icon={<Clock />} title="Time entry not found" action={<Link className="btn btn-secondary" to="/time">Back to time</Link>} /></div>;
  // The whole day for this person, across every job, so overtime is counted over the day.
  const sameDay = entries.filter((x) => x.memberId === e.memberId && x.date === e.date).sort((a, b) => a.start.localeCompare(b.start));
  const splits = daySplits(sameDay);
  const s = splits.get(e.id) ?? timeSplit(e);
  const m = L.member(e.memberId);
  const job = L.job(e.jobId);
  const task = tasks.find((t) => t.id === e.taskId);
  const jobApproved = entries.filter((x) => x.jobId === e.jobId && x.status === 'Approved').reduce((a, x) => a + timeSplit(x).total, 0);
  const next = entries.find((x) => x.status === 'Submitted' && x.id !== e.id);
  const who = job ? approversFor(job, members, e.memberId) : null;
  const cr = e.changeRequest;

  return (
    <div className="page">
      <PageHeader crumbs={[['Time', '/time'], [`#${e.number}`]]} title={`Time entry #${e.number}`} badge={<Badge>{e.status}</Badge>}
        sub={`Logged ${fmtDate(e.date, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })} · ${e.source}`}
        actions={<>
          {e.status === 'Draft' && <button className="btn btn-primary" onClick={() => act.run([e.id], 'Submitted')}><Send size={15} />Submit</button>}
          {e.status === 'Submitted' && can('approveTime') && <>
            <button className="btn btn-secondary" onClick={() => { setWhy(''); setReject(true); }}><X size={15} />Reject</button>
            <button className="btn btn-success" onClick={() => act.run([e.id], 'Approved')}><Check size={15} />Approve</button>
          </>}
          {e.status === 'Rejected' && <button className="btn btn-secondary" onClick={() => act.run([e.id], 'Submitted')}>Resubmit</button>}
          {e.status !== 'Approved' && <button className="btn btn-secondary" onClick={() => setEdit(true)}><Pencil size={15} />Edit</button>}
          {(e.status === 'Submitted' || e.status === 'Approved') && !cr && <button className="btn btn-secondary" onClick={() => setChg({ start: e.start, end: e.end, breakMin: e.breakMin, reason: '' })}><MessageSquareWarning size={15} />Ask for a change</button>}
          {e.status !== 'Approved' && <button className="btn btn-ghost btn-icon" aria-label="Delete" onClick={async () => { if (await confirm({ title: `Delete time entry #${e.number}?`, danger: true, confirmLabel: 'Delete' }) && (await remove.run(e.id))) nav('/time'); }}><Trash2 size={16} /></button>}
        </>} />
      {e.status === 'Approved' && next && <div className="alert ok mb16" style={{ marginBottom: 16 }}><Check size={16} /><div style={{ flex: 1 }}>Approved. {entries.filter((x) => x.status === 'Submitted').length} more waiting.</div><Link className="btn btn-sm btn-secondary" to={`/time/${next.id}`}>Next entry</Link></div>}
      {e.status === 'Submitted' && who && <div className="alert info" style={{ marginBottom: 16 }}><Hourglass size={16} /><div>Waiting on {who.members.map((x) => x.name).join(', ') || 'the office'}{who.office ? ', because this job has no foreman' : ''}.</div></div>}
      {cr && <div className="alert warn" style={{ marginBottom: 16, alignItems: 'flex-start' }}><MessageSquareWarning size={16} /><div style={{ flex: 1 }}>
        <b>{cr.by} asked to change this time ({fmtDateTime(cr.at)})</b>
        <div>From {to12h(e.start)} – {to12h(e.end)}, {e.breakMin} min break, to <span className="strong">{to12h(cr.start)} – {to12h(cr.end)}, {cr.breakMin} min break</span>{cr.jobId !== e.jobId ? <> on <span className="strong">{L.job(cr.jobId)?.name}</span></> : null}.</div>
        <div className="muted">Reason: {cr.reason}</div>
        <div className="muted small">The original time stays as it is until this is approved.{who ? ` Waiting on ${who.members.map((x) => x.name).join(', ') || 'the office'}.` : ''}</div>
        {can('approveTime') && <div className="row mt8" style={{ gap: 8 }}>
          <button className="btn btn-success btn-sm" disabled={decide.pending} onClick={() => decide.run(e.id, true)}><Check size={14} />Approve change</button>
          <button className="btn btn-secondary btn-sm" disabled={decide.pending} onClick={() => { setWhy(''); setTurnDown(true); }}><X size={14} />Turn down</button>
        </div>}
      </div></div>}
      <div className="card card-pad mb16 row wrap" style={{ gap: 32, marginBottom: 16 }}>
        {[[<User size={18} />, 'Employee', `${m?.name} · ${m?.role}`], [<HardHat size={18} />, 'Job', job ? <Link to={`/jobs/${job.id}`}>{job.name}</Link> : '—'], [<ListChecks size={18} />, 'Task', task?.title ?? '—'], [<MapPin size={18} />, 'Location', job?.siteAddress ?? '—']].map(([i, a, b], k) => (
          <div key={k} className="row"><span className="muted">{i}</span><div><div className="muted small">{a}</div><b>{b}</b></div></div>
        ))}
      </div>
      <div className="grid g4">
        <Stat label="Total hours" icon={<Clock size={15} />} value={hm(s.total)} />
        <Stat label="Shift" icon={<Clock size={15} />} value={<span style={{ fontSize: 18 }}>{to12h(e.start)} – {to12h(e.end)}</span>} delta={e.breakMin ? `${e.breakMin} min break` : 'No break'} />
        <Stat label="Regular / overtime" icon={<Hourglass size={15} />} value={`${hm(s.regular)} / ${hm(s.overtime)}`} />
        <Stat label="Billable" icon={<DollarSign size={15} />} value={e.billable ? 'Yes' : 'No'} />
      </div>
      <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,1.5fr) minmax(0,1fr)', alignItems: 'start' }}>
        <div className="stack">
          <Card title="Details"><Kv items={[['Date', fmtDate(e.date)], ['Check-in', to12h(e.start)], ['Checkout', to12h(e.end)], ['Break', `${e.breakMin} min`], ['Total', hm(s.total)], ['Source', e.source]]} /><div className="mt16"><div className="muted small">Description</div><p>{e.description}</p></div></Card>
          <Card title="Activity & approval history">
            <div className="timeline">{e.history.map((h, i) => <div className="item" key={i}><span className="dot" style={{ background: h.text.startsWith('Approved') ? 'var(--ok)' : h.text.startsWith('Rejected') ? 'var(--danger)' : undefined }} /><div><div>{h.text}</div><div className="meta">{h.by} · {fmtDateTime(h.at)}</div></div></div>)}</div>
          </Card>
        </div>
        <div className="stack">
          <Card title="Job time">
            <Kv cols1 items={[['This entry', hm(s.total)], ['Approved on this job', hm(jobApproved)], ['Schedule', job ? `${fmtDate(job.startDate)} → ${fmtDate(job.endDate)}` : '—'], ['Job status', job?.status ?? '—']]} />
          </Card>
          {sameDay.length > 1 && (
            <Card title={`${m?.name.split(' ')[0] ?? 'Their'}'s day`} sub={`${new Set(sameDay.filter((x) => x.status !== 'Rejected').map((x) => x.jobId)).size} jobs · overtime counted over the whole day`}>
              <div className="timeline">{sameDay.map((x) => {
                const xs = splits.get(x.id) ?? timeSplit(x);
                return (
                  <div className="item" key={x.id}><span className="dot" style={{ background: x.id === e.id ? 'var(--brand, var(--info))' : undefined }} />
                    <div style={{ flex: 1 }}>
                      <div>{x.id === e.id ? <b>{L.job(x.jobId)?.name}</b> : <Link to={`/time/${x.id}`}>{L.job(x.jobId)?.name}</Link>} · {to12h(x.start)} – {to12h(x.end)}</div>
                      <div className="meta">{hm(xs.total)}{xs.overtime ? ` · ${hm(xs.overtime)} OT` : ''} · {x.status}</div>
                    </div>
                  </div>
                );
              })}</div>
            </Card>
          )}
        </div>
      </div>
      <Modal open={!!chg} onClose={() => setChg(null)} title={`Ask to change time entry #${e.number}`} size="narrow" sub="This time is already submitted or approved, so the change goes to your foreman or the office. The original stays in the history."
        footer={<><button className="btn btn-secondary" onClick={() => setChg(null)}>Cancel</button><button className="btn btn-primary" disabled={!chg || chg.reason.trim().length < 3 || ask.pending} onClick={async () => { if (chg && (await ask.run(e.id, { ...chg, reason: chg.reason.trim() }))) setChg(null); }}>Send request</button></>}>
        {chg && <>
          <div className="row" style={{ gap: 12 }}>
            <Field label="Start"><input className="input" type="time" value={chg.start} onChange={(x) => setChg({ ...chg, start: x.target.value })} /></Field>
            <Field label="End"><input className="input" type="time" value={chg.end} onChange={(x) => setChg({ ...chg, end: x.target.value })} /></Field>
            <Field label="Break (min)"><input className="input" type="number" min={0} value={chg.breakMin} onChange={(x) => setChg({ ...chg, breakMin: Math.max(0, +x.target.value || 0) })} /></Field>
          </div>
          <Field label="Why should it change?"><textarea className="textarea" value={chg.reason} onChange={(x) => setChg({ ...chg, reason: x.target.value })} placeholder="e.g. Forgot to check out, left site at 3:30" /></Field>
        </>}
      </Modal>
      <Modal open={turnDown} onClose={() => setTurnDown(false)} title="Turn down this change" size="narrow" sub="The entry keeps its current times."
        footer={<><button className="btn btn-secondary" onClick={() => setTurnDown(false)}>Cancel</button><button className="btn btn-danger" disabled={why.trim().length < 3} onClick={async () => { if (await decide.run(e.id, false, why.trim())) setTurnDown(false); }}>Turn down</button></>}>
        <Field label="Reason"><textarea className="textarea" value={why} onChange={(x) => setWhy(x.target.value)} placeholder="e.g. The gate log shows 4:00" /></Field>
      </Modal>
      <TimeForm open={edit} onClose={() => setEdit(false)} entry={e} />
      <Modal open={reject} onClose={() => setReject(false)} title={`Reject time entry #${e.number}`} size="narrow" sub={`${m?.name} will see your note in the Field App.`}
        footer={<><button className="btn btn-secondary" onClick={() => setReject(false)}>Cancel</button><button className="btn btn-danger" disabled={why.trim().length < 3} onClick={async () => { if (await act.run([e.id], 'Rejected', why.trim())) setReject(false); }}>Reject</button></>}>
        <Field label="Reason" error={why && why.trim().length < 3 ? 'Add a short reason' : undefined}><textarea className="textarea" value={why} onChange={(x) => setWhy(x.target.value)} placeholder="e.g. Break wasn't recorded" /></Field>
      </Modal>
    </div>
  );
}
