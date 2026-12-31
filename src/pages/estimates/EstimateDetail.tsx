import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ChevronDown, ChevronRight, Copy, HardHat, Plus, Printer, Send, Trash2, Check, X, Lock, Calculator, ScanLine, Boxes, FileText, Pencil, History } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import { assemblyCost, estimateTotals, LABOR_FACTORS, lineLaborHours } from '@/api/calc';
import type { Commodity, Estimate, EstimateAdjustments, EstimateLine, LaborFactorKey, LostReason } from '@/api/types';
import { compareVersions, fromTakeoff } from '@/api/estimating';
import { parseWire, wireFamily } from '@/api/catalog';
import { useLookup } from '@/lib/useLookup';
import { Badge, Card, Empty, Field, matchItems, Menu, Modal, PageHeader, Tabs, useConfirm } from '@/components/ui';
import { Breakdown, ProposalEditor } from './EstimateExtras';
import { fmtAddress, fmtDate, fmtDateTime, fmtPhone, money, num, uid } from '@/lib/format';

const SECTIONS = ['Conduit & Fittings', 'Wire', 'Devices', 'Lighting', 'Equipment', 'Grounding', 'Other'];

export default function EstimateDetail() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const confirm = useConfirm();
  const L = useLookup();
  const { data: account } = useAccount();
  const server = useList('estimates').data.find((e) => e.id === id);
  const commodities = useList('commodities').data;
  const [draft, setDraft] = useState<Estimate | null>(null);
  const [saving, setSaving] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [adding, setAdding] = useState(false);
  const [view, setView] = useState<'lines' | 'breakdown' | 'proposal' | 'versions'>('lines');
  const [overriding, setOverriding] = useState<EstimateLine | null>(null);
  const [losing, setLosing] = useState(false);
  const timer = useRef<number>();
  const dirty = useRef(false);
  // Bumped on every edit. A save that finishes after newer edits must not mark the page clean, or the reload
  // that follows the save would put back the older copy and wipe what was typed in the meantime.
  const rev = useRef(0);

  const save = useAction(api.estimates.update);
  const setStatus = useAction(api.estimates.setStatus, { success: (e) => `${e.number} marked ${e.status.toLowerCase()}` });
  const outcome = useAction(api.estimates.setOutcome, { success: (e) => (e.status === 'Approved' ? `${e.number} won` : `${e.number} recorded as lost`) });
  const dup = useAction(api.estimates.duplicate, { success: (e) => `Copied to ${e.number}` });
  const remove = useAction(api.estimates.remove, { success: 'Estimate deleted' });
  const saveVersion = useAction(api.estimates.saveVersion, { success: 'Version saved' });
  const restore = useAction(api.estimates.restoreVersion, { success: 'Went back to that version. What was there is saved as a version too.' });

  useEffect(() => { if (server && !dirty.current) setDraft(server); }, [server]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  if (!server || !draft) return <div className="page"><Empty icon={<Calculator />} title={server === undefined ? 'Loading…' : 'Estimate not found'} action={<Link className="btn btn-secondary" to="/estimates">Back to estimates</Link>} /></div>;

  const locked = !!draft.jobId;
  const tot = estimateTotals(draft);
  const project = L.project(draft.projectId);
  const client = L.clientOfProject(draft.projectId);

  const change = (patch: Partial<Estimate>) => {
    if (locked && (patch.lines || patch.laborRate !== undefined || patch.markupPct !== undefined || patch.adjustments !== undefined)) return;
    const next = { ...draft, ...patch };
    setDraft(next);
    dirty.current = true;
    const mine = ++rev.current;
    setSaving('saving');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(async () => {
      if (locked) await save.run(id, { proposal: next.proposal, dueDate: next.dueDate });
      else await save.run(id, { lines: next.lines, laborRate: next.laborRate, markupPct: next.markupPct, taxPct: next.taxPct, title: next.title, dueDate: next.dueDate, proposal: next.proposal, adjustments: next.adjustments ?? {} });
      if (mine !== rev.current) return; // newer edits are waiting for their own save
      dirty.current = false;
      setSaving('saved');
    }, 500);
  };
  const setLine = (lid: string, patch: Partial<EstimateLine>) => change({ lines: draft.lines.map((l) => (l.id === lid ? { ...l, ...patch } : l)) });
  const delLine = (lid: string) => change({ lines: draft.lines.filter((l) => l.id !== lid) });
  const numIn = (v: string) => Math.max(0, parseFloat(v.replace(/[^0-9.]/g, '')) || 0);

  const sections = [...new Set([...SECTIONS.filter((s) => draft.lines.some((l) => l.section === s)), ...draft.lines.map((l) => l.section)])];
  const isOpen = (s: string) => open[s] ?? sections.length <= 3;
  const allOpen = sections.every(isOpen);

  return (
    <div className="page">
      <PageHeader crumbs={[['Estimates', '/estimates'], [draft.number]]} title={`Estimate ${draft.number}`} badge={<Badge>{draft.status}</Badge>}
        sub={<>{project && <Link to={`/projects/${project.id}`}>{project.name}</Link>} · {client?.name} · created {fmtDate(draft.createdAt)}
          {!locked && <span className="muted small"> · {saving === 'saving' ? 'Saving…' : saving === 'saved' ? 'All changes saved' : 'Changes save automatically'}</span>}</>}
        actions={<>
          {draft.status === 'Draft' && <button className="btn btn-secondary" onClick={() => setStatus.run(id, 'Sent')}><Send size={15} />Mark as sent</button>}
          {(draft.status === 'Draft' || draft.status === 'Sent') && <>
            <button className="btn btn-secondary" onClick={() => setLosing(true)}><X size={15} />Lost</button>
            <button className="btn btn-success" onClick={() => outcome.run(id, true)}><Check size={15} />Won</button>
          </>}
          <Link className="btn btn-secondary" to={`/estimates/${id}/proposal`}><FileText size={15} />Proposal</Link>
          {draft.status === 'Approved' && !draft.jobId && <Link className="btn btn-primary" to={`/jobs/new?estimate=${id}`}><HardHat size={15} />Create job</Link>}
          {draft.jobId && <Link className="btn btn-secondary" to={`/jobs/${draft.jobId}`}><HardHat size={15} />Open job</Link>}
          <button className="btn btn-ghost btn-icon" onClick={() => window.print()} title="Print or save as PDF" aria-label="Print"><Printer size={17} /></button>
          <Menu>
            <button onClick={async () => { const e = await dup.run(id); if (e) nav(`/estimates/${e.id}`); }}><Copy size={15} />Duplicate</button>
            <button onClick={() => { const label = window.prompt('Name this version (for example: Before value engineering)'); if (label !== null) void saveVersion.run(id, label); }}><History size={15} />Save a version</button>
            {draft.status === 'Declined' && <button onClick={() => setStatus.run(id, 'Draft')}>Reopen as draft</button>}
            {!locked && <button className="danger" onClick={async () => { if (await confirm({ title: `Delete ${draft.number}?`, confirmLabel: 'Delete', danger: true }) && (await remove.run(id))) nav('/estimates'); }}><Trash2 size={15} />Delete</button>}
          </Menu>
        </>} />

      <div className="print-only" style={{ marginBottom: 20 }}>
        <h2>{account?.company.name}</h2>
        <div>{[fmtAddress(account?.company), fmtPhone(account?.company.phone)].filter(Boolean).join(' · ')}</div>
        <div className="mt8">Prepared for {client?.name} · {project?.name} · {project?.address}</div>
      </div>

      {locked && <div className="alert info mb16" style={{ marginBottom: 16 }}><Lock size={16} /><div>This estimate is on job {L.job(draft.jobId)?.number}, so its lines are locked. Add new scope with a <Link to={`/change-orders/new?job=${draft.jobId}`}>change order</Link>.</div></div>}

      {draft.status === 'Declined' && draft.outcome?.reason && <div className="alert danger mb16" style={{ marginBottom: 16 }}><X size={16} /><div>Lost on {fmtDate(draft.outcome.at)}: {draft.outcome.reason}{draft.outcome.note ? `. ${draft.outcome.note}` : ''}</div></div>}

      <Tabs value={view} onChange={setView} tabs={[{ key: 'lines', label: 'Line items', count: draft.lines.length }, { key: 'breakdown', label: 'Breakdown' }, { key: 'proposal', label: 'Proposal' }, { key: 'versions', label: 'Versions & history', count: draft.versions?.length ?? 0 }]} />

      {view === 'breakdown' && <Breakdown estimate={draft} />}
      {view === 'versions' && <Versions estimate={draft} locked={locked} busy={restore.pending} onRestore={async (vid) => { if (await confirm({ title: 'Go back to this version?', body: 'The lines, rates and added costs go back to that version. What is there now is saved as a version first.', confirmLabel: 'Go back' })) { dirty.current = false; await restore.run(id, vid); } }} />}
      {view === 'proposal' && <ProposalEditor estimate={draft} total={tot.total} onChange={(proposal) => change({ proposal })} />}

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) 320px', alignItems: 'start', display: view === 'lines' ? undefined : 'none' }}>
        <div className="stack">
          <Card pad>
            <div className="grid g4" style={{ alignItems: 'start' }}>
              <Field label="Title" className="span2"><input className="input" value={draft.title} disabled={locked} onChange={(e) => change({ title: e.target.value })} /></Field>
              <Field label="Bid due" optional><input type="date" className="input" value={draft.dueDate ?? ''} onChange={(e) => change({ dueDate: e.target.value || undefined })} /></Field>
              <Field label="Labor rate" hint={client ? `${client.name}'s rate: ${money(client.laborRate)}` : undefined}>
                <div className="input-group"><span className="pre">$</span><input className="input has-pre has-post mono" disabled={locked} value={draft.laborRate} onChange={(e) => change({ laborRate: numIn(e.target.value) })} /><span className="post">/hr</span></div>
              </Field>
              <div className="grid g2" style={{ gap: 8 }}>
                <Field label="Markup"><div className="input-group"><input className="input has-post mono" disabled={locked} value={draft.markupPct} onChange={(e) => change({ markupPct: numIn(e.target.value) })} /><span className="post">%</span></div></Field>
                <Field label="Tax"><div className="input-group"><input className="input has-post mono" disabled={locked} value={draft.taxPct} onChange={(e) => change({ taxPct: numIn(e.target.value) })} /><span className="post">%</span></div></Field>
              </div>
            </div>
            {draft.takeoffId && <div className="muted small mt16"><ScanLine size={13} /> Built from the reviewed takeoff <Link to={`/takeoffs/${draft.takeoffId}`}>view takeoff</Link>. Quantities came from the drawing; prices from your price list. Changing a quantity from the drawing asks for a reason.</div>}
          </Card>
          <Adjustments value={draft.adjustments ?? {}} locked={locked} onChange={(adjustments) => change({ adjustments })} />

          <div className="row between">
            <h2>Line items <span className="muted small">({draft.lines.length})</span></h2>
            <div className="row">
              <button className="btn btn-ghost btn-sm no-print" onClick={() => setOpen(Object.fromEntries(sections.map((s) => [s, !allOpen])))}>{allOpen ? 'Collapse all' : 'Expand all'}</button>
              {!locked && <button className="btn btn-secondary btn-sm no-print" onClick={() => setAdding(true)}><Plus size={15} />Add line</button>}
            </div>
          </div>

          {!draft.lines.length && <Card><Empty icon={<Calculator />} title="No lines yet" action={!locked && <button className="btn btn-primary" onClick={() => setAdding(true)}>Add a line</button>}>Add items from your price list, or custom lines for anything else.</Empty></Card>}

          {sections.map((s) => {
            const lines = draft.lines.filter((l) => l.section === s);
            const st = estimateTotals({ ...draft, lines, markupPct: 0, taxPct: 0, adjustments: undefined });
            return (
              <Card key={s} pad={false}>
                <button className="card-head" style={{ width: '100%', border: 0, background: 'none', cursor: 'pointer', borderBottom: isOpen(s) ? '1px solid var(--border)' : 0, color: 'inherit', textAlign: 'left' }} onClick={() => setOpen({ ...open, [s]: !isOpen(s) })}>
                  <div className="row">{isOpen(s) ? <ChevronDown size={17} /> : <ChevronRight size={17} />}<div><h3>{s}</h3><div className="muted small">{lines.length} line{lines.length === 1 ? '' : 's'} · {num(st.laborHours, 1)} labor hrs</div></div></div>
                  <b className="mono">{money(st.cost)}</b>
                </button>
                {isOpen(s) && (
                  <div className="table-wrap"><table className="table">
                    <thead><tr><th className="est-desc">Description</th><th>Area</th><th className="num">Qty</th><th className="num">Unit cost</th><th className="num hide-sm">Labor hrs/unit</th><th>Condition</th><th className="num">Material</th><th className="num hide-sm">Labor</th>{!locked && <th />}</tr></thead>
                    <tbody>{lines.map((l) => (
                      <tr key={l.id}>
                        <td className="est-desc" title={l.description}>{locked ? l.description : <input className="input input-sm" style={{ width: '100%' }} value={l.description} onChange={(e) => setLine(l.id, { description: e.target.value })} aria-label="Description" />}{l.assemblyId && <div className="muted small row" style={{ gap: 4, marginTop: 3 }}><Boxes size={12} />Assembly</div>}
                          {l.trace && <div className="muted small" style={{ marginTop: 3 }} title={l.trace.detail}><ScanLine size={11} /> {l.trace.source === 'calc' ? 'Worked out from the circuit runs' : l.trace.source === 'ai' ? 'Counted on the drawing' : l.trace.source === 'manual' ? 'Measured by hand on the drawing' : 'From the takeoff'}</div>}
                          {!locked && <WireOptions line={l} commodities={commodities} onPick={(c) => setLine(l.id, { commodityId: c.id, description: c.name, unitCost: c.unitCost, laborHours: c.laborHours })} />}</td>
                        <td>{locked ? (l.area ?? '—') : <input className="input input-sm" style={{ width: 130 }} list="est-areas" value={l.area ?? ''} placeholder="Area" onChange={(e) => setLine(l.id, { area: e.target.value || undefined })} aria-label="Area" />}</td>
                        <td className="num"><div className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>{locked || fromTakeoff(l) ? num(l.qty, l.qty % 1 ? 2 : 0) : <input className="input input-sm mono" style={{ width: 80, textAlign: 'right' }} value={l.qty} onChange={(e) => setLine(l.id, { qty: numIn(e.target.value) })} aria-label="Quantity" />}<span className="muted small">{l.unit}</span>
                          {!locked && fromTakeoff(l) && <button className="btn btn-ghost btn-icon btn-sm no-print" title="Change the quantity from the drawing" aria-label="Change quantity" onClick={() => setOverriding(l)}><Pencil size={13} /></button>}</div>
                          {l.override && <div className="muted small" title={`${l.override.reason} (${l.override.by})`}>takeoff {num(l.override.from)} · {l.override.reason}</div>}</td>
                        <td className="num">{locked ? money(l.unitCost) : <input className="input input-sm mono" style={{ width: 90, textAlign: 'right' }} value={l.unitCost} onChange={(e) => setLine(l.id, { unitCost: numIn(e.target.value) })} aria-label="Unit cost" />}</td>
                        <td className="num hide-sm">{locked ? l.laborHours : <input className="input input-sm mono" style={{ width: 76, textAlign: 'right' }} value={l.laborHours} onChange={(e) => setLine(l.id, { laborHours: numIn(e.target.value) })} aria-label="Labor hours per unit" />}</td>
                        <td>{locked ? LABOR_FACTORS[l.factor ?? 'standard'].label : <select className="select input-sm" style={{ width: 150 }} value={l.factor ?? 'standard'} onChange={(e) => setLine(l.id, { factor: e.target.value as LaborFactorKey })} aria-label="Labor condition">
                          {Object.entries(LABOR_FACTORS).map(([k, f]) => <option key={k} value={k}>{f.label}{f.pct ? ` +${f.pct}%` : ''}</option>)}</select>}</td>
                        <td className="num">{money(l.qty * l.unitCost)}</td>
                        <td className="num hide-sm">{money(lineLaborHours(l) * draft.laborRate)}</td>
                        {!locked && <td className="right"><button className="btn btn-ghost btn-icon btn-sm" onClick={() => delLine(l.id)} aria-label="Delete line"><Trash2 size={14} /></button></td>}
                      </tr>
                    ))}</tbody>
                  </table></div>
                )}
              </Card>
            );
          })}
        </div>

        <div className="card card-pad" style={{ position: 'sticky', top: 80 }}>
          <h2>Totals</h2>
          {[
            ['Material', money(tot.material)],
            [`Labor (${num(tot.laborHours, 1)} hrs × ${money(draft.laborRate)})`, money(tot.labor)],
            ...(tot.materialAdj ? [[`Material escalation (${draft.adjustments?.materialAdjustPct}%)`, money(tot.materialAdj)]] : []),
            ...(tot.burden ? [[`Labor burden (${draft.adjustments?.burdenPct}%)`, money(tot.burden)]] : []),
            ...(tot.overhead ? [[`Overhead (${draft.adjustments?.overheadPct}%)`, money(tot.overhead)]] : []),
            ...(tot.generalConditions ? [['General conditions', money(tot.generalConditions)]] : []),
            ...(tot.allowances ? [['Allowances', money(tot.allowances)]] : []),
            ['Cost', money(tot.cost)],
            [`Markup (${draft.markupPct}%)`, money(tot.markup)],
            [`Tax (${draft.taxPct}%)`, money(tot.tax)],
          ].map(([a, b]) => <div className="list-row" key={a}><span className="muted">{a}</span><span className="ml-auto mono">{b}</span></div>)}
          <div className="list-row"><b>Estimate total</b><b className="ml-auto mono" style={{ fontSize: 20 }}>{money(tot.total)}</b></div>
          <div className="muted small mt8">Gross margin {tot.total ? ((tot.markup / tot.total) * 100).toFixed(1) : '0.0'}% · {money(tot.markup)}</div>
          {draft.status === 'Approved' && !draft.jobId && <Link className="btn btn-primary btn-block mt16" to={`/jobs/new?estimate=${id}`}><HardHat size={15} />Turn into a job</Link>}
          {draft.status !== 'Approved' && !draft.jobId && <p className="muted small mt16">Once the client approves, mark it approved to turn it into a job.</p>}
        </div>
      </div>
      <datalist id="est-areas">{[...new Set(['Level 1', 'Level 2', 'Roof', 'Site', ...draft.lines.map((l) => l.area).filter(Boolean) as string[]])].map((a) => <option key={a} value={a} />)}</datalist>
      <OverrideModal line={overriding} onClose={() => setOverriding(null)} onSave={(qty, reason) => {
        const l = overriding!;
        setLine(l.id, { qty, override: { from: l.override?.from ?? l.qty, reason, by: account?.user.name ?? '', at: new Date().toISOString() } });
        setOverriding(null);
      }} />
      <AddLine open={adding} onClose={() => setAdding(false)} onAdd={(l) => { change({ lines: [...draft.lines, l] }); setOpen({ ...open, [l.section]: true }); }} />
      {losing && <LostModal onClose={() => setLosing(false)} onSave={async (reason, note) => { if (await outcome.run(id, false, reason, note)) setLosing(false); }} />}
    </div>
  );
}

