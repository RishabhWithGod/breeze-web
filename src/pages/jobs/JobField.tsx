import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ClipboardList, FilePen, Plus, ShieldCheck, Users, CloudSun } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction } from '@/api/hooks';
import { coTotals } from '@/api/calc';
import type { Database, Inspection, InspectionKind, Job, Photo } from '@/api/types';
import { Avatar, Badge, Card, Empty, Field, Modal } from '@/components/ui';
import { PhotoInput, PhotoStrip } from '@/components/field';
import { addDays, fmtDate, fmtShort, money, num, today } from '@/lib/format';
import { useRole } from '@/lib/role';

/** Job > Field: daily reports, T&M tickets, and the permit with its inspections. */
export default function JobField({ db, job }: { db: Database; job: Job }) {
  const nav = useNavigate();
  const { can } = useRole();
  const [report, setReport] = useState(false);
  const reports = db.dailyReports.filter((d) => d.jobId === job.id).sort((a, b) => b.date.localeCompare(a.date));
  const tickets = db.tmTickets.filter((t) => t.jobId === job.id);
  const member = (id: string) => db.members.find((m) => m.id === id);
  return (
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1.5fr) minmax(0,1fr)', gap: 16 }}>
      <div className="stack">
        <Card title="Daily reports" sub="Filed by the foreman at the end of each day." actions={can('dailyReport') && <button className="btn btn-primary btn-sm" onClick={() => setReport(true)}><Plus size={15} />New report</button>}>
          {reports.length ? reports.map((d) => (
            <div key={d.id} className="daily">
              <div className="row wrap" style={{ gap: 10 }}>
                <b>{fmtDate(d.date, { weekday: 'short', month: 'short', day: 'numeric' })}</b>
                <span className="muted small row" style={{ gap: 4 }}><CloudSun size={13} />{d.weather || '—'}</span>
                <span className="muted small row" style={{ gap: 4 }}><Users size={13} />{d.crewIds.length} on site</span>
                <span className="muted small ml-auto">{member(d.authorId)?.name}</span>
              </div>
              <p className="mt8">{d.workDone}</p>
              {d.issues && <div className="alert warn mt8 small"><div><strong>Issues:</strong> {d.issues}</div></div>}
              <div className="mt8"><PhotoStrip photos={d.photos} /></div>
            </div>
          )) : <Empty icon={<ClipboardList />} title="No daily reports yet">The Field App prompts the foreman to file one before clocking out.</Empty>}
        </Card>
      </div>
      <div className="stack">
        <Card pad={false} title="T&M tickets" sub="Extra work signed in the field, priced as a change order." actions={can('writeTM') && <Link className="btn btn-secondary btn-sm" to={`/tm/new?job=${job.id}`}><Plus size={15} />New ticket</Link>}>
          {tickets.length ? tickets.map((t) => {
            const co = db.changeOrders.find((c) => c.id === t.coId);
            return <div key={t.id} className="list-row click" style={{ padding: '10px 16px' }} onClick={() => nav(`/tm/${t.id}`)}>
              <FilePen size={16} className="muted" />
              <div style={{ minWidth: 0 }}><b>{t.number}</b> <span className="muted small">{fmtShort(t.date)}</span><div className="small ellipsis">{t.description}</div>
                <div className="muted small">{num(t.labor.reduce((a, l) => a + l.hours, 0), 1)} h · {t.materials.length} material{t.materials.length === 1 ? '' : 's'}{co ? ` · ${co.number} ${money(coTotals(co).sell)}` : ''}</div></div>
              <span className="ml-auto"><Badge>{t.status}</Badge></span>
            </div>;
          }) : <div className="card-body muted small">No tickets. Write one whenever the GC asks for work that isn't in the contract.</div>}
        </Card>
        <Permits db={db} job={job} />
      </div>
      {report && <DailyReportForm job={job} db={db} onClose={() => setReport(false)} />}
    </div>
  );
}

