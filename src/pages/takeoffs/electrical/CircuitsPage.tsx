// Circuits and wiring: the electrical chain behind a takeoff. Panels and what feeds them, circuits and the devices on
// each, the wire and conduit runs worked out from them (horizontal and vertical apart), the material those runs need,
// and the model checks. A reviewer can relink devices, add panels, change a run's length with a reason, accept or fix
// each check, and approve the runs so they're priced into the estimate at sign-off.
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Cable, Plus, Save, Undo2, Zap } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import type { ElecCircuit, ElecNode, ElecSettings, ElectricalData, RouteEdit } from '@/api/types';
import { materialsFrom,
  assignedTo, blocking, DEFAULT_SETTINGS, reviewIssue, ISSUE_LABEL, NODE_LABEL, OPEN, ORIGIN_LABEL, SYSTEM_LABEL, isAiLength, isCircuitDevice, r1,
  type Issue, type Route,
} from '@/api/electrical';
import { acceptedRoutes, decide, undecided } from '@/api/needs';
import { Badge, Card, Empty, Field, Modal, PageHeader, Seg, Spinner, Stat, Tabs } from '@/components/ui';
import { fmtDateTime, num } from '@/lib/format';
import { useElectrical } from './useElectrical';
import { useRole } from '@/lib/role';
import { KIND_LABEL, type Kind } from '../plan/model';
import type { BScene } from '../building/scene';

type Tab = 'panels' | 'circuits' | 'runs' | 'materials' | 'checks' | 'history';
const PALETTE = ['#2563eb', '#ea580c', '#16a34a', '#db2777', '#7c3aed', '#0891b2', '#ca8a04', '#dc2626', '#0f766e', '#9333ea', '#65a30d', '#c2410c'];
const ORIGIN_TONE = { documented: 'ok', inferred: 'violet', manual: 'info' } as const;
const KIND_TXT: Record<Route['kind'], string> = { homerun: 'Homerun', branch: 'Branch', whip: 'Fixture whip', feeder: 'Feeder' };
const STATUS_TXT: Record<Route['status'], string> = { suggested: 'Suggested', approved: 'Approved', open: 'Left open', proposed: 'Proposed only' };
const LEVEL_TONE = { critical: 'danger', warning: 'warn', info: 'info' } as const;
const ft = (n: number) => `${num(r1(n))} ft`;
const now = () => new Date().toISOString();
const ckLabel = (c: ElecCircuit, nodes: ElecNode[]) => `${nodes.find((n) => n.id === c.nodeId)?.name ?? '?'}-${c.ckt}`;

const SETTING_FIELDS: [keyof ElecSettings, string, 'text' | 'number' | 'bool'][] = [
  ['branchConduit', 'Branch conduit', 'text'], ['branchSize', 'Branch conduit size', 'text'], ['branchWire', 'Branch wire', 'text'], ['branchConductors', 'Conductors per branch run', 'number'],
  ['homerunConduit', 'Homerun conduit', 'text'], ['homerunSize', 'Homerun conduit size', 'text'],
  ['feederConduit', 'Feeder conduit', 'text'], ['feederSize', 'Feeder conduit size', 'text'], ['feederWire', 'Feeder wire', 'text'], ['feederConductors', 'Conductors per feeder', 'number'],
  ['whipFt', 'Fixture whip length (ft)', 'number'], ['whipCable', 'Fixture whip', 'text'], ['plenumFt', 'Runs above ceiling (ft)', 'number'],
  ['conduitWastePct', 'Conduit waste %', 'number'], ['wireWastePct', 'Wire waste %', 'number'], ['makeupFt', 'Wire left at each box (ft)', 'number'], ['panelMakeupFt', 'Wire left at the panel (ft)', 'number'],
  ['couplingEveryFt', 'A coupling every (ft)', 'number'], ['strapEveryFt', 'A strap every (ft)', 'number'], ['boxPerFixture', 'Add a box at each fixture', 'bool'],
  ['panelTopFt', 'Top of panel above floor (ft)', 'number'], ['lightingVaLimit', 'Lighting circuit limit (VA)', 'number'], ['powerVaLimit', 'Receptacle circuit limit (VA)', 'number'],
];