/** Size and solid/stranded pickers for a wire line. Switching swaps in that wire's price list item and price. */
function WireOptions({ line, commodities, onPick }: { line: EstimateLine; commodities: Commodity[]; onPick: (c: Commodity) => void }) {
  const cur = commodities.find((c) => c.id === line.commodityId);
  const spec = parseWire(cur?.name ?? line.description);
  if (!spec) return null;
  const fam = wireFamily(commodities, spec.type);
  const sizes = [...new Set(fam.map((f) => f.spec.size))];
  const find = (size: string, strand: string) => fam.find((f) => f.spec.size === size && f.spec.strand === strand)?.item ?? (strand ? undefined : fam.find((f) => f.spec.size === size)?.item);
  const go = (size: string, strand: string) => { const c = find(size, strand) ?? find(size, strand === 'Solid' ? 'Stranded' : 'Solid') ?? find(size, ''); if (c) onPick(c); };
  return (
    <div className="row no-print" style={{ gap: 6, marginTop: 4 }}>
      <select className="select input-sm" style={{ width: 110 }} value={spec.size} onChange={(e) => go(e.target.value, spec.strand)} aria-label="Wire size">
        {!sizes.includes(spec.size) && <option>{spec.size}</option>}
        {sizes.map((s) => <option key={s}>{s}</option>)}
      </select>
      <div className="seg seg-sm">{(['Solid', 'Stranded'] as const).map((s) => { const c = find(spec.size, s); return (
        <button key={s} type="button" className={spec.strand === s ? 'on' : ''} disabled={!c} title={c ? `${c.name} · ${money(c.unitCost)}/${c.unit}` : `No ${spec.size} ${spec.type} ${s} on your price list yet`} onClick={() => go(spec.size, s)}>{s}</button>
      ); })}</div>
    </div>
  );
}

