// Building view panels for Phase 2B: the model check (every issue with its type, item and place, jump to it, fix or
// accept it with a reason), saved views and snapshots, and the properties of a picked item (panel, fixture, device)
// read from the circuit chain. Anything not on the drawings is shown as not known, never as checked.
import { floorWords } from '@/api/rooms';
import { useState } from 'react';
import { AlertTriangle, Camera, CheckCircle2, Download, Eye, Trash2, X } from 'lucide-react';
import { pathToPanel, assignedTo, ISSUE_LABEL, NODE_LABEL, OPEN, ORIGIN_LABEL, SYSTEM_LABEL, isCircuitDevice, r1, settingsOf, type Issue, type Route } from '@/api/electrical';
import type { BuildingView3D, Detection, ElectricalData } from '@/api/types';
import type { BItem, BRoom, BScene } from './scene';
import { floorName, kindLabel, mountZ, roomLabel } from './scene';

const LEVEL_TXT = { critical: 'Serious', warning: 'Check', info: 'Note' } as const;
const LEVEL_COL = { critical: '#ff5468', warning: '#ffb547', info: '#7eaaff' } as const;
export const issueColor = (i: Issue) => LEVEL_COL[i.level];

export function ChecksPanel({ issues, data, locked, picked, onPick, onSet, onAssign, people, myId, onClose, onCircuits }: {
  issues: Issue[]; data: ElectricalData; locked: boolean; picked: string | null; onPick: (i: Issue) => void;
  onSet: (key: string, status: 'open' | 'resolved' | 'accepted', note?: string) => void; onClose: () => void; onCircuits: () => void;
  onAssign: (key: string, memberId: string) => void; people: { id: string; name: string }[]; myId: string;
}) {
  const [show, setShow] = useState<'open' | 'all' | 'mine'>('open');
  const st = (k: string) => data.issues?.[k]?.status ?? 'open';
  const mine = assignedTo(issues, data, myId);
  const nameOf = (id?: string) => people.find((p) => p.id === id)?.name ?? (id ? 'Someone no longer on the team' : '');
  const list = (show === 'mine' ? mine : issues.filter((i) => show === 'all' || st(i.key) === 'open')).sort((a, b) => (a.level === b.level ? 0 : a.level === 'critical' ? -1 : b.level === 'critical' ? 1 : a.level === 'warning' ? -1 : 1));
  const critical = issues.filter((i) => i.level === 'critical' && st(i.key) === 'open').length;
  return (
    <div className="bv-panel wide">
      <div className="bv-panel-h">Model check<button className="bv-x" onClick={onClose} aria-label="Close"><X size={15} /></button></div>
      <div className="muted small">{critical ? `${critical} serious issue${critical === 1 ? '' : 's'} open. They keep the runs out of the estimate until fixed or accepted with a reason.` : 'No serious issues open.'} Checked again on every change.</div>
      <div className="bv-seg mt" role="group">
        <button aria-pressed={show === 'open'} onClick={() => setShow('open')}>Open ({issues.filter((i) => st(i.key) === 'open').length})</button>
        <button aria-pressed={show === 'all'} onClick={() => setShow('all')}>All ({issues.length})</button>
        <button aria-pressed={show === 'mine'} onClick={() => setShow('mine')}>Mine ({mine.length})</button>
      </div>
      <div className="bv-list" style={{ maxHeight: 360, overflowY: 'auto' }}>
        {!list.length && <div className="muted small mt">Nothing to show.</div>}
        {list.slice(0, 300).map((i) => {
          const s = data.issues?.[i.key];
          return <div key={i.key} className={`bv-issue ${picked === i.key ? 'on' : ''}`} style={{ borderLeft: `3px solid ${LEVEL_COL[i.level]}`, padding: '6px 8px', marginTop: 6, cursor: i.at ? 'pointer' : 'default', background: picked === i.key ? 'rgba(255,255,255,.08)' : undefined }} onClick={() => onPick(i)}>
            <div className="bv-row between"><b className="small">{i.title || ISSUE_LABEL[i.kind]}</b><small style={{ color: LEVEL_COL[i.level] }}>{LEVEL_TXT[i.level]}{s && s.status !== 'open' ? ` · ${s.status === 'resolved' ? 'Fixed' : 'Accepted'}` : ''}</small></div>
            <div className="small muted">{i.detail}</div>
            <div className="small muted">{i.floor != null ? floorName(i.floor) : 'Whole building'}{i.at ? '' : ' · no single place'}</div>
            {s?.note && <div className="small">Note: {s.note}</div>}
            {locked && s?.assignee && <div className="small">Assigned to {nameOf(s.assignee)}</div>}
            {!locked && <div className="bv-row" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }} onClick={(e) => e.stopPropagation()}>
              <select className="bv-btn ghost" aria-label="Assign to" value={s?.assignee ?? ''} onChange={(e) => onAssign(i.key, e.target.value)} style={{ maxWidth: 150 }}>
                <option value="">Not assigned</option>
                {s?.assignee && !people.some((p) => p.id === s.assignee) && <option value={s.assignee}>{nameOf(s.assignee)}</option>}
                {people.map((p) => <option key={p.id} value={p.id}>{p.id === myId ? `${p.name} (me)` : p.name}</option>)}
              </select>
              {st(i.key) !== 'resolved' && <button className="bv-btn" onClick={() => onSet(i.key, 'resolved')}><CheckCircle2 size={13} />Fixed</button>}
              {st(i.key) !== 'accepted' && <button className="bv-btn ghost" onClick={() => { const n = window.prompt('Why is this OK as it is? (kept with the takeoff)')?.trim(); if (n) onSet(i.key, 'accepted', n); }}>Accept…</button>}
              {st(i.key) !== 'open' && <button className="bv-btn ghost" onClick={() => onSet(i.key, 'open')}>Reopen</button>}
            </div>}
          </div>;
        })}
      </div>
      <button className="bv-btn mt" onClick={onCircuits}><AlertTriangle size={14} />Fix circuits and runs</button>
    </div>
  );
}