export default function CircuitsPage() {
  const { id = '' } = useParams();
  const t = useList('takeoffs').data.find((x) => x.id === id);
  const me = useAccount().data?.user.name ?? '';
  const myId = useRole().me?.id ?? '';
  const people = useList('members').data.filter((m) => m.status === 'Active').map((m) => ({ id: m.id, name: m.name }));
  const save = useAction(api.takeoffs.saveElectrical, { success: 'Saved' });
  const [draft, setDraft] = useState<ElectricalData | null>(null);
  const [tab, setTab] = useState<Tab>('circuits');
  const [pick, setPick] = useState<{ circuit?: string; node?: string } | null>(null);
  const [floorPick, setFloor] = useState<number | null>(null);
  const [editing, setEditing] = useState<Route | null>(null);
  const [approving, setApproving] = useState(false);

  const { scene, res } = useElectrical(t, draft);

  if (!t) return <div className="page"><Empty icon={<Zap />} title="Takeoff not found" action={<Link className="btn btn-secondary" to="/takeoffs">Back</Link>} /></div>;
  const crumbs: [string, string?][] = [['AI Takeoff', '/takeoffs'], [t.fileName, `/takeoffs/${t.id}`], ['Circuits & wiring']];
  if (!res || !scene) return <div className="page"><PageHeader crumbs={crumbs} title="Circuits & wiring" /><Card><div className="row" style={{ gap: 10 }}><Spinner small />Building the model from the drawing…</div></Card></div>;

  const locked = t.status === 'Approved';
  const { data, routes, issues, lines, summary } = res;
  const nodes = data.nodes, circuits = data.circuits;
  const devices = scene.items.filter((i) => isCircuitDevice(i.kind));
  const settings = { ...DEFAULT_SETTINGS, ...(data.settings ?? {}) };
  const openCritical = blocking(issues, data);
  const onACircuit = new Set(Object.values(data.links).map((l) => l.circuitId));
  const waiting = circuits.filter((c) => undecided(c) && onACircuit.has(c.id)).length;
  const issueState = (k: string) => data.issues?.[k]?.status ?? 'open';
  const colorOf = (cid: string | null | undefined) => (cid ? PALETTE[Math.max(0, circuits.findIndex((c) => c.id === cid)) % PALETTE.length] : '#94a3b8');

  /** Every change starts from the full worked-out chain, so inferred panels and circuits are kept as they were shown. */
  const change = (fn: (d: ElectricalData) => ElectricalData, keepApproval = false) => {
    const next = fn(structuredClone(data));
    setDraft(keepApproval ? next : { ...next, approved: null });
  };
  const doSave = async (d: ElectricalData | null = draft) => { if (d && (await save.run(t.id, d))) setDraft(null); };

  const relink = (itemId: string, circuitId: string) => change((d) => {
    const links = { ...d.links };
    if (!circuitId) delete links[itemId]; else links[itemId] = { circuitId, source: 'manual', by: me, at: now() };
    return { ...d, links };
  });
  const addPanel = () => {
    const name = window.prompt('Panel name, as on the drawings (for example LP-2)')?.trim().toUpperCase();
    if (!name) return;
    if (nodes.some((n) => n.name === name)) return;
    change((d) => ({ ...d, nodes: [...d.nodes, { id: `pnl-m-${Date.now().toString(36)}`, name, type: 'panel', source: 'manual', fedFrom: nodes[0]?.id ?? null, fedFromSource: 'manual' }] }));
  };
  const addCircuit = (nodeId: string) => {
    const used = circuits.filter((c) => c.nodeId === nodeId).map((c) => Number(c.ckt)).filter(Number.isFinite);
    const ckt = (used.length ? Math.max(...used) : 0) + 1;
    change((d) => ({ ...d, circuits: [...d.circuits, { id: `${nodeId}-m${ckt}-${Date.now().toString(36)}`, nodeId, ckt, desc: 'New circuit', poles: 1, source: 'manual', system: 'power' }] }));
  };
  const setNode = (nid: string, patch: Partial<ElecNode>) => change((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === nid ? { ...n, ...patch, ...(patch.fedFrom !== undefined ? { fedFromSource: 'manual' as const } : {}) } : n)) }));
  const setIssue = (k: string, status: 'open' | 'resolved' | 'accepted', note?: string) =>
    change((d) => ({ ...d, issues: reviewIssue(d.issues, k, { status, note }, me, now()) }), true);
  const assignIssue = (k: string, assignee: string) => change((d) => ({ ...d, issues: reviewIssue(d.issues, k, { assignee }, me, now()) }), true);
  const editRoute = (e: RouteEdit) => change((d) => ({ ...d, edits: [...(d.edits ?? []).filter((x) => x.routeId !== e.routeId), e] }));
  const setSetting = (k: keyof ElecSettings, v: string | number | boolean) => change((d) => ({ ...d, settings: { ...(d.settings ?? {}), [k]: v } }));

  // The same runs, and the same (edited) lengths, for the total and its vertical part, so the part can't exceed the whole.
  const counted = routes.filter((r) => r.status !== 'open' && r.status !== 'proposed' && r.kind !== 'whip');
  const wireFt = counted.reduce((a, r) => a + r.lengthFt, 0);
  const vertFt = counted.reduce((a, r) => a + (r.calcFt > 0 ? r.vertFt * (r.lengthFt / r.calcFt) : 0), 0);
  const aiLengths = t.detections.filter((d) => d.status === 'approved' && isAiLength(d));

  const floors = scene.floors.filter((f) => scene.items.some((i) => i.floor === f.lvl));
  const floor = floorPick ?? floors[0]?.lvl ?? 1;
  const selCircuit = pick?.circuit ?? null, selNode = pick?.node ?? null;
  const inSel = (cid: string | null | undefined) => !pick || (selCircuit ? cid === selCircuit : !!cid && circuits.find((c) => c.id === cid)?.nodeId === selNode);

  const tabs: { key: Tab; label: string; count?: number }[] = [
    { key: 'panels', label: 'Panels & feeders', count: nodes.length }, { key: 'circuits', label: 'Circuits', count: circuits.length },
    { key: 'runs', label: 'Wire & conduit runs', count: routes.length }, { key: 'materials', label: 'Material' },
    { key: 'checks', label: 'Checks', count: issues.filter((i) => issueState(i.key) === 'open').length }, { key: 'history', label: 'History', count: t.history?.length ?? 0 },
  ];

  return (
    <div className="page">
      <PageHeader crumbs={crumbs} title="Circuits & wiring"
        sub="Panels, circuits and the wire and conduit that connect them. Items from the drawings are marked, and anything Breeze suggested can be changed."
        badge={data.approved ? <Badge tone="ok">Runs approved</Badge> : <Badge tone="gray">Not approved yet</Badge>}
        actions={<>
          <Link className="btn btn-secondary" to={`/takeoffs/${t.id}/review?mode=3d`}>Open 3D</Link>
          <Link className="btn btn-secondary" to={`/takeoffs/${t.id}/print`}>Printable plans</Link>
          {!locked && draft && <button className="btn btn-ghost" onClick={() => setDraft(null)}><Undo2 size={15} />Undo changes</button>}
          {!locked && <button className="btn btn-primary" disabled={!draft || save.pending} onClick={() => doSave()}><Save size={15} />Save</button>}
        </>} />

      {locked && <div className="alert info"><CheckCircle2 size={18} /><div>This takeoff is signed off, so its circuits are read-only.</div></div>}
      {!scene.floors.length || !devices.length ? <div className="alert warn"><AlertTriangle size={18} /><div>No devices are placed yet. Review the takeoff first, then the circuits fill in here.</div></div> : null}
      {data.approved && <div className="alert ok mt8"><CheckCircle2 size={18} /><div>Runs approved by {data.approved.by || 'a reviewer'} on {fmtDateTime(data.approved.at)}: {data.approved.lines.length} material lines from {data.approved.routes} runs{data.approved.replaceAiLengths ? ', replacing the AI\'s length lines' : ''}.{data.approved.reason ? ` Reason: ${data.approved.reason}` : ''}</div></div>}

      <div className="stats mt16" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12 }}>
        <Stat label="Panels" value={summary.panels} />
        <Stat label="Circuits" value={summary.circuits} delta={`${summary.documented} from drawings · ${summary.inferred} suggested · ${summary.manual} by hand`} />
        <Stat label="Devices on a circuit" value={`${summary.linked} of ${summary.devices}`} tone={summary.linked < summary.devices ? 'warn' : undefined} />
        <Stat label="Conduit and wire runs" value={ft(wireFt)} delta={`${ft(vertFt)} of it vertical`} />
        <Stat label="Serious checks open" value={openCritical.length} tone={openCritical.length ? 'danger' : 'ok'} />
      </div>

      <div className="review-split mt16">
        <Card title="Plan by circuit" sub={pick ? 'Showing one selection. Click it again to see everything.' : 'Click a device, circuit or panel to pick it out.'} className="hide-sm sticky"
          actions={floors.length > 1 ? <Seg value={String(floor)} onChange={(v) => setFloor(+v)} options={floors.map((f) => ({ key: String(f.lvl), label: f.name }))} /> : null}>
          <PlanByCircuit scene={scene} floor={floor} routes={routes} links={data.links} colorOf={colorOf} inSel={inSel}
            onPick={(itemId) => { const c = data.links[itemId]?.circuitId; if (c && c !== OPEN) setPick(selCircuit === c ? null : { circuit: c }); }} />
          <div className="muted small mt8">Lines are the worked-out runs. A gray dot is a device on no circuit yet.</div>
        </Card>

        <Card pad={false}>
          <div style={{ padding: '4px 16px 0' }}><Tabs value={tab} onChange={setTab} tabs={tabs} /></div>

          {tab === 'panels' && <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Panel</th><th>Source</th><th>Fed from</th><th className="num">Feeder</th><th className="num">Circuits</th><th>On the plan</th></tr></thead>
              <tbody>
                {nodes.map((n) => {
                  const feeder = routes.find((r) => r.kind === 'feeder' && r.to === n.id);
                  return <tr key={n.id} className="click" onClick={() => setPick(selNode === n.id ? null : { node: n.id })} style={selNode === n.id ? { background: 'var(--brand-50)' } : undefined}>
                    <td><b>{n.name}</b><div className="muted small">{NODE_LABEL[n.type]}{n.voltage ? ` · ${n.voltage}` : ''}</div></td>
                    <td><Badge tone={ORIGIN_TONE[n.source]}>{ORIGIN_LABEL[n.source]}</Badge></td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <select className="input" disabled={locked} value={n.fedFrom ?? ''} onChange={(e) => setNode(n.id, { fedFrom: e.target.value || null, feederCircuitId: null })}>
                        <option value="">Service (top of the chain)</option>
                        {nodes.filter((m) => m.id !== n.id).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                      </select>
                      {n.fedFromSource && <div className="muted small">{ORIGIN_LABEL[n.fedFromSource]}</div>}
                    </td>
                    <td className="num">{feeder ? <>{ft(feeder.lengthFt)}<div className="muted small">{feeder.vertFt ? `${ft(feeder.vertFt)} riser` : ''}</div></> : '—'}</td>
                    <td className="num">{circuits.filter((c) => c.nodeId === n.id).length}</td>
                    <td>{n.itemId || scene.items.some((i) => i.kind === 'panel' && i.floor === n.floor) ? 'Placed' : <span className="muted">Not found</span>}</td>
                  </tr>;
                })}
              </tbody>
            </table>
            {!nodes.length && <div className="card-body muted">No panels yet. No panel schedule was read from the drawings and no panel is placed on the plan.</div>}
            {!locked && <div className="card-body"><button className="btn btn-sm btn-secondary" onClick={addPanel}><Plus size={14} />Add a panel</button></div>}
          </div>}

          {tab === 'circuits' && <CircuitsTab {...{ circuits, nodes, devices, routes, links: data.links, locked, selCircuit, colorOf, settings }}
            onPick={(c) => setPick(selCircuit === c ? null : { circuit: c })} onRelink={relink} onAdd={addCircuit}
            onEdit={(cid, patch) => change((d) => ({ ...d, circuits: d.circuits.map((c) => (c.id === cid ? { ...c, ...patch, source: 'manual' } : c)) }))} />}

          {tab === 'runs' && <div className="table-wrap" style={{ maxHeight: 640, overflowY: 'auto' }}>
            <table className="table">
              <thead><tr><th>Run</th><th>Circuit</th><th className="num">Across</th><th className="num">Up / down</th><th className="num">Length</th><th>Status</th><th /></tr></thead>
              <tbody>
                {routes.filter((r) => inSel(r.circuitId) || (r.kind === 'feeder' && (!pick || r.to === selNode || r.from === selNode))).map((r) => {
                  const c = circuits.find((x) => x.id === r.circuitId);
                  return <tr key={r.id}>
                    <td><b>{KIND_TXT[r.kind]}</b><div className="muted small" title={r.how}>{r.conduit ? `${r.size ?? ''} ${r.conduit}` : ''}{r.wire ? ` · ${r.conductors} × ${r.wire}` : ''}</div></td>
                    <td>{c ? <span style={{ color: colorOf(c.id), fontWeight: 600 }}>{ckLabel(c, nodes)}</span> : r.kind === 'feeder' ? `${nodes.find((n) => n.id === r.from)?.name ?? '?'} → ${nodes.find((n) => n.id === r.to)?.name ?? '?'}` : '—'}</td>
                    <td className="num">{ft(r.horizFt)}</td>
                    <td className="num">{ft(r.vertFt)}</td>
                    <td className="num"><b>{ft(r.lengthFt)}</b>{r.basis !== 'calculated' && <div className="muted small">{r.basis === 'edited' ? `was ${ft(r.calcFt)}` : 'measured'}</div>}</td>
                    <td><Badge tone={r.status === 'approved' ? 'ok' : r.status === 'open' || r.status === 'proposed' ? 'warn' : 'gray'}>{STATUS_TXT[r.status]}</Badge></td>
                    <td>{!locked && <button className="btn btn-sm btn-ghost" onClick={() => setEditing(r)}>Change</button>}</td>
                  </tr>;
                })}
              </tbody>
            </table>
            {!routes.length && <div className="card-body muted">No runs yet. Runs are worked out once devices are on a circuit.</div>}
          </div>}

          {tab === 'materials' && <div>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Material</th><th className="num">Before waste</th><th className="num">Waste</th><th className="num">Quantity</th></tr></thead>
                <tbody>{lines.map((l) => <tr key={l.key}>
                  <td><b>{l.name}</b><div className="muted small">{l.formula}{l.allowance ? ` · ${l.allowance}` : ''}</div><div className="muted small">{l.routeIds.length} runs · {ft(l.horizFt)} across, {ft(l.vertFt)} up and down</div></td>
                  <td className="num">{num(l.baseQty)} {l.unit}</td><td className="num">{l.wastePct ? `${l.wastePct}%` : '—'}</td><td className="num"><b>{num(l.qty)} {l.unit}</b></td>
                </tr>)}</tbody>
              </table>
            </div>
            <div className="card-body">
              {aiLengths.length > 0 && <div className="alert info"><Cable size={18} /><div>The AI also measured {aiLengths.length} wire or conduit length line{aiLengths.length === 1 ? '' : 's'} on this takeoff. When you approve these runs, they take the place of those lines so wire isn't counted twice.</div></div>}
              {!locked && <div className="row mt8" style={{ gap: 8, flexWrap: 'wrap' }}>
                <button className="btn btn-primary" disabled={!lines.length || save.pending} onClick={() => setApproving(true)}><CheckCircle2 size={15} />Approve wire & conduit</button>
                <span className="muted small">Approved runs are priced into the estimate when the takeoff is signed off.</span>
              </div>}
              <details className="mt16">
                <summary><b>Wire and conduit settings</b> <span className="muted small">(used for every run on this takeoff)</span></summary>
                <div className="grid mt8" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10 }}>
                  {SETTING_FIELDS.map(([k, label, kind]) => <Field key={k} label={label}>
                    {kind === 'bool'
                      ? <label className="row" style={{ gap: 6 }}><input type="checkbox" disabled={locked} checked={!!settings[k]} onChange={(e) => setSetting(k, e.target.checked)} />Yes</label>
                      : <input className="input" disabled={locked} type={kind} defaultValue={String(settings[k])} key={`${k}:${settings[k]}`}
                        onBlur={(e) => { const v = kind === 'number' ? Number(e.target.value) : e.target.value.trim(); if (v !== settings[k] && (kind !== 'number' || Number.isFinite(v))) setSetting(k, v); }} />}
                  </Field>)}
                </div>
              </details>
            </div>
          </div>}

          {tab === 'checks' && <ChecksTab issues={issues} data={data} locked={locked} onSet={setIssue} onAssign={assignIssue} people={people} myId={myId} onPick={(i) => { if (i.floor != null) setFloor(i.floor); const c = i.refs.find((r) => circuits.some((x) => x.id === r)); if (c) setPick({ circuit: c }); }} />}

          {tab === 'history' && <div className="card-body">
            {!(t.history?.length) ? <div className="muted">Nothing recorded yet.</div> : [...t.history].reverse().slice(0, 300).map((e, i) => (
              <div key={i} className="row" style={{ gap: 10, alignItems: 'flex-start', padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                <span className="muted small" style={{ minWidth: 130 }}>{fmtDateTime(e.at)}</span>
                <div style={{ flex: 1 }}><div>{e.text}</div>{e.reason && <div className="muted small">Reason: {e.reason}</div>}</div>
                <span className="muted small">{e.by}</span>
              </div>))}
          </div>}
        </Card>
      </div>

      <EditRunModal route={editing} onClose={() => setEditing(null)} onSave={(e) => { editRoute({ ...e, by: me, at: now() }); setEditing(null); }} />
      <ApproveModal open={approving} onClose={() => setApproving(false)} critical={openCritical.length} waiting={waiting} none={!acceptedRoutes(routes, data).length} unlinked={summary.devices - summary.linked} aiLengths={aiLengths.length}
        busy={save.pending}
        onApprove={async (reason, replaceAiLengths, acceptAll) => {
          // Suggested wiring is priced only when it is accepted, here or one by one in the 3D.
          const base = acceptAll ? decide(structuredClone(data), circuits.filter(undecided).map((c) => c.id), 'accepted', me, now()) : structuredClone(data);
          const priced = acceptAll ? routes : acceptedRoutes(routes, data);
          const next: ElectricalData = {
            ...base,
            approved: { at: now(), by: me, lines: materialsFrom(priced, data), routes: priced.filter((r) => r.status !== 'open' && r.status !== 'proposed').length, replaceAiLengths, openCritical: openCritical.length, unlinked: summary.devices - summary.linked, ...(reason ? { reason } : {}) },
          };
          await doSave(next);
          setApproving(false);
        }} />
    </div>
  );
}

