// One service call: where and for whom, who's going and when, the visits with real times, the checklist, materials,
// notes and photos, then the supervisor review and the invoice it went on. Return visits link both ways.
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Check, CornerUpLeft, Play, Plus, Receipt, Trash2, Wrench, X } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import { serviceTotals, visitHours } from '@/api/service';
import type { COMaterial, ServiceCall, ServicePriority } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { useRole } from '@/lib/role';
import { PhotoInput, PhotoStrip } from '@/components/field';
import { Badge, Card, Empty, Field, Kv, Modal, PageHeader, Stat } from '@/components/ui';
import { fmtDate, fmtDateTime, money, num, to12h, today, uid } from '@/lib/format';
import { NewCall, PriorityBadge, siteLabel, STATUS_TONE, statusLabel, TechPicker } from './Service';

export default function ServiceCallDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const L = useLookup();
  const { field, me, role } = useRole();
  const calls = useList('serviceCalls').data;
  const sites = useList('serviceSites').data;
  const clients = useList('clients').data;
  const members = useList('members').data.filter((m) => m.status === 'Active');
  const invoices = useList('invoices').data;
  const account = useAccount().data;
  const c = calls.find((x) => x.id === id);
  const [visit, setVisit] = useState<{ techId: string; date: string; start: string; end: string; breakMin: number; workDone: string } | null>(null);
  const [why, setWhy] = useState<{ kind: 'cancel' | 'reopen' | 'sendBack'; text: string } | null>(null);
  const [callback, setCallback] = useState(false);
  const [notes, setNotes] = useState('');
  const [mats, setMats] = useState<COMaterial[]>([]);
  useEffect(() => { if (c) { setNotes(c.notes); setMats(c.materials); } }, [c?.id, c?.notes, c?.materials]); // eslint-disable-line react-hooks/exhaustive-deps

  const update = useAction(api.serviceCalls.update, { success: 'Saved' });
  const addVisit = useAction(api.serviceCalls.addVisit, { success: 'Visit recorded' });
  const removeVisit = useAction(api.serviceCalls.removeVisit, { success: 'Visit removed' });
  const setStatus = useAction(api.serviceCalls.setStatus, { success: (x) => `${x.number}: ${statusLabel(x.status).toLowerCase()}` });
  const review = useAction(api.serviceCalls.review, { success: (x) => (x.status === 'Approved' ? 'Approved for billing' : 'Sent back to the tech') });
  const bill = useAction(api.serviceCalls.invoice, { success: (i) => `${i.number} drafted` });

  if (!c) return <div className="page"><Empty icon={<Wrench />} title="Service call not found" action={<Link className="btn btn-secondary" to="/service">Back to service calls</Link>} /></div>;
  const site = sites.find((s) => s.id === c.siteId);
  const client = clients.find((x) => x.id === c.clientId);
  const rate = client?.laborRate || account?.company.defaultLaborRate || 0;
  const t = serviceTotals(c, rate);
  const locked = c.status === 'Approved' || c.status === 'Invoiced' || c.status === 'Cancelled';
  const office = !field;
  const supervisor = office || role === 'Foreman';
  const mine = !!me && c.techIds.includes(me.id);
  const canWork = !locked && (office || role === 'Foreman' || mine);
  const prev = c.callbackOf ? calls.find((x) => x.id === c.callbackOf) : undefined;
  const followUps = calls.filter((x) => x.callbackOf === c.id);
  const inv = c.invoiceId ? invoices.find((i) => i.id === c.invoiceId) : undefined;
  const openChecks = c.checklist.filter((i) => !i.done).length;
  const matsChanged = JSON.stringify(mats) !== JSON.stringify(c.materials);
  const newVisit = () => setVisit({ techId: mine ? me!.id : c.techIds[0] ?? '', date: today(), start: '08:00', end: '10:00', breakMin: 0, workDone: '' });
  const setCheck = (k: number, done: boolean) => update.run(c.id, { checklist: c.checklist.map((x, i) => (i === k ? { ...x, done } : x)) });

  return (
    <div className="page">
      <PageHeader crumbs={[['Service calls', '/service'], [c.number]]} title={`${c.number} · ${c.title}`}
        badge={<span className="row" style={{ gap: 4 }}><Badge tone={STATUS_TONE[c.status]}>{statusLabel(c.status)}</Badge><PriorityBadge p={c.priority} /></span>}
        sub={<>{client?.name} · {siteLabel(site)} · {site?.address}</>}
        actions={<>
          {canWork && (c.status === 'Open' || c.status === 'Scheduled') && <button className="btn btn-secondary" onClick={() => setStatus.run(c.id, 'In Progress')}><Play size={15} />Start</button>}
          {canWork && c.status === 'In Progress' && <button className="btn btn-primary" onClick={() => setStatus.run(c.id, 'Done')}><Check size={15} />Mark done</button>}
          {supervisor && c.status === 'Done' && !(field && mine) && <>
            <button className="btn btn-secondary" onClick={() => setWhy({ kind: 'sendBack', text: '' })}><CornerUpLeft size={15} />Send back</button>
            <button className="btn btn-success" onClick={() => review.run(c.id, true)}><Check size={15} />Approve work</button>
          </>}
          {office && c.status === 'Approved' && <button className="btn btn-primary" disabled={bill.pending} onClick={async () => { const i = await bill.run([c.id]); if (i) nav(`/billing/${i.id}`); }}><Receipt size={15} />Invoice</button>}
          {office && (c.status === 'Approved' || c.status === 'Invoiced' || c.status === 'Done') && <button className="btn btn-secondary" onClick={() => setCallback(true)}><Plus size={15} />Return visit</button>}
          {office && ['Open', 'Scheduled'].includes(c.status) && <button className="btn btn-ghost" onClick={() => setWhy({ kind: 'cancel', text: '' })}>Cancel call</button>}
          {office && c.status === 'Cancelled' && <button className="btn btn-secondary" onClick={() => setStatus.run(c.id, 'Open')}>Reopen</button>}
        </>} />

      {c.status === 'Done' && <div className="alert warn" style={{ marginBottom: 16 }}><Check size={16} /><div>The tech marked this done. {supervisor ? 'Check the visits, materials and photos, then approve it for billing or send it back.' : 'Waiting for a foreman or the office to review it.'}</div></div>}
      {c.review && !c.review.approved && c.status === 'In Progress' && <div className="alert danger" style={{ marginBottom: 16 }}><CornerUpLeft size={16} /><div><b>Sent back by {c.review.by}</b>{c.review.note}</div></div>}
      {prev && <div className="alert info" style={{ marginBottom: 16 }}><CornerUpLeft size={16} /><div>Return visit for <Link to={`/service/${prev.id}`}>{prev.number} · {prev.title}</Link> ({statusLabel(prev.status).toLowerCase()}).</div></div>}

      <div className="grid g4">
        <Stat label="Hours on site" value={num(t.hours, 2)} delta={`${c.visits.length} visit${c.visits.length === 1 ? '' : 's'}`} />
        {office ? <Stat label="Labor" value={money(t.labor)} delta={`at ${money(rate)}/hr (customer rate)`} /> : <Stat label="Checklist" value={`${c.checklist.length - openChecks}/${c.checklist.length}`} />}
        {office ? <Stat label="Materials" value={money(t.material)} delta={`${c.materials.length} lines at cost`} /> : <Stat label="Materials" value={c.materials.length} delta="lines" />}
        {office ? <Stat label="To bill" value={money(t.total)} tone={c.status === 'Approved' ? 'ok' : undefined} delta={inv ? `On ${inv.number} (${inv.status.toLowerCase()})` : c.status === 'Approved' ? 'Ready to invoice' : 'After approval'} /> : <Stat label="When" value={c.scheduledFor ? fmtDate(c.scheduledFor, { month: 'short', day: 'numeric' }) : '—'} />}
      </div>

      <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,1.5fr) minmax(0,1fr)', alignItems: 'start' }}>
        <div className="stack">
          <Card title="Visits" sub="One line per trip, with the real times on site." actions={canWork && c.techIds.length ? <button className="btn btn-secondary btn-sm" onClick={newVisit}><Plus size={14} />Record a visit</button> : undefined}>
            {!c.techIds.length && <div className="muted small">Assign a tech first.</div>}
            {!c.visits.length && c.techIds.length > 0 && <div className="muted small">No visits yet.</div>}
            <div className="timeline">{[...c.visits].sort((a, b) => (b.date + b.start).localeCompare(a.date + a.start)).map((v) => <div className="item" key={v.id}><span className="dot" /><div style={{ flex: 1 }}>
              <div className="row between"><b>{L.member(v.techId)?.name} · {fmtDate(v.date, { weekday: 'short', month: 'short', day: 'numeric' })}, {to12h(v.start)} – {to12h(v.end)}</b>
                {canWork && (supervisor || v.techId === me?.id) && <button className="btn btn-ghost btn-icon btn-sm" aria-label="Remove visit" onClick={() => removeVisit.run(c.id, v.id)}><Trash2 size={14} /></button>}</div>
              <div className="meta">{num(visitHours(v), 2)} h{v.breakMin ? ` (${v.breakMin} min break)` : ''}</div>
              <div>{v.workDone}</div>
            </div></div>)}</div>
          </Card>
          <Card title="Checklist" sub={c.checklist.length ? `${c.checklist.length - openChecks} of ${c.checklist.length} done` : undefined}>
            {!c.checklist.length && <div className="muted small">No checklist on this call.</div>}
            {c.checklist.map((i, k) => <label key={k} className="row small" style={{ gap: 8, padding: '4px 0' }}><input type="checkbox" checked={i.done} disabled={!canWork || update.pending} onChange={(e) => setCheck(k, e.target.checked)} />{i.text}</label>)}
          </Card>
          <Card title="Materials used" actions={canWork && matsChanged ? <button className="btn btn-primary btn-sm" disabled={update.pending} onClick={() => update.run(c.id, { materials: mats })}>Save materials</button> : undefined}>
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Item</th><th className="num">Qty</th><th>Unit</th>{office && <th className="num">Cost</th>}{canWork && <th />}</tr></thead>
              <tbody>{mats.map((m, k) => <tr key={m.id}>
                <td>{canWork ? <input className="input" value={m.description} onChange={(e) => setMats(mats.map((x, i) => (i === k ? { ...x, description: e.target.value } : x)))} aria-label="Item" /> : m.description}</td>
                <td className="num">{canWork ? <input className="input" type="number" min={0} step="any" style={{ width: 80 }} value={m.qty} onChange={(e) => setMats(mats.map((x, i) => (i === k ? { ...x, qty: +e.target.value } : x)))} aria-label="Quantity" /> : num(m.qty)}</td>
                <td>{canWork ? <input className="input" style={{ width: 70 }} value={m.unit} onChange={(e) => setMats(mats.map((x, i) => (i === k ? { ...x, unit: e.target.value } : x)))} aria-label="Unit" /> : m.unit}</td>
                {office && <td className="num">{canWork ? <input className="input" type="number" min={0} step="0.01" style={{ width: 90 }} value={m.unitCost} onChange={(e) => setMats(mats.map((x, i) => (i === k ? { ...x, unitCost: +e.target.value } : x)))} aria-label="Unit cost" /> : money(m.unitCost)}</td>}
                {canWork && <td><button className="btn btn-ghost btn-icon btn-sm" aria-label="Remove line" onClick={() => setMats(mats.filter((_, i) => i !== k))}><X size={14} /></button></td>}
              </tr>)}</tbody>
            </table></div>
            {!mats.length && <div className="muted small card-body">No materials.</div>}
            {canWork && <button className="btn btn-ghost btn-sm mt8" onClick={() => setMats([...mats, { id: uid('m-'), description: '', qty: 1, unit: 'EA', unitCost: 0 }])}><Plus size={14} />Add material</button>}
            {field && <div className="muted small mt8">Prices come from the office price list.</div>}
          </Card>
          <Card title="Notes and photos" actions={canWork && notes !== c.notes ? <button className="btn btn-primary btn-sm" onClick={() => update.run(c.id, { notes })}>Save notes</button> : undefined}>
            {canWork ? <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What you found, what's left, anything for the next visit" /> : <p>{c.notes || <span className="muted">No notes.</span>}</p>}
            <div className="mt16">{canWork ? <PhotoInput value={c.photos} onChange={(p) => update.run(c.id, { photos: p })} max={12} /> : <PhotoStrip photos={c.photos} />}</div>
          </Card>
        </div>
        <div className="stack">
          <Card title="Call">
            <Kv cols1 items={[['Customer', client ? <Link to={`/clients/${client.id}`}>{client.name}</Link> : '—'], ['Site', siteLabel(site)], ['Site id', site?.siteCode || '—'], ['Address', site?.address ?? '—'],
              ['Site contact', site?.contactName ? `${site.contactName} ${site.contactPhone}` : '—'], ['Customer PO', c.customerRef || '—'], ['Details', c.description || '—']]} />
          </Card>
          {office && !locked ? <Card title="Who and when">
            <div className="stack">
              <Field label="Techs"><TechPicker value={c.techIds} onChange={(techIds) => update.run(c.id, { techIds })} members={members} /></Field>
              <Field label="Date"><input className="input" type="date" value={c.scheduledFor ?? ''} onChange={(e) => update.run(c.id, { scheduledFor: e.target.value || null })} /></Field>
              <Field label="Priority"><select className="select" value={c.priority} onChange={(e) => update.run(c.id, { priority: e.target.value as ServicePriority })}>{(['Routine', 'Urgent', 'Emergency'] as const).map((p) => <option key={p}>{p}</option>)}</select></Field>
              <Field label="Customer PO"><input className="input" defaultValue={c.customerRef} onBlur={(e) => { if (e.target.value !== c.customerRef) update.run(c.id, { customerRef: e.target.value }); }} /></Field>
            </div>
          </Card> : <Card title="Who and when"><Kv cols1 items={[['Techs', c.techIds.map((x) => L.member(x)?.name).join(', ') || 'Not assigned'], ['Date', c.scheduledFor ? fmtDate(c.scheduledFor) : 'Not scheduled']]} /></Card>}
          {(c.review || inv) && <Card title="Review and billing">
            {c.review && <div className="small">{c.review.approved ? 'Approved' : 'Sent back'} by {c.review.by}, {fmtDateTime(c.review.at)}{c.review.note ? `: ${c.review.note}` : ''}</div>}
            {inv && office && <div className="small mt8">Billed on <Link to={`/billing/${inv.id}`}>{inv.number}</Link> ({inv.status.toLowerCase()}).</div>}
          </Card>}
          {followUps.length > 0 && <Card title="Return visits">{followUps.map((x) => <div key={x.id} className="small"><Link to={`/service/${x.id}`}>{x.number} · {x.title}</Link> <Badge tone={STATUS_TONE[x.status]}>{statusLabel(x.status)}</Badge></div>)}</Card>}
          <Card title="History">
            <div className="timeline">{c.history.map((h, i) => <div className="item" key={i}><span className="dot" /><div><div>{h.text}</div><div className="meta">{h.by} · {fmtDateTime(h.at)}</div></div></div>)}</div>
          </Card>
        </div>
      </div>

      <Modal open={!!visit} onClose={() => setVisit(null)} title="Record a visit" size="narrow" sub="The real times on site. Overlapping visits by the same tech are refused."
        footer={<><button className="btn btn-secondary" onClick={() => setVisit(null)}>Cancel</button><button className="btn btn-primary" disabled={!visit?.workDone.trim() || addVisit.pending} onClick={async () => { if (visit && (await addVisit.run(c.id, visit))) setVisit(null); }}>Save visit</button></>}>
        {visit && <div className="stack">
          <Field label="Tech"><select className="select" value={visit.techId} disabled={!supervisor} onChange={(e) => setVisit({ ...visit, techId: e.target.value })}>{c.techIds.map((x) => <option key={x} value={x}>{L.member(x)?.name}</option>)}</select></Field>
          <div className="row" style={{ gap: 10 }}>
            <Field label="Date"><input className="input" type="date" value={visit.date} onChange={(e) => setVisit({ ...visit, date: e.target.value })} /></Field>
            <Field label="Arrived"><input className="input" type="time" value={visit.start} onChange={(e) => setVisit({ ...visit, start: e.target.value })} /></Field>
            <Field label="Left"><input className="input" type="time" value={visit.end} onChange={(e) => setVisit({ ...visit, end: e.target.value })} /></Field>
            <Field label="Break (min)"><input className="input" type="number" min={0} value={visit.breakMin} onChange={(e) => setVisit({ ...visit, breakMin: Math.max(0, +e.target.value || 0) })} /></Field>
          </div>
          <Field label="Work done"><textarea className="textarea" value={visit.workDone} onChange={(e) => setVisit({ ...visit, workDone: e.target.value })} placeholder="What you found and what you did" /></Field>
        </div>}
      </Modal>
      <Modal open={!!why} onClose={() => setWhy(null)} size="narrow" title={why?.kind === 'cancel' ? 'Cancel this call' : 'Send the work back'} sub={why?.kind === 'sendBack' ? 'The call goes back to in progress, with your note for the tech.' : undefined}
        footer={<><button className="btn btn-secondary" onClick={() => setWhy(null)}>Back</button><button className="btn btn-danger" disabled={!why || why.text.trim().length < 3} onClick={async () => {
          if (!why) return;
          const ok = why.kind === 'sendBack' ? await review.run(c.id, false, why.text.trim()) : await setStatus.run(c.id, 'Cancelled', why.text.trim());
          if (ok) setWhy(null);
        }}>{why?.kind === 'cancel' ? 'Cancel call' : 'Send back'}</button></>}>
        <Field label="Why"><textarea className="textarea" value={why?.text ?? ''} onChange={(e) => why && setWhy({ ...why, text: e.target.value })} placeholder={why?.kind === 'sendBack' ? 'e.g. Add a photo of the fixture working' : 'e.g. Customer fixed it themselves'} /></Field>
      </Modal>
      <NewCall open={callback} onClose={() => setCallback(false)} callbackOf={c as ServiceCall} />
    </div>
  );
}