export function DailyReportForm({ job, db, onClose, authorId }: { job: Job; db: Database; onClose: () => void; authorId?: string }) {
  const { data: account } = useAccount();
  const me = db.members.find((m) => m.email === account?.user.email);
  const create = useAction(api.dailyReports.create, { success: 'Daily report filed' });
  const [date, setDate] = useState(today());
  const [crewIds, setCrewIds] = useState<string[]>(job.memberIds);
  const [weather, setWeather] = useState('');
  const [workDone, setWorkDone] = useState('');
  const [issues, setIssues] = useState('');
  const [photos, setPhotos] = useState<Photo[]>([]);
  const submit = async () => { if (await create.run({ jobId: job.id, date, authorId: authorId ?? me?.id ?? job.memberIds[0], crewIds, weather, workDone, issues, photos })) onClose(); };
  return (
    <Modal open onClose={onClose} title={`Daily report · ${job.name}`} size="wide" footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={create.pending} onClick={submit}>File report</button></>}>
      <div className="stack">
        <div className="grid g2">
          <Field label="Date"><input type="date" className="input" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></Field>
          <Field label="Weather" optional><input className="input" value={weather} onChange={(e) => setWeather(e.target.value)} placeholder="Clear, 54°F" /></Field>
        </div>
        <Field label="Crew on site">
          <div className="row wrap" style={{ gap: 6 }}>{db.members.filter((m) => m.role !== 'Owner').map((m) => {
            const on = crewIds.includes(m.id);
            return <button type="button" key={m.id} className={`chip ${on ? 'on' : ''}`} onClick={() => setCrewIds(on ? crewIds.filter((x) => x !== m.id) : [...crewIds, m.id])}><Avatar name={m.name} />{m.name}</button>;
          })}</div>
        </Field>
        <Field label="Work completed today"><textarea className="textarea" value={workDone} onChange={(e) => setWorkDone(e.target.value)} placeholder="Rough-in complete in rooms 201–204. Pulled home runs to L1BA3." /></Field>
        <Field label="Delays, issues or safety notes" optional><textarea className="textarea" value={issues} onChange={(e) => setIssues(e.target.value)} placeholder="Waiting on drywall to close the soffit." /></Field>
        <Field label="Photos" optional><PhotoInput value={photos} onChange={setPhotos} /></Field>
      </div>
    </Modal>
  );
}

const KINDS: InspectionKind[] = ['Underground', 'Rough-in', 'Above ceiling', 'Service', 'Final'];

function Permits({ db, job }: { db: Database; job: Job }) {
  const permits = db.permits.filter((p) => p.jobId === job.id);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<{ permitId: string; i: Inspection } | null>(null);
  const update = useAction(api.permits.update, { success: 'Permit updated' });
  const { field, can } = useRole();
  return (
    <Card pad={false} title="Permit & inspections" actions={!field && <button className="btn btn-ghost btn-sm" onClick={() => setAdding(true)}><Plus size={15} />Add permit</button>}>
      {permits.length ? permits.map((p) => (
        <div key={p.id}>
          <div className="card-body" style={{ paddingBottom: 8 }}>
            <div className="row wrap" style={{ gap: 8 }}><ShieldCheck size={16} className="muted" /><b className="mono">{p.number}</b><Badge>{p.issuedAt ? 'Issued' : 'Pending'}</Badge></div>
            <div className="muted small mt8">{p.type} · {p.authority}<br />Applied {fmtShort(p.appliedAt)}{p.issuedAt ? ` · issued ${fmtShort(p.issuedAt)}` : ''}{p.expiresAt ? ` · expires ${fmtDate(p.expiresAt)}` : ''}</div>
            {!p.issuedAt && !field && <div className="row mt8" style={{ gap: 6 }}>
              <input className="input input-sm" placeholder="Permit number" aria-label="Permit number" defaultValue={p.number === 'Pending' ? '' : p.number} onBlur={(e) => e.target.value && e.target.value !== p.number && update.run(p.id, { number: e.target.value })} />
              <button className="btn btn-secondary btn-sm" onClick={() => update.run(p.id, { issuedAt: today(), expiresAt: addDays(today(), 180) })}>Mark issued</button>
            </div>}
          </div>
          <div className="inspections">
            {p.inspections.map((i) => (
              <button type="button" key={i.id} className={`insp insp-${i.result.replace(' ', '-').toLowerCase()}`} disabled={!can('inspections')} onClick={() => setEditing({ permitId: p.id, i })}>
                <span className="insp-dot" /><span><b>{i.kind}</b><span className="muted small">{i.date ? fmtShort(i.date) : 'No date'}{i.inspector ? ` · ${i.inspector}` : ''}</span></span>
                <Badge>{i.result}</Badge>
              </button>
            ))}
          </div>
        </div>
      )) : <div className="card-body muted small">No permit on file. Add it so inspections show on the schedule.</div>}
      {adding && <AddPermit job={job} onClose={() => setAdding(false)} />}
      {editing && <EditInspection permitId={editing.permitId} i={editing.i} onClose={() => setEditing(null)} />}
    </Card>
  );
}

