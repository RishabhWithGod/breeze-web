// Service calls: short jobs at customer sites, outside estimating. Calls by status with a search across customers,
// sites, store numbers and the work written on each call; the customer sites with their history; and templates for
// repeat calls. Approved work for one customer can be put on one draft invoice.
import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { MapPin, Plus, Receipt, Search, Wrench } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import { searchCalls, serviceTotals } from '@/api/service';
import type { ServiceCall, ServicePriority, ServiceSite, ServiceStatus, ServiceTemplate } from '@/api/types';
import { useLookup } from '@/lib/useLookup';
import { useRole } from '@/lib/role';
import { Badge, Card, Empty, Field, Modal, PageHeader, Seg, Stat, Tabs } from '@/components/ui';
import { fmtDate, money } from '@/lib/format';

export const STATUS_TONE: Record<ServiceStatus, string> = { Open: 'gray', Scheduled: 'info', 'In Progress': 'warn', Done: 'warn', Approved: 'ok', Invoiced: 'ok', Cancelled: 'gray' };
export const statusLabel = (s: ServiceStatus) => (s === 'Done' ? 'Needs review' : s);
const PRIORITY_TONE: Record<ServicePriority, string> = { Routine: 'gray', Urgent: 'warn', Emergency: 'danger' };
export const PriorityBadge = ({ p }: { p: ServicePriority }) => (p === 'Routine' ? null : <Badge tone={PRIORITY_TONE[p]}>{p}</Badge>);
/** Tick the techs going. Easier than a multi-select on a phone. */
export function TechPicker({ value, onChange, members }: { value: string[]; onChange: (ids: string[]) => void; members: { id: string; name: string; role: string }[] }) {
  return <div className="stack" style={{ gap: 4, maxHeight: 180, overflowY: 'auto' }}>{members.map((m) => <label key={m.id} className="row small" style={{ gap: 8 }}>
    <input type="checkbox" checked={value.includes(m.id)} onChange={(e) => onChange(e.target.checked ? [...value, m.id] : value.filter((x) => x !== m.id))} />{m.name} <span className="muted">{m.role}</span></label>)}</div>;
}
export const siteLabel = (s?: Pick<ServiceSite, 'name' | 'storeNumber'>) => (s ? `${s.name}${s.storeNumber ? ` · Store ${s.storeNumber}` : ''}` : '—');

type View = 'calls' | 'sites' | 'templates';
type Tab = 'all' | 'open' | 'Done' | 'Approved' | 'Invoiced';

export default function Service() {
  const [params, setParams] = useSearchParams();
  const view = (params.get('view') as View | null) ?? 'calls';
  const { field } = useRole();
  return (
    <div className="page">
      <PageHeader title="Service calls" sub="Short jobs at customer sites, outside estimating. Approved work goes to invoicing."
        actions={!field && view === 'calls' ? <button className="btn btn-primary" onClick={() => setParams({ new: '1' })}><Plus size={16} />New call</button> : undefined} />
      {!field && <div className="mb16" style={{ marginBottom: 16 }}><Seg value={view} onChange={(v) => setParams(v === 'calls' ? {} : { view: v })} options={[{ key: 'calls', label: 'Calls' }, { key: 'sites', label: 'Customer sites' }, { key: 'templates', label: 'Templates' }]} /></div>}
      {view === 'calls' && <Calls />}
      {view === 'sites' && <Sites />}
      {view === 'templates' && <Templates />}
      <NewCall open={params.get('new') === '1'} onClose={() => setParams({})} siteId={params.get('site') ?? undefined} />
    </div>
  );
}

