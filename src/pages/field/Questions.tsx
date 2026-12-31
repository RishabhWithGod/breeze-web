// Field questions (RFIs): what the crew asked, what the office answered, and which drawing it was about. The crew
// asks from the phone or here; the office answers, and the answer stays with the job.
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, HelpCircle, Plus, Send } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import { isLate, searchQuestions, sortQuestions, waitingDays } from '@/api/rfi';
import type { FieldQuestion, QuestionStatus } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { useRole } from '@/lib/role';
import { Badge, Card, Empty, Field, Modal, PageHeader, SearchInput, Seg, Stat } from '@/components/ui';
import { fmtDate, timeAgo, today } from '@/lib/format';

const TONE: Record<QuestionStatus, string | undefined> = { Open: 'warn', Answered: 'info', Closed: undefined };

export default function Questions() {
  const L = useLookup();
  const { field } = useRole();
  const [params, setParams] = useSearchParams();
  const qs = useList('fieldQuestions').data;
  const [tab, setTab] = useState<'open' | 'all'>('open');
  const [search, setSearch] = useState('');
  const [asking, setAsking] = useState(false);
  const selected = params.get('q');

  const shown = useMemo(() => {
    const base = tab === 'open' ? qs.filter((q) => q.status !== 'Closed') : qs;
    return sortQuestions(searchQuestions(base, L.jobs, L.members, search));
  }, [qs, tab, search, L.jobs, L.members]);
  const open = qs.filter((q) => q.status === 'Open');
  const blocking = open.filter((q) => q.blocking);

  return (
    <div className="page">
      <PageHeader title="Field questions" sub="Questions from the field about a job or a drawing. Every answer is kept with the job."
        actions={<button className="btn btn-primary" onClick={() => setAsking(true)}><Plus size={16} />Ask a question</button>} />
      <div className="grid g4">
        <Stat label="Waiting for an answer" value={open.length} tone={open.length ? 'warn' : undefined} />
        <Stat label="Crew held up" value={blocking.length} tone={blocking.length ? 'danger' : undefined} delta={blocking.length ? "can't carry on" : 'nothing blocked'} />
        <Stat label="Past the need-by date" value={open.filter((q) => isLate(q, today())).length} tone={open.some((q) => isLate(q, today())) ? 'danger' : undefined} />
        <Stat label="Answered and closed" value={qs.filter((q) => q.status === 'Closed').length} />
      </div>
      <div className="row wrap mt16" style={{ gap: 10 }}>
        <Seg options={[{ key: 'open', label: `Open (${qs.filter((q) => q.status !== 'Closed').length})` }, { key: 'all', label: `All (${qs.length})` }]} value={tab} onChange={setTab} />
        <SearchInput value={search} onChange={setSearch} placeholder="Search questions, jobs, drawings" />
      </div>
      {shown.length ? <div className="mt16">{shown.map((q) => (
        <QuestionCard key={q.id} q={q} open={selected === q.id} onToggle={() => setParams(selected === q.id ? {} : { q: q.id })} canAnswer={!field} />
      ))}</div> : <Card className="mt16"><Empty icon={<HelpCircle />} title={search ? 'No questions match' : 'No questions'}>{search ? 'Try fewer words.' : 'The crew can ask from the phone, and the office answers here.'}</Empty></Card>}
      <AskModal open={asking} onClose={() => setAsking(false)} />
    </div>
  );
}