function AddPermit({ job, onClose }: { job: Job; onClose: () => void }) {
  const create = useAction(api.permits.create, { success: 'Permit added' });
  const [number, setNumber] = useState('');
  const [authority, setAuthority] = useState('City of Columbus BZS');
  const [kinds, setKinds] = useState<InspectionKind[]>(['Rough-in', 'Above ceiling', 'Final']);
  return (
    <Modal open onClose={onClose} title="Add permit" footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button>
      <button className="btn btn-primary" onClick={async () => { if (await create.run({ jobId: job.id, number: number || 'Pending', authority, type: `${job.type} electrical`, appliedAt: today(), issuedAt: number ? today() : null, expiresAt: null, kinds })) onClose(); }}>Add permit</button></>}>
      <div className="stack">
        <Field label="Permit number" hint="Leave blank if you've applied but it isn't issued yet."><input className="input mono" value={number} onChange={(e) => setNumber(e.target.value)} /></Field>
        <Field label="Issuing authority"><input className="input" value={authority} onChange={(e) => setAuthority(e.target.value)} /></Field>
        <Field label="Required inspections">
          <div className="row wrap" style={{ gap: 6 }}>{KINDS.map((k) => { const on = kinds.includes(k); return <button type="button" key={k} className={`chip ${on ? 'on' : ''}`} onClick={() => setKinds(on ? kinds.filter((x) => x !== k) : KINDS.filter((x) => kinds.includes(x) || x === k))}>{k}</button>; })}</div>
        </Field>
      </div>
    </Modal>
  );
}

function EditInspection({ permitId, i, onClose }: { permitId: string; i: Inspection; onClose: () => void }) {
  const save = useAction(api.permits.updateInspection, { success: 'Inspection updated' });
  const [v, setV] = useState(i);
  return (
    <Modal open onClose={onClose} title={`${i.kind} inspection`} footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={async () => { if (await save.run(permitId, i.id, v)) onClose(); }}>Save</button></>}>
      <div className="stack">
        <div className="grid g2">
          <Field label="Result"><select className="select" value={v.result} onChange={(e) => setV({ ...v, result: e.target.value as Inspection['result'] })}>{['Not scheduled', 'Scheduled', 'Passed', 'Failed'].map((r) => <option key={r}>{r}</option>)}</select></Field>
          <Field label="Date"><input type="date" className="input" value={v.date ?? ''} onChange={(e) => setV({ ...v, date: e.target.value || null })} /></Field>
        </div>
        <Field label="Inspector" optional><input className="input" value={v.inspector} onChange={(e) => setV({ ...v, inspector: e.target.value })} /></Field>
        <Field label="Notes" optional hint={v.result === 'Failed' ? 'List the corrections so the crew can fix them before the re-inspection.' : undefined}><textarea className="textarea" value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} /></Field>
      </div>
    </Modal>
  );
}