function Calls() {
  const nav = useNavigate();
  const L = useLookup();
  const { field } = useRole();
  const calls = useList('serviceCalls').data;
  const sites = useList('serviceSites').data;
  const clients = useList('clients').data;
  const account = useAccount().data;
  const [tab, setTab] = useState<Tab>('open');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const bill = useAction(api.serviceCalls.invoice, { success: (i) => `${i.number} drafted` });
  const found = useMemo(() => searchCalls(calls, sites, clients, q), [calls, sites, clients, q]);
  const isOpen = (c: ServiceCall) => c.status === 'Open' || c.status === 'Scheduled' || c.status === 'In Progress';
  const rows = found.filter((c) => tab === 'all' || (tab === 'open' ? isOpen(c) : c.status === tab));
  const rate = (c: ServiceCall) => clients.find((x) => x.id === c.clientId)?.laborRate || account?.company.defaultLaborRate || 0;
  const approved = calls.filter((c) => c.status === 'Approved');
  const picked = calls.filter((c) => sel.includes(c.id));
  const oneClient = new Set(picked.map((c) => c.clientId)).size <= 1;
  const toggle = (id: string) => setSel(sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id]);
  const invoice = async () => { const inv = await bill.run(sel); if (inv) { setSel([]); nav(`/billing/${inv.id}`); } };

  return (
    <>
      {!field && <div className="grid g4 mb16" style={{ marginBottom: 16 }}>
        <Stat label="Open" value={calls.filter(isOpen).length} delta={`${calls.filter((c) => c.status === 'Open').length} not scheduled yet`} />
        <Stat label="Needs review" value={calls.filter((c) => c.status === 'Done').length} tone={calls.some((c) => c.status === 'Done') ? 'warn' : undefined} />
        <Stat label="Approved, not billed" value={money(approved.reduce((a, c) => a + serviceTotals(c, rate(c)).total, 0))} delta={`${approved.length} calls`} />
        <Stat label="Return visits" value={calls.filter((c) => c.callbackOf && c.status !== 'Cancelled').length} delta="calls that followed up earlier work" />
      </div>}
      <Tabs value={tab} onChange={(t) => { setTab(t); setSel([]); }} tabs={[
        { key: 'open', label: 'Open', count: found.filter(isOpen).length }, { key: 'Done', label: 'Needs review', count: found.filter((c) => c.status === 'Done').length },
        { key: 'Approved', label: 'Approved', count: found.filter((c) => c.status === 'Approved').length }, { key: 'Invoiced', label: 'Invoiced', count: found.filter((c) => c.status === 'Invoiced').length },
        { key: 'all', label: 'All', count: found.length }]} />
      <Card pad={false}>
        <div className="toolbar">
          <div className="search" style={{ flex: 1, maxWidth: 420, position: 'relative' }}>
            <Search size={15} style={{ position: 'absolute', left: 10, top: 10, opacity: 0.6 }} />
            <input className="input" style={{ paddingLeft: 32 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search customer, site, store number, address or work done" aria-label="Search service calls" />
          </div>
          {!field && tab === 'Approved' && sel.length > 0 && <div className="row ml-auto" style={{ gap: 8 }}>
            {!oneClient && <span className="small" style={{ color: 'var(--warn)' }}>Pick calls for one customer</span>}
            <button className="btn btn-primary btn-sm" disabled={!oneClient || bill.pending} onClick={invoice}><Receipt size={14} />Invoice {sel.length} call{sel.length === 1 ? '' : 's'}</button>
          </div>}
        </div>
        {rows.length ? <div className="table-wrap"><table className="table">
          <thead><tr>
            {!field && tab === 'Approved' && <th className="sel" />}
            <th>Call</th><th>Customer and site</th><th className="hide-sm">Techs</th><th>When</th>{!field && <th className="num">Value</th>}<th>Status</th>
          </tr></thead>
          <tbody>{rows.map((c) => {
            const s = sites.find((x) => x.id === c.siteId);
            const t = serviceTotals(c, rate(c));
            return <tr key={c.id} className="click" onClick={() => nav(`/service/${c.id}`)}>
              {!field && tab === 'Approved' && <td className="sel" onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={sel.includes(c.id)} onChange={() => toggle(c.id)} aria-label={`Select ${c.number}`} /></td>}
              <td><div className="strong">{c.number} · {c.title}</div><div className="muted small">{c.callbackOf ? 'Return visit · ' : ''}{c.customerRef ? `PO ${c.customerRef}` : ''}</div></td>
              <td>{L.client(c.clientId)?.name ?? clients.find((x) => x.id === c.clientId)?.name}<div className="muted small">{siteLabel(s)}</div></td>
              <td className="hide-sm">{c.techIds.map((id) => L.member(id)?.name).filter(Boolean).join(', ') || <span className="muted">Not assigned</span>}</td>
              <td className="nowrap">{c.scheduledFor ? fmtDate(c.scheduledFor, { weekday: 'short', month: 'short', day: 'numeric' }) : <span className="muted">Not scheduled</span>}<div className="muted small">{t.hours ? `${t.hours} h on site` : ''}</div></td>
              {!field && <td className="num">{t.total ? money(t.total) : '—'}</td>}
              <td><div className="row" style={{ gap: 4 }}><Badge tone={STATUS_TONE[c.status]}>{statusLabel(c.status)}</Badge><PriorityBadge p={c.priority} /></div></td>
            </tr>;
          })}</tbody>
        </table></div> : <Empty icon={<Wrench />} title={q ? 'Nothing matches that search' : 'No calls here'}>{field ? 'Calls you are assigned to show up here.' : 'Open a call with New call.'}</Empty>}
      </Card>
    </>
  );
}

function Sites() {
  const nav = useNavigate();
  const [, setParams] = useSearchParams();
  const sites = useList('serviceSites').data;
  const calls = useList('serviceCalls').data;
  const clients = useList('clients').data;
  const [q, setQ] = useState('');
  const [edit, setEdit] = useState<Partial<ServiceSite> | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = sites.filter((s) => { const hay = `${s.name} ${s.storeNumber} store ${s.storeNumber} ${s.siteCode} ${s.address} ${clients.find((c) => c.id === s.clientId)?.name ?? ''}`.toLowerCase(); return words.every((w) => hay.includes(w)); })
    .sort((a, b) => (clients.find((c) => c.id === a.clientId)?.name ?? '').localeCompare(clients.find((c) => c.id === b.clientId)?.name ?? '') || a.name.localeCompare(b.name));
  const history = open ? calls.filter((c) => c.siteId === open) : [];
  return (
    <div className="grid" style={{ gridTemplateColumns: open ? 'minmax(0,1.3fr) minmax(0,1fr)' : '1fr', alignItems: 'start' }}>
      <Card pad={false} title="Customer sites" sub="Stores, branches and buildings you go back to." actions={<button className="btn btn-primary btn-sm" onClick={() => setEdit({ active: true })}><Plus size={14} />Add site</button>}>
        <div className="toolbar"><input className="input" style={{ maxWidth: 380 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search customer, site, store number or address" aria-label="Search sites" /></div>
        {rows.length ? <div className="table-wrap"><table className="table">
          <thead><tr><th>Customer</th><th>Site</th><th>Store / site id</th><th className="hide-sm">Address</th><th className="num">Calls</th></tr></thead>
          <tbody>{rows.map((s) => <tr key={s.id} className={`click ${open === s.id ? 'on' : ''}`} onClick={() => setOpen(open === s.id ? null : s.id)}>
            <td>{clients.find((c) => c.id === s.clientId)?.name}</td>
            <td className="strong">{s.name}{!s.active && <> <Badge tone="gray">Inactive</Badge></>}</td>
            <td>{s.storeNumber ? `Store ${s.storeNumber}` : '—'}<div className="muted small">{s.siteCode}</div></td>
            <td className="hide-sm">{s.address}{s.geofence ? <div className="muted small"><MapPin size={11} /> Fence {s.geofence.radiusFt} ft</div> : null}</td>
            <td className="num">{calls.filter((c) => c.siteId === s.id).length}</td>
          </tr>)}</tbody>
        </table></div> : <Empty icon={<MapPin />} title={q ? 'No site matches' : 'No sites yet'}>Add the customer's stores or buildings, with their store numbers.</Empty>}
      </Card>
      {open && (() => { const s = sites.find((x) => x.id === open)!; return (
        <Card title={siteLabel(s)} sub={`${clients.find((c) => c.id === s.clientId)?.name} · ${s.address}`} actions={<div className="row" style={{ gap: 6 }}>
          <button className="btn btn-secondary btn-sm" onClick={() => setEdit(s)}>Edit</button>
          <button className="btn btn-primary btn-sm" disabled={!s.active} onClick={() => setParams({ new: '1', site: s.id })}><Plus size={14} />New call</button></div>}>
          {(s.contactName || s.contactPhone) && <div className="small">Contact: {s.contactName} {s.contactPhone}</div>}
          {s.notes && <div className="small muted">{s.notes}</div>}
          <div className="strong mt16">History ({history.length})</div>
          {!history.length && <div className="muted small">No calls at this site yet.</div>}
          <div className="timeline">{history.map((c) => <div className="item" key={c.id}><span className="dot" /><div style={{ flex: 1 }}>
            <Link to={`/service/${c.id}`} onClick={(e) => { e.preventDefault(); nav(`/service/${c.id}`); }}>{c.number} · {c.title}</Link> <Badge tone={STATUS_TONE[c.status]}>{statusLabel(c.status)}</Badge>
            <div className="meta">{fmtDate(c.createdAt.slice(0, 10))}{c.visits.length ? ` · ${c.visits.map((v) => v.workDone).filter(Boolean).join(' / ').slice(0, 160)}` : ''}</div>
          </div></div>)}</div>
        </Card>); })()}
      <SiteModal site={edit} onClose={() => setEdit(null)} />
    </div>
  );
}

function SiteModal({ site, onClose }: { site: Partial<ServiceSite> | null; onClose: () => void }) {
  const clients = useList('clients').data;
  const [v, setV] = useState<Partial<ServiceSite>>({});
  const [key, setKey] = useState<string | null>(null);
  const k = site ? site.id ?? 'new' : null;
  if (k !== key) { setKey(k); setV(site ? { ...site } : {}); }
  const create = useAction(api.serviceSites.create, { success: 'Site added' });
  const update = useAction(api.serviceSites.update, { success: 'Site saved' });
  const g = v.geofence;
  const save = async () => { const r = v.id ? await update.run(v.id, v) : await create.run(v); if (r) onClose(); };
  return (
    <Modal open={!!site} onClose={onClose} title={v.id ? `Edit ${v.name}` : 'Add a customer site'} footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={create.pending || update.pending} onClick={save}>Save</button></>}>
      <div className="stack">
        <Field label="Customer"><select className="select" disabled={!!v.id} value={v.clientId ?? ''} onChange={(e) => setV({ ...v, clientId: e.target.value })}><option value="">Pick a customer</option>{clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="Site name"><input className="input" value={v.name ?? ''} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder="e.g. Corner Mart Clintonville" /></Field>
        <div className="row" style={{ gap: 12 }}>
          <Field label="Store number" optional><input className="input" value={v.storeNumber ?? ''} onChange={(e) => setV({ ...v, storeNumber: e.target.value })} /></Field>
          <Field label="Site id" optional><input className="input" value={v.siteCode ?? ''} onChange={(e) => setV({ ...v, siteCode: e.target.value })} /></Field>
        </div>
        <Field label="Address"><input className="input" value={v.address ?? ''} onChange={(e) => setV({ ...v, address: e.target.value })} /></Field>
        <div className="row" style={{ gap: 12 }}>
          <Field label="Contact" optional><input className="input" value={v.contactName ?? ''} onChange={(e) => setV({ ...v, contactName: e.target.value })} /></Field>
          <Field label="Phone" optional><input className="input" value={v.contactPhone ?? ''} onChange={(e) => setV({ ...v, contactPhone: e.target.value })} /></Field>
        </div>
        <Field label="Geofence" optional hint="Latitude, longitude and radius, so the Field App knows when a tech is on site.">
          <div className="row" style={{ gap: 8 }}>
            <input className="input" type="number" step="0.0001" placeholder="Latitude" value={g?.lat ?? ''} onChange={(e) => setV({ ...v, geofence: e.target.value === '' ? null : { lat: +e.target.value, lng: g?.lng ?? 0, radiusFt: g?.radiusFt ?? 300 } })} aria-label="Latitude" />
            <input className="input" type="number" step="0.0001" placeholder="Longitude" value={g?.lng ?? ''} disabled={!g} onChange={(e) => setV({ ...v, geofence: { ...g!, lng: +e.target.value } })} aria-label="Longitude" />
            <input className="input" type="number" placeholder="Radius ft" value={g?.radiusFt ?? ''} disabled={!g} onChange={(e) => setV({ ...v, geofence: { ...g!, radiusFt: +e.target.value } })} aria-label="Radius in feet" />
          </div>
        </Field>
        <Field label="Notes" optional><textarea className="textarea" value={v.notes ?? ''} onChange={(e) => setV({ ...v, notes: e.target.value })} placeholder="Gate code, hours, where the panels are" /></Field>
        {v.id && <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={v.active !== false} onChange={(e) => setV({ ...v, active: e.target.checked })} />Active (inactive sites can't get new calls)</label>}
      </div>
    </Modal>
  );
}

function Templates() {
  const tpls = useList('serviceTemplates').data;
  const [edit, setEdit] = useState<Partial<ServiceTemplate> | null>(null);
  return (
    <Card pad={false} title="Templates for repeat calls" sub="Write a common call once: its checklist, usual materials and hours." actions={<button className="btn btn-primary btn-sm" onClick={() => setEdit({ checklist: [], materials: [], priority: 'Routine', estHours: 1 })}><Plus size={14} />Add template</button>}>
      {tpls.length ? <div className="table-wrap"><table className="table">
        <thead><tr><th>Template</th><th>Checklist</th><th>Usual materials</th><th className="num">Hours</th></tr></thead>
        <tbody>{tpls.map((t) => <tr key={t.id} className="click" onClick={() => setEdit(t)}>
          <td className="strong">{t.name} <PriorityBadge p={t.priority} /><div className="muted small">{t.description}</div></td>
          <td className="small">{t.checklist.length} steps</td>
          <td className="small">{t.materials.map((m) => `${m.qty} ${m.unit} ${m.description}`).join(', ') || '—'}</td>
          <td className="num">{t.estHours}</td>
        </tr>)}</tbody>
      </table></div> : <Empty icon={<Wrench />} title="No templates yet">Add one for calls you get again and again.</Empty>}
      <TemplateModal tpl={edit} onClose={() => setEdit(null)} />
    </Card>
  );
}

function TemplateModal({ tpl, onClose }: { tpl: Partial<ServiceTemplate> | null; onClose: () => void }) {
  const [v, setV] = useState<Partial<ServiceTemplate>>({});
  const [steps, setSteps] = useState('');
  const [mats, setMats] = useState('');
  const [key, setKey] = useState<string | null>(null);
  const k = tpl ? tpl.id ?? 'new' : null;
  if (k !== key) { setKey(k); setV(tpl ? { ...tpl } : {}); setSteps((tpl?.checklist ?? []).join('\n')); setMats((tpl?.materials ?? []).map((m) => `${m.qty} | ${m.unit} | ${m.description} | ${m.unitCost}`).join('\n')); }
  const create = useAction(api.serviceTemplates.create, { success: 'Template added' });
  const update = useAction(api.serviceTemplates.update, { success: 'Template saved' });
  const remove = useAction(api.serviceTemplates.remove, { success: 'Template removed' });
  const parsed = { ...v, checklist: steps.split('\n').map((s) => s.trim()).filter(Boolean), materials: mats.split('\n').map((l) => l.split('|').map((x) => x.trim())).filter((p) => p.length >= 3 && p[2]).map((p, i) => ({ id: `m-${i}`, qty: +p[0] || 0, unit: p[1] || 'EA', description: p[2], unitCost: +p[3] || 0 })) };
  const save = async () => { const r = v.id ? await update.run(v.id, parsed) : await create.run(parsed); if (r) onClose(); };
  return (
    <Modal open={!!tpl} onClose={onClose} title={v.id ? `Edit ${v.name}` : 'Add a template'} footer={<>{v.id && <button className="btn btn-ghost" style={{ marginRight: 'auto' }} onClick={async () => { if (await remove.run(v.id!)) onClose(); }}>Remove</button>}<button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={create.pending || update.pending} onClick={save}>Save</button></>}>
      <div className="stack">
        <Field label="Name"><input className="input" value={v.name ?? ''} onChange={(e) => setV({ ...v, name: e.target.value })} placeholder="e.g. Parking lot light out" /></Field>
        <Field label="What's usually done" optional><textarea className="textarea" value={v.description ?? ''} onChange={(e) => setV({ ...v, description: e.target.value })} /></Field>
        <div className="row" style={{ gap: 12 }}>
          <Field label="Priority"><select className="select" value={v.priority ?? 'Routine'} onChange={(e) => setV({ ...v, priority: e.target.value as ServicePriority })}>{(['Routine', 'Urgent', 'Emergency'] as const).map((p) => <option key={p}>{p}</option>)}</select></Field>
          <Field label="Usual hours"><input className="input" type="number" min={0} step={0.25} value={v.estHours ?? 0} onChange={(e) => setV({ ...v, estHours: +e.target.value })} /></Field>
        </div>
        <Field label="Checklist" optional hint="One step per line."><textarea className="textarea" rows={4} value={steps} onChange={(e) => setSteps(e.target.value)} /></Field>
        <Field label="Usual materials" optional hint="One per line: quantity | unit | description | unit cost"><textarea className="textarea mono" rows={3} value={mats} onChange={(e) => setMats(e.target.value)} placeholder="1 | EA | LED pole light driver | 68" /></Field>
      </div>
    </Modal>
  );
}

export function NewCall({ open, onClose, siteId, callbackOf }: { open: boolean; onClose: () => void; siteId?: string; callbackOf?: ServiceCall }) {
  const nav = useNavigate();
  const sites = useList('serviceSites').data.filter((s) => s.active);
  const clients = useList('clients').data;
  const tpls = useList('serviceTemplates').data;
  const members = useList('members').data.filter((m) => m.status === 'Active');
  const [v, setV] = useState<{ siteId: string; templateId: string; title: string; description: string; priority: ServicePriority | ''; techIds: string[]; scheduledFor: string; customerRef: string }>({ siteId: '', templateId: '', title: '', description: '', priority: '', techIds: [], scheduledFor: '', customerRef: '' });
  const [was, setWas] = useState(false);
  if (open !== was) { setWas(open); if (open) setV({ siteId: callbackOf?.siteId ?? siteId ?? '', templateId: '', title: '', description: '', priority: '', techIds: callbackOf?.techIds ?? [], scheduledFor: '', customerRef: callbackOf?.customerRef ?? '' }); }
  const create = useAction(api.serviceCalls.create, { success: (c) => `${c.number} opened` });
  const tpl = tpls.find((t) => t.id === v.templateId);
  const save = async () => {
    const c = await create.run({ ...v, templateId: v.templateId || null, callbackOf: callbackOf?.id ?? null, priority: v.priority || undefined, scheduledFor: v.scheduledFor || null });
    if (c) { onClose(); nav(`/service/${c.id}`); }
  };
  return (
    <Modal open={open} onClose={onClose} title={callbackOf ? `Return visit for ${callbackOf.number}` : 'New service call'} sub={callbackOf ? 'Linked to the earlier call, at the same site.' : undefined}
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!v.siteId || create.pending} onClick={save}>Open call</button></>}>
      <div className="stack">
        <Field label="Site"><select className="select" value={v.siteId} disabled={!!callbackOf} onChange={(e) => setV({ ...v, siteId: e.target.value })}>
          <option value="">Pick a customer site</option>
          {clients.filter((c) => sites.some((s) => s.clientId === c.id)).map((c) => <optgroup key={c.id} label={c.name}>{sites.filter((s) => s.clientId === c.id).map((s) => <option key={s.id} value={s.id}>{siteLabel(s)}</option>)}</optgroup>)}
        </select></Field>
        {!sites.length && <div className="muted small">No sites yet. Add them under Customer sites first.</div>}
        {!callbackOf && <Field label="Template" optional><select className="select" value={v.templateId} onChange={(e) => setV({ ...v, templateId: e.target.value })}><option value="">None, write it out</option>{tpls.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>}
        <Field label="What's the call for" hint={tpl ? `Left blank, it's "${tpl.name}", with the template's checklist and materials.` : callbackOf ? `Left blank, it's "Return visit: ${callbackOf.title}".` : undefined}><input className="input" value={v.title} onChange={(e) => setV({ ...v, title: e.target.value })} /></Field>
        <Field label="Details" optional><textarea className="textarea" value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} placeholder="What the customer reported" /></Field>
        <div className="row" style={{ gap: 12 }}>
          <Field label="Priority"><select className="select" value={v.priority} onChange={(e) => setV({ ...v, priority: e.target.value as ServicePriority })}><option value="">{callbackOf ? 'Urgent (return visit)' : tpl ? `${tpl.priority} (template)` : 'Routine'}</option>{(['Routine', 'Urgent', 'Emergency'] as const).map((p) => <option key={p}>{p}</option>)}</select></Field>
          <Field label="Customer PO" optional><input className="input" value={v.customerRef} onChange={(e) => setV({ ...v, customerRef: e.target.value })} /></Field>
        </div>
        <div className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
          <Field label="Techs" optional><TechPicker value={v.techIds} onChange={(techIds) => setV({ ...v, techIds })} members={members} /></Field>
          <Field label="Date" optional hint="With a tech and a date, the call is scheduled."><input className="input" type="date" value={v.scheduledFor} onChange={(e) => setV({ ...v, scheduledFor: e.target.value })} /></Field>
        </div>
      </div>
    </Modal>
  );
}