/** One floor drawn flat: rooms, the worked-out runs and every device, colored by its circuit. */
function PlanByCircuit({ scene, floor, routes, links, colorOf, inSel, onPick }: {
  scene: BScene; floor: number; routes: Route[]; links: ElectricalData['links'];
  colorOf: (cid: string | null | undefined) => string; inSel: (cid: string | null | undefined) => boolean; onPick: (itemId: string) => void;
}) {
  const f = scene.floors.find((x) => x.lvl === floor);
  const items = scene.items.filter((i) => i.floor === floor);
  if (!f || !items.length) return <div className="muted">Nothing placed on this floor.</div>;
  const xs = items.map((i) => i.x), ys = items.map((i) => i.y);
  const pad = 8;
  const x0 = Math.min(...xs, ...f.rooms.map((r) => r.x)) - pad, y0 = Math.min(...ys, ...f.rooms.map((r) => r.y)) - pad;
  const x1 = Math.max(...xs, ...f.rooms.map((r) => r.x + r.w)) + pad, y1 = Math.max(...ys, ...f.rooms.map((r) => r.y + r.h)) + pad;
  const w = Math.max(10, x1 - x0), h = Math.max(10, y1 - y0);
  const dot = Math.max(0.8, Math.min(w, h) / 90);
  return (
    <svg viewBox={`${x0} ${y0} ${w} ${h}`} style={{ width: '100%', maxHeight: 560, background: 'var(--surface-2)', borderRadius: 8 }} role="img" aria-label="Floor plan colored by circuit">
      {f.rooms.map((r, i) => <rect key={i} x={r.x} y={r.y} width={r.w} height={r.h} fill="none" stroke="var(--border)" strokeWidth={dot / 3} />)}
      {routes.filter((r) => r.floor === floor && r.kind !== 'whip').map((r) => (
        <polyline key={r.id} points={r.pts.map((p) => `${p[0]},${p[1]}`).join(' ')} fill="none" stroke={r.kind === 'feeder' ? '#334155' : colorOf(r.circuitId)}
          strokeWidth={r.kind === 'homerun' || r.kind === 'feeder' ? dot * 0.6 : dot * 0.35} strokeDasharray={r.status === 'open' || r.status === 'proposed' ? `${dot} ${dot}` : undefined}
          opacity={inSel(r.circuitId) || r.kind === 'feeder' ? 0.95 : 0.12} />
      ))}
      {items.map((i) => {
        const cid = links[i.id]?.circuitId;
        const live = cid && cid !== OPEN ? cid : null;
        const isPanel = i.kind === 'panel';
        const fill = isPanel ? '#0f172a' : isCircuitDevice(i.kind) ? colorOf(live) : '#cbd5e1';
        return <g key={i.id} onClick={() => onPick(i.id)} style={{ cursor: live ? 'pointer' : 'default' }} opacity={isPanel || inSel(live) ? 1 : 0.18}>
          {isPanel ? <rect x={i.x - dot} y={i.y - dot / 2} width={dot * 2} height={dot} fill={fill} /> : <circle cx={i.x} cy={i.y} r={isCircuitDevice(i.kind) ? dot * 0.7 : dot * 0.4} fill={fill} />}
          <title>{(i.label ?? KIND_LABEL[i.kind as Kind] ?? i.kind) + (i.room ? ` · room ${i.room}` : '')}</title>
        </g>;
      })}
    </svg>
  );
}

