// Job > Drawings: issue approved drawings to the crew's phones, see who has checked each revision, and deal with the
// notes the crew leaves on them. A newer issue of the same drawing replaces the old one on every phone.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, FileText, Plus, Undo2 } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { request, useServer } from '@/api/http';
import documentsApi from '@/api/documents';
import { sortPlans } from '@/api/plans';
import type { Database, FieldPlan, Job } from '@/api/types';
import { loadFile } from '@/lib/files';
import { Badge, Card, Empty, Field, Modal } from '@/components/ui';
import { PhotoStrip } from '@/components/field';
import { fmtDate } from '@/lib/format';
import { useRole } from '@/lib/role';

/** Opens the exact file that was issued. */
export async function openPlan(p: FieldPlan) {
  if (useServer) {
    const { url } = await request<{ url: string }>('GET', `/plans/${p.id}/file?redirect=0`);
    window.open(url, '_blank', 'noopener');
    return;
  }
  if (p.documentId) return documentsApi.open(p.documentId, p.documentVersion ?? undefined);
  const b = p.takeoffId ? await loadFile(p.takeoffId) : null;
  if (!b) throw new Error('The drawing file is not on this device');
  window.open(URL.createObjectURL(b), '_blank', 'noopener');
}

/** The crew on a job: its crew list and team. */
const crewOf = (db: Database, job: Job) => db.members.filter((m) => job.memberIds.includes(m.id) || (job.teamId && m.teamId === job.teamId))
  .filter((m) => ['Foreman', 'Journeyman', 'Apprentice'].includes(m.role));

