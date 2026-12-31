import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { FilePen, Plus, Trash2, PenLine, FileDiff, Printer } from 'lucide-react';
import api from '@/api';
import { useAction, useSnapshot } from '@/api/hooks';
import { coTotals } from '@/api/calc';
import type { COMaterial, Photo, TMTicket } from '@/api/types';
import { Badge, Card, Empty, Field, PageHeader, Spinner, useConfirm } from '@/components/ui';
import { PhotoInput, PhotoStrip, SignaturePad } from '@/components/field';
import { fmtDate, fmtDateTime, money, num, today, uid } from '@/lib/format';
import { useRole } from '@/lib/role';

const n = (v: string) => Number(v.replace(/[^0-9.]/g, '')) || 0;

/** New T&M ticket: what the GC asked for, who worked on it, what material went in. */
export function TMNew() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const { data: db } = useSnapshot();
  const create = useAction(api.tmTickets.create, { success: (t) => `${t.number} started` });
  const [jobId, setJobId] = useState(params.get('job') ?? '');
  const [date, setDate] = useState(today());
  const [description, setDescription] = useState('');
  const [labor, setLabor] = useState<TMTicket['labor']>([]);
  const [materials, setMaterials] = useState<COMaterial[]>([]);
  const [photos, setPhotos] = useState<Photo[]>([]);
  if (!db) return <div className="page"><Spinner /></div>;
  const job = db.jobs.find((j) => j.id === jobId);
  const crew = job ? db.members.filter((m) => job.memberIds.includes(m.id)) : [];
  const save = async () => {
    const t = await create.run({ jobId, date, description, labor: labor.filter((l) => l.hours > 0), materials: materials.filter((m) => m.description && m.qty > 0), photos });
    if (t) nav(`/tm/${t.id}`, { replace: true });
  };
  return (
    <div className="page" style={{ maxWidth: 860 }}>
      <PageHeader crumbs={[...(job ? [[job.name, `/jobs/${job.id}?tab=field`] as [string, string]] : []), ['New T&M ticket']]} title="New T&M ticket" sub="Write it up while the GC's super is still on site, then get it signed." />
      <div className="stack">
        <Card>
          <div className="grid g2">
            <Field label="Job"><select className="select" value={jobId} onChange={(e) => { setJobId(e.target.value); setLabor([]); }}>
              <option value="">Choose a job</option>{db.jobs.filter((j) => j.status !== 'Completed').map((j) => <option key={j.id} value={j.id}>{j.number} {j.name}</option>)}
            </select></Field>
            <Field label="Date of work"><input type="date" className="input" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></Field>
          </div>
          <Field label="Work requested" className="mt16"><textarea className="textarea" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Relocate 2 receptacles behind the new casework at the super's direction." /></Field>
        </Card>
        <Card title="Labor" actions={job && <button className="btn btn-ghost btn-sm" onClick={() => setLabor([...labor, { memberId: crew.find((m) => !labor.some((l) => l.memberId === m.id))?.id ?? crew[0]?.id ?? '', hours: 1 }])}><Plus size={14} />Add worker</button>}>
          {labor.length ? labor.map((l, i) => (
            <div className="row mb8" key={i} style={{ marginBottom: 8 }}>
              <select className="select" value={l.memberId} onChange={(e) => setLabor(labor.map((x, j) => (j === i ? { ...x, memberId: e.target.value } : x)))} aria-label="Worker">{crew.map((m) => <option key={m.id} value={m.id}>{m.name} · {m.role}</option>)}</select>
              <input className="input mono" style={{ width: 90, textAlign: 'right' }} value={l.hours} onChange={(e) => setLabor(labor.map((x, j) => (j === i ? { ...x, hours: n(e.target.value) } : x)))} aria-label="Hours" /><span className="muted">h</span>
              <button className="btn btn-ghost btn-sm" onClick={() => setLabor(labor.filter((_, j) => j !== i))} aria-label="Remove worker"><Trash2 size={14} /></button>
            </div>
          )) : <div className="muted small">{job ? 'Add each worker and their hours on this extra work.' : 'Pick a job first.'}</div>}
        </Card>
        <Card title="Material" actions={<button className="btn btn-ghost btn-sm" onClick={() => setMaterials([...materials, { id: uid('cm-'), description: '', qty: 1, unit: 'EA', unitCost: 0 }])}><Plus size={14} />Add material</button>}>
          {materials.length ? materials.map((m) => {
            const set = (p: Partial<COMaterial>) => setMaterials(materials.map((x) => (x.id === m.id ? { ...x, ...p } : x)));
            return <div className="row mb8" key={m.id} style={{ marginBottom: 8 }}>
              <input className="input" list="tm-items" value={m.description} placeholder="Item" aria-label="Material" onChange={(e) => {
                const c = db.commodities.find((x) => x.name === e.target.value);
                set(c ? { description: c.name, unit: c.unit, unitCost: c.unitCost } : { description: e.target.value });
              }} />
              <input className="input mono" style={{ width: 80, textAlign: 'right' }} value={m.qty} onChange={(e) => set({ qty: n(e.target.value) })} aria-label="Quantity" />
              <span className="muted small" style={{ width: 28 }}>{m.unit}</span>
              <button className="btn btn-ghost btn-sm" onClick={() => setMaterials(materials.filter((x) => x.id !== m.id))} aria-label="Remove material"><Trash2 size={14} /></button>
            </div>;
          }) : <div className="muted small">Pick from the price list so the change order is priced right.</div>}
          <datalist id="tm-items">{db.commodities.map((c) => <option key={c.id} value={c.name} />)}</datalist>
        </Card>
        <Card title="Photos"><PhotoInput value={photos} onChange={setPhotos} /></Card>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Link className="btn btn-secondary" to={job ? `/jobs/${job.id}?tab=field` : '/jobs'}>Cancel</Link>
          <button className="btn btn-primary" disabled={!jobId || create.pending} onClick={save}><PenLine size={15} />Save and get signature</button>
        </div>
      </div>
    </div>
  );
}