function CircuitsTab({ circuits, nodes, devices, routes, links, locked, selCircuit, colorOf, onPick, onRelink, onAdd, onEdit }: {
  circuits: ElecCircuit[]; nodes: ElecNode[]; devices: BScene['items']; routes: Route[]; links: ElectricalData['links']; locked: boolean; selCircuit: string | null;
  colorOf: (cid: string) => string; settings: ElecSettings; onPick: (cid: string) => void; onRelink: (itemId: string, cid: string) => void; onAdd: (nodeId: string) => void;
  onEdit: (cid: string, patch: Partial<ElecCircuit>) => void;
}) {
  const unlinked = devices.filter((d) => !links[d.id] || (links[d.id].circuitId !== OPEN && !circuits.some((c) => c.id === links[d.id].circuitId)));
  const options = <>{circuits.map((c) => <option key={c.id} value={c.id}>{ckLabel(c, nodes)} {c.desc}</option>)}<option value={OPEN}>Leave off any circuit (on purpose)</option></>;
  const sel = circuits.find((c) => c.id === selCircuit);
  return <div>
    {unlinked.length > 0 && <div className="alert warn" style={{ margin: 12 }}><AlertTriangle size={18} /><div><b>{unlinked.length} device{unlinked.length === 1 ? ' is' : 's are'} on no circuit.</b> Their wire isn't counted until each is put on one.</div></div>}
    <div className="table-wrap" style={{ maxHeight: 460, overflowY: 'auto' }}>
      <table className="table">
        <thead><tr><th>Circuit</th><th>Source</th><th className="num">Devices</th><th className="num">Load</th><th className="num">Wire runs</th></tr></thead>
        <tbody>{circuits.map((c) => {
          const on = devices.filter((d) => links[d.id]?.circuitId === c.id);
          const len = routes.filter((r) => r.circuitId === c.id).reduce((a, r) => a + r.lengthFt, 0);
          return <tr key={c.id} className="click" onClick={() => onPick(c.id)} style={selCircuit === c.id ? { background: 'var(--brand-50)' } : undefined}>
            <td><span className="legend-dot" style={{ background: colorOf(c.id) }} /><b>{ckLabel(c, nodes)}</b> <span className="muted">{c.desc}</span><div className="muted small">{c.system ? SYSTEM_LABEL[c.system] : ''}{c.amps ? ` · ${c.amps}A ${c.poles}P` : ''}</div></td>
            <td><Badge tone={ORIGIN_TONE[c.source]}>{ORIGIN_LABEL[c.source]}</Badge></td>
            <td className="num">{on.length}</td><td className="num">{c.va ? `${num(c.va)} VA` : '—'}</td><td className="num">{ft(len)}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    {!locked && nodes.length > 0 && <div className="card-body row" style={{ gap: 8, flexWrap: 'wrap' }}>
      {nodes.map((n) => <button key={n.id} className="btn btn-sm btn-secondary" onClick={() => onAdd(n.id)}><Plus size={14} />Circuit on {n.name}</button>)}
    </div>}
    {sel && <div className="card-body" style={{ borderTop: '1px solid var(--border)' }}>
      <h3 style={{ margin: '0 0 8px' }}>{ckLabel(sel, nodes)}</h3>
      {!locked && <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Field label="Description"><input className="input" defaultValue={sel.desc} key={`d:${sel.id}:${sel.desc}`} onBlur={(e) => e.target.value !== sel.desc && onEdit(sel.id, { desc: e.target.value })} /></Field>
        <Field label="Breaker (A)"><input className="input" type="number" defaultValue={sel.amps ?? ''} key={`a:${sel.id}:${sel.amps}`} onBlur={(e) => { const v = e.target.value === '' ? null : Number(e.target.value); if (v !== (sel.amps ?? null)) onEdit(sel.id, { amps: v }); }} /></Field>
      </div>}
      <div className="muted small mt8">Devices on this circuit. Move one by picking another circuit.</div>
      {devices.filter((d) => links[d.id]?.circuitId === sel.id).map((d) => <DeviceRow key={d.id} d={d} links={links} locked={locked} options={options} onRelink={onRelink} />)}
    </div>}
    {unlinked.length > 0 && <div className="card-body" style={{ borderTop: '1px solid var(--border)' }}>
      <h3 style={{ margin: '0 0 8px' }}>Devices on no circuit</h3>
      {unlinked.slice(0, 200).map((d) => <DeviceRow key={d.id} d={d} links={links} locked={locked} options={options} onRelink={onRelink} />)}
    </div>}
  </div>;
}

function DeviceRow({ d, links, locked, options, onRelink }: { d: BScene['items'][number]; links: ElectricalData['links']; locked: boolean; options: JSX.Element; onRelink: (itemId: string, cid: string) => void }) {
  const l = links[d.id];
  return <div className="row" style={{ gap: 8, padding: '4px 0', alignItems: 'center' }}>
    <span style={{ flex: 1 }}>{d.label ?? KIND_LABEL[d.kind as Kind] ?? d.kind}{d.room ? <span className="muted"> · room {d.room}</span> : null}{l && <span className="muted small"> · {ORIGIN_LABEL[l.source]}</span>}</span>
    <select className="input" style={{ maxWidth: 260 }} disabled={locked} value={l?.circuitId ?? ''} onChange={(e) => onRelink(d.id, e.target.value)}>
      <option value="">Pick a circuit…</option>{options}
    </select>
  </div>;
}

function ChecksTab({ issues, data, locked, onSet, onAssign, people, myId, onPick }: {
  issues: Issue[]; data: ElectricalData; locked: boolean; onSet: (k: string, s: 'open' | 'resolved' | 'accepted', note?: string) => void;
  onAssign: (k: string, memberId: string) => void; people: { id: string; name: string }[]; myId: string; onPick: (i: Issue) => void;
}) {
  const [show, setShow] = useState<'open' | 'all' | 'mine'>('open');
  const st = (k: string) => data.issues?.[k]?.status ?? 'open';
  const mine = assignedTo(issues, data, myId);
  const list = show === 'mine' ? mine : issues.filter((i) => show === 'all' || st(i.key) === 'open');
  const nameOf = (id?: string) => people.find((p) => p.id === id)?.name ?? (id ? 'Someone no longer on the team' : '');
  const accept = (i: Issue) => {
    const note = window.prompt('Why is this OK as it is? (kept with the takeoff)')?.trim();
    if (note) onSet(i.key, 'accepted', note);
  };
  return <div className="card-body">
    <Seg value={show} onChange={setShow} options={[{ key: 'open', label: `Open (${issues.filter((i) => st(i.key) === 'open').length})` }, { key: 'all', label: `All (${issues.length})` }, { key: 'mine', label: `Mine (${mine.length})` }]} />
    {!list.length && <div className="muted mt16">{issues.length ? 'Every check has been looked at.' : 'No problems found in the model.'}</div>}
    {list.slice(0, 300).map((i) => {
      const s = data.issues?.[i.key];
      return <div key={i.key} className="mt8" style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <Badge tone={LEVEL_TONE[i.level]}>{i.level === 'critical' ? 'Serious' : i.level === 'warning' ? 'Check' : 'Note'}</Badge>
          <b style={{ flex: 1, cursor: 'pointer' }} onClick={() => onPick(i)}>{i.title || ISSUE_LABEL[i.kind]}</b>
          {s && s.status !== 'open' && <Badge tone={s.status === 'resolved' ? 'ok' : 'info'}>{s.status === 'resolved' ? 'Fixed' : 'Accepted'}</Badge>}
        </div>
        <div className="muted small mt8">{i.detail}</div>
        {s?.note && <div className="small mt8">Note: {s.note}{s.by ? ` (${s.by})` : ''}</div>}
        {locked && s?.assignee && <div className="small mt8">Assigned to {nameOf(s.assignee)}</div>}
        {!locked && <div className="row mt8" style={{ gap: 6 }}>
          <select className="input input-sm" style={{ width: 190 }} aria-label="Assign to" value={s?.assignee ?? ''} onChange={(e) => onAssign(i.key, e.target.value)}>
            <option value="">Not assigned</option>
            {s?.assignee && !people.some((p) => p.id === s.assignee) && <option value={s.assignee}>{nameOf(s.assignee)}</option>}
            {people.map((p) => <option key={p.id} value={p.id}>{p.id === myId ? `${p.name} (me)` : p.name}</option>)}
          </select>
          {st(i.key) !== 'resolved' && <button className="btn btn-sm btn-secondary" onClick={() => onSet(i.key, 'resolved')}>Mark fixed</button>}
          {st(i.key) !== 'accepted' && <button className="btn btn-sm btn-ghost" onClick={() => accept(i)}>Accept with a reason</button>}
          {st(i.key) !== 'open' && <button className="btn btn-sm btn-ghost" onClick={() => onSet(i.key, 'open')}>Reopen</button>}
        </div>}
      </div>;
    })}
  </div>;
}

function EditRunModal({ route, onClose, onSave }: { route: Route | null; onClose: () => void; onSave: (e: Omit<RouteEdit, 'at'>) => void }) {
  const [len, setLen] = useState('');
  const [status, setStatus] = useState<'' | 'approved' | 'open' | 'proposed'>('');
  const [reason, setReason] = useState('');
  const key = route?.id;
  useEffect(() => { setLen(route ? String(route.lengthFt) : ''); setStatus(''); setReason(''); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!route) return null;
  const n = Number(len);
  const ok = reason.trim().length > 2 && Number.isFinite(n) && n >= 0;
  return <Modal open onClose={onClose} title={`Change this ${KIND_TXT[route.kind].toLowerCase()}`} sub={route.how}
    footer={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!ok} onClick={() => onSave({ routeId: route.id, lengthFt: n === route.calcFt ? null : n, ...(status ? { status } : {}), reason: reason.trim() })}>Save change</button></>}>
    <div className="muted small">Worked out: {ft(route.calcFt)} ({ft(route.horizFt)} across, {ft(route.vertFt)} up and down).</div>
    <Field label="Length to use (ft)" hint="For an alternate measurement, like a different path on site."><input className="input" type="number" min={0} step={0.5} value={len} onChange={(e) => setLen(e.target.value)} /></Field>
    <Field label="Status">
      <select className="input" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
        <option value="">Keep as worked out</option><option value="approved">Approved</option><option value="open">Leave open on purpose (not counted)</option><option value="proposed">Proposed only (not counted)</option>
      </select>
    </Field>
    <Field label="Reason (required)"><textarea className="input" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: field measured, routes around the stair" /></Field>
  </Modal>;
}

function ApproveModal({ open, onClose, critical, waiting, none, unlinked, aiLengths, busy, onApprove }: { open: boolean; onClose: () => void; critical: number; waiting: number; none: boolean; unlinked: number; aiLengths: number; busy: boolean; onApprove: (reason: string, replaceAiLengths: boolean, acceptAll: boolean) => void }) {
  const [reason, setReason] = useState('');
  const [replace, setReplace] = useState(true);
  const [all, setAll] = useState(false);
  const needReason = critical > 0;
  return <Modal open={open} onClose={onClose} title="Approve the wire and conduit?"
    footer={<><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || (none && !all) || (needReason && !reason.trim())} onClick={() => onApprove(reason.trim(), replace, all)}>Approve</button></>}>
    <p>The material lines worked out from these runs will go into the estimate when the takeoff is signed off. Changing the circuits later clears this approval.</p>
    {critical > 0 && <div className="alert danger"><AlertTriangle size={18} /><div>{critical} serious check{critical === 1 ? ' is' : 's are'} still open. Fixing {critical === 1 ? 'it' : 'them'} first is safer. To approve anyway, say why.</div></div>}
    {waiting > 0 && <div className="alert warn mt8"><AlertTriangle size={18} /><div>{waiting} circuit{waiting === 1 ? ' is' : 's are'} still only suggested. {all ? 'They will be accepted and priced.' : 'They are left out of the price until you accept them.'}<label className="row mt8" style={{ gap: 8 }}><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />Accept {waiting === 1 ? 'it' : `all ${waiting}`} now</label></div></div>}
    {unlinked > 0 && <div className="alert warn mt8"><AlertTriangle size={18} /><div>{unlinked} device{unlinked === 1 ? ' is' : 's are'} on no circuit, so {unlinked === 1 ? 'its' : 'their'} wire isn't included.</div></div>}
    {aiLengths > 0 && <label className="row mt16" style={{ gap: 8 }}><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />Use these runs in place of the AI's {aiLengths} wire and conduit length line{aiLengths === 1 ? '' : 's'}</label>}
    <Field label={needReason ? 'Reason (required)' : 'Note (optional)'}><textarea className="input" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
  </Modal>;
}