function AddLine({ open, onClose, onAdd }: { open: boolean; onClose: () => void; onAdd: (l: EstimateLine) => void }) {
  const commodities = useList('commodities').data;
  const assemblies = useList('assemblies').data;
  const [mode, setMode] = useState<'list' | 'assembly' | 'custom'>('list');
  const [aid, setAid] = useState('');
  const [q, setQ] = useState('');
  const [cid, setCid] = useState('');
  const [qty, setQty] = useState('1');
  const [section, setSection] = useState('Other');
  const [custom, setCustom] = useState({ description: '', unit: 'EA', unitCost: '', laborHours: '0' });
  const [err, setErr] = useState('');
  useEffect(() => { if (open) { setQ(''); setCid(''); setQty('1'); setErr(''); setCustom({ description: '', unit: 'EA', unitCost: '', laborHours: '0' }); } }, [open]);
  const c = commodities.find((x) => x.id === cid);
  const matches = matchItems(commodities, q).slice(0, 40);
  const sectionFor = (cat: string) => ({ Breakers: 'Equipment', Panels: 'Equipment', Equipment: 'Equipment', Conductors: 'Wire', Conduit: 'Conduit & Fittings', Fittings: 'Conduit & Fittings', Grounding: 'Grounding', Devices: 'Devices', Lighting: 'Lighting' } as Record<string, string>)[cat] ?? 'Other';
  const add = () => {
    const n = parseFloat(qty);
    if (!(n > 0)) return setErr('Enter a quantity above 0');
    if (mode === 'assembly') {
      const a = assemblies.find((x) => x.id === aid);
      if (!a) return setErr('Pick an assembly');
      const ac = assemblyCost(a, commodities);
      onAdd({ id: uid('l-'), section: a.section, description: a.name, commodityId: null, assemblyId: a.id, qty: n, unit: a.unit, unitCost: Math.round(ac.material * 100) / 100, laborHours: Math.round(ac.laborHours * 1000) / 1000 });
    } else if (mode === 'list') {
      if (!c) return setErr('Pick an item');
      onAdd({ id: uid('l-'), section: sectionFor(c.category), description: c.name, commodityId: c.id, qty: n, unit: c.unit, unitCost: c.unitCost, laborHours: c.laborHours });
    } else {
      if (custom.description.trim().length < 2) return setErr('Describe the line');
      if (!(parseFloat(custom.unitCost) >= 0)) return setErr('Enter a unit cost');
      onAdd({ id: uid('l-'), section, description: custom.description.trim(), commodityId: null, qty: n, unit: custom.unit || 'EA', unitCost: parseFloat(custom.unitCost), laborHours: parseFloat(custom.laborHours) || 0 });
    }
    onClose();
  };
  return (
    <Modal open={open} onClose={onClose} title="Add line" footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" onClick={add}>Add line</button></>}>
      <div className="stack">
        <div className="seg"><button className={mode === 'list' ? 'on' : ''} onClick={() => setMode('list')}>Price list</button><button className={mode === 'assembly' ? 'on' : ''} onClick={() => setMode('assembly')}>Assembly</button><button className={mode === 'custom' ? 'on' : ''} onClick={() => setMode('custom')}>Custom line</button></div>
        {mode === 'assembly' ? (
          <div className="card" style={{ maxHeight: 300, overflowY: 'auto' }}>
            {assemblies.map((a) => { const ac = assemblyCost(a, commodities); return (
              <label key={a.id} className="list-row" style={{ padding: '8px 12px', cursor: 'pointer', background: aid === a.id ? 'var(--brand-50)' : undefined }}>
                <input type="radio" checked={aid === a.id} onChange={() => setAid(a.id)} />
                <div style={{ flex: 1 }}><div className="strong small">{a.name}</div><div className="muted small">{a.parts.length} parts · {num(ac.laborHours, 2)} labor hrs</div></div>
                <span className="mono small">{money(ac.material)}/{a.unit}</span>
              </label>
            ); })}
            {!assemblies.length && <div className="muted card-body">No assemblies yet. Build them on the <Link to="/commodities?tab=assemblies">price list</Link>.</div>}
          </div>
        ) : mode === 'list' ? <>
          <input className="input" placeholder="Type to search, e.g. “12 stranded” or “2 EMT”…" autoFocus value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="card" style={{ maxHeight: 260, overflowY: 'auto' }}>
            {matches.map((x) => (
              <label key={x.id} className="list-row" style={{ padding: '8px 12px', cursor: 'pointer', background: cid === x.id ? 'var(--brand-50)' : undefined }}>
                <input type="radio" checked={cid === x.id} onChange={() => setCid(x.id)} />
                <div style={{ flex: 1 }}><div className="strong small">{x.name}</div><div className="muted small">{x.category}</div></div>
                <span className="mono small">{money(x.unitCost)}/{x.unit}</span>
              </label>
            ))}
            {!matches.length && <div className="muted card-body">No matches.</div>}
          </div>
        </> : <>
          <Field label="Description"><input className="input" value={custom.description} onChange={(e) => setCustom({ ...custom, description: e.target.value })} /></Field>
          <div className="grid g3">
            <Field label="Unit"><input className="input" value={custom.unit} onChange={(e) => setCustom({ ...custom, unit: e.target.value.toUpperCase() })} /></Field>
            <Field label="Unit cost"><input className="input" inputMode="decimal" value={custom.unitCost} onChange={(e) => setCustom({ ...custom, unitCost: e.target.value })} /></Field>
            <Field label="Labor hrs/unit"><input className="input" inputMode="decimal" value={custom.laborHours} onChange={(e) => setCustom({ ...custom, laborHours: e.target.value })} /></Field>
          </div>
          <Field label="Section"><select className="select" value={section} onChange={(e) => setSection(e.target.value)}>{SECTIONS.map((s) => <option key={s}>{s}</option>)}</select></Field>
        </>}
        <Field label="Quantity"><input className="input" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
        {err && <div className="alert danger">{err}</div>}
      </div>
    </Modal>
  );
}