export default function TMDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const confirm = useConfirm();
  const { field, can } = useRole();
  const { data: db } = useSnapshot();
  const sign = useAction(api.tmTickets.sign, { success: 'Ticket signed' });
  const convert = useAction(api.tmTickets.convert, { success: (co) => `${co.number} created and submitted` });
  const remove = useAction(api.tmTickets.remove, { success: 'Ticket deleted' });
  const [sig, setSig] = useState({ name: '', title: '', dataUrl: '' });
  if (!db) return <div className="page"><Spinner /></div>;
  const tm = db.tmTickets.find((t) => t.id === id);
  if (!tm) return <div className="page"><Empty icon={<FilePen />} title="T&M ticket not found" action={<Link className="btn btn-secondary" to="/jobs">Back to jobs</Link>} /></div>;
  const job = db.jobs.find((j) => j.id === tm.jobId);
  const co = db.changeOrders.find((c) => c.id === tm.coId);
  const est = db.estimates.find((e) => job?.estimateIds.includes(e.id));
  const rate = est?.laborRate ?? db.account?.company.defaultLaborRate ?? 50;
  const hours = tm.labor.reduce((a, l) => a + l.hours, 0);
  const priced = coTotals({ materials: tm.materials, laborHours: hours, laborRate: rate, markupPct: 15 });

  return (
    <div className="page" style={{ maxWidth: 860 }}>
      <PageHeader crumbs={[...(job ? [[job.name, `/jobs/${job.id}?tab=field`] as [string, string]] : []), [tm.number]]} title={`${tm.number} · Time and material`} badge={<Badge>{tm.status}</Badge>}
        sub={`${fmtDate(tm.date)} · written by ${tm.createdBy}`}
        actions={<>
          {tm.status === 'Signed' && !field && <button className="btn btn-primary" disabled={convert.pending} onClick={() => convert.run(tm.id)}><FileDiff size={15} />Convert to change order</button>}
          {co && !field && <Link className="btn btn-secondary" to={`/change-orders/${co.id}`}><FileDiff size={15} />Open {co.number}</Link>}
          {tm.status === 'Draft' && <button className="btn btn-ghost" aria-label="Delete ticket" onClick={async () => { if (await confirm({ title: `Delete ${tm.number}?`, confirmLabel: 'Delete', danger: true }) && await remove.run(tm.id)) nav(job ? `/jobs/${job.id}?tab=field` : '/jobs'); }}><Trash2 size={15} /></button>}
          <button className="btn btn-secondary" onClick={() => window.print()}><Printer size={15} />Print</button>
        </>} />
      <div className="stack">
        <Card title="Work performed"><p>{tm.description}</p><div className="mt16"><PhotoStrip photos={tm.photos} /></div></Card>
        <div className="grid g2">
          <Card pad={false} title="Labor">
            <table className="table"><tbody>{tm.labor.map((l, i) => <tr key={i}><td>{db.members.find((m) => m.id === l.memberId)?.name}</td><td className="num">{num(l.hours, 1)} h</td></tr>)}</tbody>
              <tfoot><tr><td><b>Total</b></td><td className="num"><b>{num(hours, 1)} h</b></td></tr></tfoot></table>
          </Card>
          <Card pad={false} title="Material">
            {tm.materials.length ? <table className="table"><tbody>{tm.materials.map((m) => <tr key={m.id}><td>{m.description}</td><td className="num">{num(m.qty)} {m.unit}</td></tr>)}</tbody></table> : <div className="card-body muted small">None.</div>}
          </Card>
        </div>
        {tm.status !== 'Draft' && tm.signature ? (
          <Card title="Signed">
            <div className="row wrap" style={{ gap: 24, alignItems: 'flex-end' }}>
              <img src={tm.signature.dataUrl} alt={`Signature of ${tm.signature.name}`} className="sig-img" />
              <div><b>{tm.signature.name}</b><div className="muted small">{tm.signature.title}<br />{fmtDateTime(tm.signature.at)}</div></div>
            </div>
            {tm.status === 'Signed' && !field && <div className="alert info mt16"><div>Priced at {money(rate)}/h and 15% markup, this ticket comes to <strong>{money(priced.sell)}</strong>. Converting it creates a submitted change order you can adjust before the client approves.</div></div>}
          </Card>
        ) : !can('signTM') ? (
          <Card title="Customer signature"><p className="muted small">Your foreman collects the GC's signature on this ticket.</p></Card>
        ) : (
          <Card title="Customer signature" sub="Hand the device to the GC's superintendent. Their signature confirms the work was requested and performed.">
            <div className="grid g2">
              <Field label="Name"><input className="input" value={sig.name} onChange={(e) => setSig({ ...sig, name: e.target.value })} placeholder="Mike Duran" /></Field>
              <Field label="Title and company"><input className="input" value={sig.title} onChange={(e) => setSig({ ...sig, title: e.target.value })} placeholder="Superintendent, Ruscilli" /></Field>
            </div>
            <div className="mt16"><SignaturePad onChange={(dataUrl) => setSig((s) => ({ ...s, dataUrl }))} /></div>
            <div className="row mt16" style={{ justifyContent: 'flex-end' }}>
              <button className="btn btn-primary" disabled={!sig.dataUrl || !sig.name || sign.pending} onClick={() => sign.run(tm.id, sig)}><PenLine size={15} />Accept signature</button>
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