function QuestionCard({ q, open, onToggle, canAnswer }: { q: FieldQuestion; open: boolean; onToggle: () => void; canAnswer: boolean }) {
  const L = useLookup();
  const [draft, setDraft] = useState(q.answer);
  const answer = useAction(api.fieldQuestions.answer, { success: 'Answer sent to the crew' });
  const close = useAction(api.fieldQuestions.close, { success: (x) => (x.status === 'Closed' ? 'Question closed' : 'Question reopened') });
  const job = L.jobs.find((j) => j.id === q.jobId);
  const late = isLate(q, today());
  return (
    <Card className="mb16">
      <div className="row between wrap" style={{ gap: 8, cursor: 'pointer' }} onClick={onToggle}>
        <div>
          <div className="row" style={{ gap: 8 }}>
            <span className="strong">{q.number}</span>
            <Badge tone={TONE[q.status]}>{q.status}</Badge>
            {q.blocking && q.status !== 'Closed' && <Badge tone="danger">Crew held up</Badge>}
            {late && <Badge tone="danger">Needed {fmtDate(q.needBy!)}</Badge>}
          </div>
          <div className="small muted mt8">
            {job ? <Link to={`/jobs/${job.id}`} onClick={(e) => e.stopPropagation()}>{job.number} {job.name}</Link> : 'Job'}
            {q.documentName ? ` · ${q.documentName}${q.page ? `, page ${q.page}` : ''}` : ''}
            {' · '}{L.member(q.askedById)?.name ?? 'The crew'} asked {timeAgo(q.createdAt)}
            {q.status === 'Open' && ` · waiting ${waitingDays(q)} day${waitingDays(q) === 1 ? '' : 's'}`}
          </div>
        </div>
        <button className="btn btn-secondary btn-sm" onClick={(e) => { e.stopPropagation(); onToggle(); }}>{open ? 'Hide' : 'Open'}</button>
      </div>
      <p style={{ marginTop: 10, marginBottom: 0, whiteSpace: 'pre-wrap' }}>{q.question}</p>
      {q.answer && !open && <div className="alert ok mt12"><CheckCircle2 size={16} /><div><b>{q.answeredBy}:</b> {q.answer}</div></div>}
      {open && <>
        {q.photos.length > 0 && <div className="row wrap mt12" style={{ gap: 8 }}>
          {q.photos.map((p) => <img key={p.id} src={p.dataUrl} alt={p.name} style={{ width: 120, height: 90, objectFit: 'cover', borderRadius: 8 }} />)}
        </div>}
        {canAnswer ? <div className="mt16">
          <Field label={q.answer ? 'Answer (sent to the crew)' : 'Answer'}>
            <textarea className="input" rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Tell the crew what to do" />
          </Field>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn btn-primary btn-sm" disabled={!draft.trim() || q.status === 'Closed'} onClick={() => answer.run(q.id, draft)}><Send size={15} />{q.answer ? 'Change the answer' : 'Send the answer'}</button>
            {q.status === 'Answered' && <button className="btn btn-secondary btn-sm" onClick={() => close.run(q.id, false)}>Close</button>}
            {q.status === 'Closed' && <button className="btn btn-secondary btn-sm" onClick={() => close.run(q.id, true)}>Reopen</button>}
          </div>
        </div> : q.answer ? <div className="alert ok mt12"><CheckCircle2 size={16} /><div><b>{q.answeredBy}:</b> {q.answer}</div></div>
          : <div className="alert warn mt12"><AlertTriangle size={16} />Waiting for the office to answer.</div>}
        <div className="timeline mt16">{q.history.map((h, i) => (
          <div className="item" key={i}><span className="dot" /><div><div className="small">{h.text}</div><div className="meta">{h.by} · {timeAgo(h.at)}</div></div></div>
        ))}</div>
      </>}
    </Card>
  );
}

function AskModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const L = useLookup();
  const [jobId, setJobId] = useState('');
  const [question, setQuestion] = useState('');
  const [documentName, setDocumentName] = useState('');
  const [page, setPage] = useState('');
  const [needBy, setNeedBy] = useState('');
  const [blocking, setBlocking] = useState(false);
  const ask = useAction(api.fieldQuestions.create, { success: (q) => `${q.number} sent to the office` });
  const live = L.jobs.filter((j) => j.status !== 'Completed');
  return (
    <Modal open={open} onClose={onClose} title="Ask a question"
      footer={<>
        <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!jobId || question.trim().length < 10} onClick={async () => { await ask.run({ jobId, question, documentName, page: page || null, needBy: needBy || null, blocking }); onClose(); }}>Send to the office</button>
      </>}>
      <Field label="Job"><select className="select" value={jobId} onChange={(e) => setJobId(e.target.value)}><option value="">Pick a job</option>{live.map((j) => <option key={j.id} value={j.id}>{j.number} {j.name}</option>)}</select></Field>
      <Field label="Question"><textarea className="input" rows={4} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="What do you need to know? Say where on the job it is." /></Field>
      <div className="row wrap" style={{ gap: 10 }}>
        <Field label="Drawing or document (optional)"><input className="input" value={documentName} onChange={(e) => setDocumentName(e.target.value)} placeholder="E-101 Power plan" /></Field>
        <Field label="Page"><input className="input" style={{ width: 90 }} value={page} onChange={(e) => setPage(e.target.value)} inputMode="numeric" /></Field>
        <Field label="Needed by"><input className="input" type="date" value={needBy} onChange={(e) => setNeedBy(e.target.value)} /></Field>
      </div>
      <label className="check row" style={{ gap: 8 }}>
        <input type="checkbox" checked={blocking} onChange={(e) => setBlocking(e.target.checked)} />
        <span>The crew can't carry on until this is answered</span>
      </label>
    </Modal>
  );
}