const REASONS: LostReason[] = ['Price', 'Scope', 'Schedule', 'Relationship', 'No decision', 'Other'];
function LostModal({ onClose, onSave }: { onClose: () => void; onSave: (r: LostReason, note: string) => void }) {
  const [reason, setReason] = useState<LostReason>('Price');
  const [note, setNote] = useState('');
  return (
    <Modal open onClose={onClose} title="Record a lost bid" footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-danger" onClick={() => onSave(reason, note)}>Mark lost</button></>}>
      <div className="stack">
        <Field label="Main reason" hint="Feeds the win/loss numbers on the bid board.">
          <div className="row wrap" style={{ gap: 6 }}>{REASONS.map((r) => <button type="button" key={r} className={`chip ${reason === r ? 'on' : ''}`} onClick={() => setReason(r)}>{r}</button>)}</div>
        </Field>
        <Field label="What happened" optional><textarea className="textarea" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Awarded to a competitor about 6% lower." /></Field>
      </div>
    </Modal>
  );
}

/** A new quantity for a line that came off the drawing, and why. The drawing's number is kept beside it. */
function OverrideModal({ line, onClose, onSave }: { line: EstimateLine | null; onClose: () => void; onSave: (qty: number, reason: string) => void }) {
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState('');
  useEffect(() => { if (line) { setQty(String(line.qty)); setReason(''); } }, [line]);
  if (!line) return null;
  const base = line.override?.from ?? line.qty;
  const n = parseFloat(qty);
  const back = n === base;
  const ok = n >= 0 && (back || reason.trim().length >= 3);
  return (
    <Modal open onClose={onClose} title="Change a quantity from the drawing" sub={line.description}
      footer={<><button className="btn btn-secondary" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!ok} onClick={() => onSave(n, reason.trim())}>{back ? 'Use the drawing\'s quantity' : 'Save change'}</button></>}>
      <div className="stack">
        <div className="muted small">The drawing gave {num(base)} {line.unit}.{line.trace?.detail ? ` ${line.trace.detail}` : ''}</div>
        <Field label={`New quantity (${line.unit})`}><input className="input mono" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
        {!back && <Field label="Reason (required, kept with the estimate)"><textarea className="textarea" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: owner removed two rooms from scope" /></Field>}
      </div>
    </Modal>
  );
}