export default function JobPlans({ db, job }: { db: Database; job: Job }) {
  const { field } = useRole();
  const plans = sortPlans(useList('fieldPlans').data.filter((p) => p.jobId === job.id));
  const [issuing, setIssuing] = useState(false);
  const [showOld, setShowOld] = useState(false);
  const current = plans.filter((p) => p.status === 'Current');
  const old = plans.filter((p) => p.status !== 'Current');
  const crew = crewOf(db, job);
  return (
    <Card title="Drawings for the field" sub="Approved drawings issued to the crew's phones. They open offline, and a new revision replaces the old one."
      actions={!field && <button className="btn btn-primary btn-sm" onClick={() => setIssuing(true)}><Plus size={15} />Issue a drawing</button>}>
      {current.length ? current.map((p) => <PlanRow key={p.id} plan={p} crew={crew} />) : <Empty icon={<FileText />} title="Nothing issued yet">Issue a drawing from the job's documents or a takeoff, and the crew gets it on their phones.</Empty>}
      {old.length > 0 && <button className="btn btn-ghost btn-sm" onClick={() => setShowOld(!showOld)}>{showOld ? 'Hide' : 'Show'} {old.length} replaced or withdrawn</button>}
      {showOld && old.map((p) => <PlanRow key={p.id} plan={p} crew={crew} />)}
      {issuing && <IssueModal job={job} db={db} onClose={() => setIssuing(false)} />}
    </Card>
  );
}

function PlanRow({ plan: p, crew }: { plan: FieldPlan; crew: { id: string; name: string }[] }) {
  const { field, me: member } = useRole();
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const withdraw = useAction(api.fieldPlans.withdraw, { success: 'Withdrawn from the field' });
  const done = useAction(api.fieldPlans.noteDone, { success: 'Updated' });
  const review = useAction(api.fieldPlans.review, { success: 'Marked as checked' });
  const addNote = useAction(api.fieldPlans.addNote, { success: 'Note sent to the office' });
  const seen = new Set(p.reviews.map((r) => r.memberId));
  const waiting = crew.filter((m) => !seen.has(m.id));
  return (
    <div className="daily">
      <div className="row wrap" style={{ gap: 8 }}>
        <b>{p.title}{p.revision ? ` · rev ${p.revision}` : ''}</b>
        <Badge tone={p.status === 'Current' ? 'ok' : 'gray'}>{p.status}</Badge>
        <span className="muted small">Issued {fmtDate(p.issuedAt.slice(0, 10))} by {p.issuedBy} · {p.fileName}</span>
        <span className="grow" />
        <button className="btn btn-sm" onClick={() => openPlan(p).catch((e) => setErr(e instanceof Error ? e.message : 'Could not open it'))}><FileText size={14} />Open</button>
        {field && p.status === 'Current' && member && !seen.has(member.id) && <button className="btn btn-sm" onClick={() => review.run(p.id)}><Check size={14} />I've checked it</button>}
        {!field && p.status === 'Current' && <button className="btn btn-ghost btn-sm" onClick={() => withdraw.run(p.id)}><Undo2 size={14} />Withdraw</button>}
      </div>
      {p.note && <div className="small" style={{ marginTop: 4 }}>{p.note}</div>}
      {err && <div className="small" style={{ color: 'var(--danger)' }}>{err}</div>}
      {p.status === 'Current' && crew.length > 0 && (
        <div className="small muted" style={{ marginTop: 4 }}>
          Checked by {p.reviews.length ? p.reviews.map((r) => r.name).join(', ') : 'nobody yet'}{waiting.length ? ` · waiting on ${waiting.map((m) => m.name).join(', ')}` : ' · whole crew'}
        </div>
      )}
      {p.notes.map((n) => (
        <div key={n.id} className="row wrap small" style={{ gap: 8, marginTop: 6, opacity: n.done ? 0.65 : 1 }}>
          <Badge tone={n.done ? 'ok' : 'warn'}>{n.done ? 'Dealt with' : 'Open'}</Badge>
          <span>{n.page ? `p${n.page}: ` : ''}{n.text}</span>
          <span className="muted">{n.by}, {fmtDate(n.at.slice(0, 10))}{n.done && n.doneBy ? ` · closed by ${n.doneBy}` : ''}</span>
          {!field && <button className="btn btn-ghost btn-sm" onClick={() => done.run(p.id, n.id, !n.done)}>{n.done ? 'Reopen' : 'Mark dealt with'}</button>}
          {n.photos.length > 0 && <PhotoStrip photos={n.photos} />}
        </div>
      ))}
      {p.status === 'Current' && (
        <div className="row" style={{ gap: 6, marginTop: 6 }}>
          <input className="input" placeholder="Add a note on this drawing" value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn btn-sm" disabled={note.trim().length < 3} onClick={async () => { await addNote.run(p.id, { page: null, text: note.trim() }); setNote(''); }}>Add</button>
        </div>
      )}
    </div>
  );
}

function IssueModal({ job, db, onClose }: { job: Job; db: Database; onClose: () => void }) {
  const docs = useQuery({
    queryKey: ['plan-sources', job.id],
    queryFn: async () => {
      const [a, b] = await Promise.all([documentsApi.list({ jobId: job.id, q: '.' }), job.projectId ? documentsApi.list({ projectId: job.projectId, q: '.' }) : Promise.resolve({ documents: [] })]);
      const seen = new Set<string>();
      return [...a.documents, ...b.documents].filter((d) => !seen.has(d.id) && seen.add(d.id));
    },
  });
  const takeoffs = db.takeoffs.filter((t) => t.hasFile && (!job.projectId || t.projectId === job.projectId));
  const [source, setSource] = useState('');
  const [title, setTitle] = useState('');
  const [revision, setRevision] = useState('');
  const [note, setNote] = useState('');
  const issue = useAction(api.fieldPlans.issue, { success: 'Issued to the crew' });
  const pick = (v: string) => {
    setSource(v);
    const [kind, id] = v.split(':');
    const name = kind === 'doc' ? docs.data?.find((d) => d.id === id)?.name : takeoffs.find((t) => t.id === id)?.fileName;
    if (name && !title) setTitle(name.replace(/\.[a-z0-9]{2,5}$/i, ''));
    const t = kind === 'to' ? takeoffs.find((x) => x.id === id) : null;
    if (t?.revision && !revision) setRevision(t.revision);
  };
  const [kind, id] = source.split(':');
  return (
    <Modal open onClose={onClose} title="Issue a drawing to the field" sub={`${job.number} ${job.name}`}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!source || !title.trim() || issue.pending}
        onClick={async () => { await issue.run({ jobId: job.id, ...(kind === 'doc' ? { documentId: id } : { takeoffId: id }), title, revision, note, fileName: kind === 'doc' ? docs.data?.find((d) => d.id === id)?.fileName : undefined }); onClose(); }}>Issue to the crew</button></>}>
      <Field label="Drawing">
        <select className="input" value={source} onChange={(e) => pick(e.target.value)}>
          <option value="">Pick a file</option>
          {(docs.data ?? []).length > 0 && <optgroup label="Job and project documents">{docs.data!.map((d) => <option key={d.id} value={`doc:${d.id}`}>{d.name} (version {d.currentVersion})</option>)}</optgroup>}
          {takeoffs.length > 0 && <optgroup label="Takeoff drawings">{takeoffs.map((t) => <option key={t.id} value={`to:${t.id}`}>{t.fileName}{t.revision ? ` (${t.revision})` : ''}</option>)}</optgroup>}
        </select>
      </Field>
      <Field label="Title the crew sees"><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="E-101 Power Plan" /></Field>
      <Field label="Revision" optional><input className="input" value={revision} onChange={(e) => setRevision(e.target.value)} placeholder="B" /></Field>
      <Field label="Note to the crew" optional><textarea className="input" rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Panel LP-2 moved to the east wall." /></Field>
      <p className="small muted">The file is fixed as it is now. If this drawing was issued before, the old one is marked replaced on every phone.</p>
    </Modal>
  );
}