export function ViewsPanel({ views, locked, onSave, onGo, onDelete, onAxis, onSnapshot, onExport, onClose }: {
  views: BuildingView3D[]; locked: boolean; onSave: (name: string) => void; onGo: (v: BuildingView3D) => void; onDelete: (id: string) => void;
  onAxis: (a: 'front' | 'side' | 'top' | 'angle') => void; onSnapshot: () => void; onExport: (f: 'obj' | 'dxf' | 'csv') => void; onClose: () => void;
}) {
  return (
    <div className="bv-panel">
      <div className="bv-panel-h">Views<button className="bv-x" onClick={onClose} aria-label="Close"><X size={15} /></button></div>
      <div className="bv-seg" role="group" aria-label="Standard views">
        <button onClick={() => onAxis('top')}>Top</button><button onClick={() => onAxis('front')}>Front</button><button onClick={() => onAxis('side')}>Side</button><button onClick={() => onAxis('angle')}>3D</button>
      </div>
      <button className="bv-btn mt" onClick={onSnapshot}><Camera size={14} />Save a picture of this view</button>
      <div className="bv-panel-h mt">Export the model</div>
      <div className="muted small">Floors, walls, devices and runs in feet, for other programs.</div>
      <div className="bv-row" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
        <button className="bv-btn" onClick={() => onExport('obj')} title="3D mesh: Blender, SketchUp, Navisworks, Revit import"><Download size={13} />OBJ</button>
        <button className="bv-btn" onClick={() => onExport('dxf')} title="3D lines and faces on layers: AutoCAD, Revit"><Download size={13} />DXF</button>
        <button className="bv-btn" onClick={() => onExport('csv')} title="Every run with its ends, length and material"><Download size={13} />Runs CSV</button>
      </div>
      {!locked && <button className="bv-btn mt" onClick={() => { const n = window.prompt('Name this view (for example: Level 2 corridor homeruns)')?.trim(); if (n) onSave(n); }}><Eye size={14} />Save this view</button>}
      <div className="bv-panel-h mt">Saved views</div>
      {!views.length && <div className="muted small">None yet.</div>}
      {views.map((v) => <div key={v.id} className="bv-row between" style={{ marginTop: 4 }}>
        <button className="bv-btn ghost" style={{ flex: 1, justifyContent: 'flex-start' }} onClick={() => onGo(v)}>{v.name}</button>
        {!locked && <button className="bv-x" onClick={() => onDelete(v.id)} aria-label={`Delete ${v.name}`}><Trash2 size={13} /></button>}
      </div>)}
    </div>
  );
}