/** Costs added on top of the lines: labor burden, overhead, general conditions, allowances and material escalation. */
function Adjustments({ value, locked, onChange }: { value: EstimateAdjustments; locked: boolean; onChange: (a: EstimateAdjustments) => void }) {
  const [open, setOpen] = useState(() => Object.values(value).some((v) => (Array.isArray(v) ? v.length : !!v)));
  const n = (v: string) => (v === '' ? undefined : Math.max(0, parseFloat(v.replace(/[^0-9.]/g, '')) || 0));
  const pct = (k: 'burdenPct' | 'overheadPct' | 'materialAdjustPct', label: string, hint: string) => (
    <Field label={label} hint={hint}><div className="input-group"><input className="input has-post mono" disabled={locked} value={value[k] ?? ''} placeholder="0" onChange={(e) => onChange({ ...value, [k]: n(e.target.value) })} /><span className="post">%</span></div></Field>
  );
  const al = value.allowances ?? [];
  return (
    <Card title="Added costs" sub="Labor burden, overhead, general conditions and allowances, on top of the lines." actions={<button className="btn btn-ghost btn-sm no-print" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</button>}>
      {open && <div className="stack">
        <div className="grid g4" style={{ alignItems: 'start' }}>
          {pct('burdenPct', 'Labor burden', 'Taxes, insurance and benefits on labor')}
          {pct('overheadPct', 'Overhead', 'On material and labor')}
          {pct('materialAdjustPct', 'Material escalation', 'For price changes before buying')}
          <Field label="General conditions" hint="Supervision, permits, lifts, cleanup"><div className="input-group"><span className="pre">$</span><input className="input has-pre mono" disabled={locked} value={value.generalConditions ?? ''} placeholder="0" onChange={(e) => onChange({ ...value, generalConditions: n(e.target.value) })} /></div></Field>
        </div>
        <div>
          <div className="row between"><b className="small">Allowances</b>{!locked && <button className="btn btn-ghost btn-sm" onClick={() => onChange({ ...value, allowances: [...al, { id: uid('al-'), description: 'Allowance', amount: 0 }] })}><Plus size={14} />Add allowance</button>}</div>
          {al.map((a) => <div key={a.id} className="row mt8" style={{ gap: 8 }}>
            <input className="input" disabled={locked} value={a.description} onChange={(e) => onChange({ ...value, allowances: al.map((x) => (x.id === a.id ? { ...x, description: e.target.value } : x)) })} aria-label="Allowance" />
            <div className="input-group" style={{ width: 160 }}><span className="pre">$</span><input className="input has-pre mono" disabled={locked} value={a.amount} onChange={(e) => onChange({ ...value, allowances: al.map((x) => (x.id === a.id ? { ...x, amount: n(e.target.value) ?? 0 } : x)) })} aria-label="Amount" /></div>
            {!locked && <button className="btn btn-ghost btn-icon btn-sm" onClick={() => onChange({ ...value, allowances: al.filter((x) => x.id !== a.id) })} aria-label="Remove allowance"><Trash2 size={14} /></button>}
          </div>)}
          {!al.length && <div className="muted small mt8">None yet.</div>}
        </div>
      </div>}
    </Card>
  );
}

/** Saved versions (when sent, approved, or saved by hand), each compared with the estimate as it is now, and the change history. */
function Versions({ estimate, locked, busy, onRestore }: { estimate: Estimate; locked: boolean; busy: boolean; onRestore: (vid: string) => void }) {
  const vs = [...(estimate.versions ?? [])].reverse();
  const [pick, setPick] = useState<string | null>(vs[0]?.id ?? null);
  const v = vs.find((x) => x.id === pick);
  const diff = v ? compareVersions(v, estimate) : null;
  return (
    <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1.4fr)', alignItems: 'start' }}>
      <div className="stack">
        <Card title="Saved versions" sub="Saved when the estimate is sent or approved, or by hand from the menu." pad={false}>
          {!vs.length && <div className="card-body muted">No versions yet.</div>}
          {vs.map((x) => <button key={x.id} className="list-row" style={{ width: '100%', border: 0, background: pick === x.id ? 'var(--brand-50)' : 'none', textAlign: 'left', padding: '10px 16px', cursor: 'pointer', color: 'inherit' }} onClick={() => setPick(x.id)}>
            <div style={{ flex: 1 }}><b>Version {x.no}</b> · {x.label}<div className="muted small">{fmtDateTime(x.at)} · {x.by} · {x.status}</div></div>
            <span className="mono">{money(x.total)}</span>
          </button>)}
        </Card>
        <Card title="History" pad={false}>
          {!(estimate.history?.length) && <div className="card-body muted">Nothing recorded yet.</div>}
          {[...(estimate.history ?? [])].reverse().slice(0, 200).map((h, i) => <div key={i} className="list-row" style={{ padding: '8px 16px', alignItems: 'flex-start' }}><span className="muted small" style={{ minWidth: 120 }}>{fmtDateTime(h.at)}</span><span style={{ flex: 1 }}>{h.text}</span><span className="muted small">{h.by}</span></div>)}
        </Card>
      </div>
      {v && diff && <Card title={`Version ${v.no} compared with now`} sub={`${money(diff.totalFrom)} then, ${money(diff.totalTo)} now: ${diff.delta >= 0 ? 'up' : 'down'} ${money(Math.abs(diff.delta))}`}
        actions={!locked ? <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onRestore(v.id)}>Go back to this version</button> : null} pad={false}>
        {!diff.lines.length ? <div className="card-body muted">The lines are the same.{Math.abs(diff.delta) > 0.005 ? ' The rates or added costs changed.' : ''}</div> :
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Line</th><th>Change</th><th className="num">Qty then</th><th className="num">Qty now</th><th className="num">Cost effect</th></tr></thead>
            <tbody>{diff.lines.slice(0, 300).map((d, i) => <tr key={i}>
              <td>{d.description}</td><td><Badge tone={d.kind === 'added' ? 'ok' : d.kind === 'removed' ? 'danger' : 'info'}>{d.kind === 'added' ? 'Added' : d.kind === 'removed' ? 'Removed' : 'Changed'}</Badge></td>
              <td className="num">{d.kind === 'added' ? '—' : `${num(d.fromQty)} ${d.unit}`}</td><td className="num">{d.kind === 'removed' ? '—' : `${num(d.toQty)} ${d.unit}`}</td>
              <td className="num mono" style={{ color: d.delta > 0 ? 'var(--danger-text)' : d.delta < 0 ? 'var(--ok-text)' : undefined }}>{d.delta >= 0 ? '+' : '−'}{money(Math.abs(d.delta))}</td>
            </tr>)}</tbody>
          </table></div>}
      </Card>}
    </div>
  );
}