/** Every room the drawings name, floor by floor, with what was found in it. Picking one goes there. */
export function RoomsPanel({ scene, floor, walking, onGo, onShowOnly, onClose }: {
  scene: BScene; floor: number | 'all'; walking: boolean; onGo: (lvl: number, r: BRoom) => void; onShowOnly: (lvl: number, r: BRoom) => void; onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const counts = new Map<BRoom, Map<string, number>>();
  for (const i of scene.items) {
    if (!i.room) continue;
    // Two rooms can share a name (two plans on one sheet): the item belongs to the nearer one.
    const k = (scene.floors.find((f) => f.lvl === i.floor)?.rooms ?? []).filter((r) => roomLabel(r) === i.room)
      .sort((a, b) => Math.hypot(a.x + a.w / 2 - i.x, a.y + a.h / 2 - i.y) - Math.hypot(b.x + b.w / 2 - i.x, b.y + b.h / 2 - i.y))[0];
    if (!k) continue;
    const m = counts.get(k) ?? new Map<string, number>();
    m.set(kindLabel(i.kind), (m.get(kindLabel(i.kind)) ?? 0) + i.n);
    counts.set(k, m);
  }
  const floors = scene.floors.filter((f) => floor === 'all' || walking || f.lvl === floor)
    .map((f) => ({ f, rooms: f.rooms.filter((r) => !q.trim() || roomLabel(r).toLowerCase().includes(q.trim().toLowerCase())) })).filter((x) => x.rooms.length);
  return (
    <div className="bv-panel">
      <div className="bv-panel-h">Rooms<button className="bv-x" onClick={onClose} aria-label="Close"><X size={15} /></button></div>
      <input className="bv-input" style={{ width: '100%' }} placeholder="Find a room by name or number" aria-label="Find a room" value={q} onChange={(e) => setQ(e.target.value)} />
      {!floors.length && <div className="muted small mt">No room matches.</div>}
      {floors.map(({ f, rooms }) => <div key={f.lvl} className="mt">
        <div className="muted small">{f.name} · {rooms.length} room{rooms.length === 1 ? '' : 's'}</div>
        {rooms.map((r, i) => {
          const c = [...(counts.get(r) ?? [])].sort((a, b) => b[1] - a[1]);
          return (
            <div key={i} className="bv-line">
              <span className="grow"><b>{roomLabel(r)}</b>{!r.approx && <small className="muted"> · {Math.round(r.w)} × {Math.round(r.h)} ft</small>}
                <div className="muted small">{c.length ? c.map(([k, n]) => `${n} ${k.toLowerCase()}`).join(', ') : 'No devices found here'}</div></span>
              {c.length > 0 && <button onClick={() => onShowOnly(f.lvl, r)} title="Show only what is in this room">Only</button>}
              <button onClick={() => onGo(f.lvl, r)} aria-label={`Go to ${roomLabel(r)}`}>{walking ? 'Walk' : 'Go'}</button>
            </div>
          );
        })}
      </div>)}
    </div>
  );
}

const unk = <span className="muted">Not on the drawings</span>;
/** What the model knows about one placed item: circuit, panel, height, connection. Unknowns are labeled as such. */
export function ItemProperties({ item, scene, data, routes, det }: { item: BItem; scene: BScene; data: ElectricalData; routes: Route[]; det?: Detection }) {
  const s = settingsOf(data);
  const f = scene.floors.find((x) => x.lvl === item.floor);
  const link = data.links[item.id];
  const circuit = link && link.circuitId !== OPEN ? data.circuits.find((c) => c.id === link.circuitId) : undefined;
  const node = circuit ? data.nodes.find((n) => n.id === circuit.nodeId) : item.kind === 'panel' ? data.nodes.find((n) => n.itemId === item.id || (n.name && item.label?.toUpperCase().includes(n.name))) : undefined;
  const rows: [string, React.ReactNode][] = [['Type', kindLabel(item.kind)], ['Floor', f?.name && !/^Level \d+$/.test(f.name) ? f.name : floorWords(item.floor)], ['Area', item.room ?? unk]];
  const std = mountZ(item.kind, f?.ceiling ?? 9);
  rows.push(['Mounting height', <>{r1(item.z)} ft{Math.abs(item.z - std) < 0.05 ? <span className="muted"> (standard height, not from the drawings)</span> : ''}</>]);
  if (item.kind === 'panel') {
    rows.push(['Panel', node ? <>{node.name} · {NODE_LABEL[node.type]} <span className="muted">({ORIGIN_LABEL[node.source]})</span></> : unk]);
    rows.push(['Voltage', node?.voltage ?? unk]);
    const fed = node?.fedFrom ? data.nodes.find((n) => n.id === node.fedFrom) : undefined;
    rows.push(['Fed from', fed ? fed.name : node ? 'Service (top of the chain)' : unk]);
    const fd = node ? routes.find((r) => r.kind === 'feeder' && r.to === node.id) : undefined;
    if (fd) rows.push(['Feeder', `${fd.conductors} × ${fd.wire ?? '?'} in ${fd.size ?? ''} ${fd.conduit ?? ''}, ${r1(fd.lengthFt)} ft (${r1(fd.vertFt)} ft riser)`]);
    const cs = node ? data.circuits.filter((c) => c.nodeId === node.id) : [];
    rows.push(['Circuits', node ? `${cs.length}, with ${scene.items.filter((i) => cs.some((c) => data.links[i.id]?.circuitId === c.id)).length} devices` : unk]);
  } else if (isCircuitDevice(item.kind)) {
    rows.push(['Circuit', circuit ? <>{node?.name}-{circuit.ckt} {circuit.desc} <span className="muted">({ORIGIN_LABEL[circuit.source]})</span></> : link?.circuitId === OPEN ? 'Left off any circuit on purpose' : <span style={{ color: '#ffb547' }}>On no circuit yet</span>]);
    if (circuit?.system) rows.push(['System', SYSTEM_LABEL[circuit.system]]);
    if (circuit) rows.push(['Breaker', circuit.amps ? `${circuit.amps} A, ${circuit.poles} pole` : unk]);
    const whip = routes.find((r) => r.kind === 'whip' && r.from === item.id);
    const branch = routes.filter((r) => r.kind === 'branch' && (r.from === item.id || r.to === item.id));
    if (whip) rows.push(['Connection', `${s.whipCable}, ${r1(whip.lengthFt)} ft whip`]);
    else if (branch.length) rows.push(['Connection', `${branch.length} branch run${branch.length === 1 ? '' : 's'}, ${branch[0].size ?? ''} ${branch[0].conduit ?? ''} with ${branch[0].conductors} × ${branch[0].wire ?? ''}`]);
    else rows.push(['Connection', circuit ? 'Homerun end' : unk]);
    const path = pathToPanel(routes, item.id);
    if (path.length && node) rows.push(['Way to the panel', `${path.length} run${path.length === 1 ? '' : 's'}, ${r1(path.filter((r) => r.kind !== 'feeder').reduce((a, r) => a + r.lengthFt, 0))} ft, to ${node.name === 'TBD' ? 'a panel not placed yet' : node.name}${path.some((r) => r.stub) ? ' (the panel isn\'t placed yet)' : ''}`]);
    if (circuit) rows.push(['Wiring', circuit.decision?.status === 'accepted' ? 'Accepted' : circuit.decision?.status === 'ignored' ? 'Left out, not priced' : circuit.source === 'manual' ? 'Set by hand' : <span style={{ color: '#5fe3ff' }}>Suggested, not accepted yet</span>]);
    rows.push(['Tag or fixture type', det?.fixture?.tag || (item.label && !/^Panel /.test(item.label) ? item.label : unk)]);
  }
  else if (item.kind === 'existing') rows.push(['Wiring', 'Stays as it is, so no new wire']);
  else if (item.kind === 'demo') rows.push(['Wiring', 'Coming out, so no new wire']);
  else if (item.kind === 'firealarm') rows.push(['Wiring', 'Fire alarm loop, not on a power panel']);
  else if (item.kind === 'lowvolt') rows.push(['Wiring', 'Data or low voltage, stubbed up above the ceiling']);
  if (det?.fixture || item.kind === 'troffer' || item.kind === 'exit') {
    // From the drawings' fixture schedule only; a blank is said out loud, never filled with a guess.
    const fx = det?.fixture;
    rows.push(['Fixture', fx?.description || unk]);
    rows.push(['Manufacturer', fx?.manufacturer || unk]);
    rows.push(['Model number', fx?.model ? <>{fx.model}{fx.page ? <span className="muted"> (schedule, p. {fx.page})</span> : ''}</> : unk]);
  }
  return <div className="bv-props mt">{rows.map(([k, v]) => <div key={k} className="bv-row between small" style={{ gap: 10, padding: '2px 0' }}><span className="muted">{k}</span><span style={{ textAlign: 'right' }}>{v}</span></div>)}</div>;
}
