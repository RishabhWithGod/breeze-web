// "What needs attention" in the Building view: each place the wiring or the counts aren't settled, in plain words, with
// the fix Breeze suggests and one tap to accept it, change it or leave it. Nothing here is priced until it is accepted.
import { useState } from 'react';
import { Check, CheckCircle2, Crosshair, MapPin, Pencil, Undo2, X } from 'lucide-react';
import { r1, settingsOf, TBD, wiresIn, type Route } from '@/api/electrical';
import { circuitName, undecided, type Need, type NeedKind } from '@/api/needs';
import type { ElecCircuit, ElectricalData } from '@/api/types';

export interface WiringChange { nodeId: string; ckt: number; wires: number; wire: string }
export interface NeedActions {
  accept: (circuitIds: string[]) => void; ignore: (circuitIds: string[]) => void; reset: (circuitIds: string[]) => void;
  change: (circuitId: string, c: WiringChange) => void;
  joinEnd: (n: Need, itemId: string | null) => void; pickEnd: (n: Need) => void;
  place: (n: Need) => void; takeOut: (n: Need) => void; matchTable: (n: Need) => void;
  placePanel: (n: Need) => void; feed: (nodeId: string, from: string | null) => void;
}

const GROUPS: { key: string; label: string; kinds: NeedKind[]; note: string }[] = [
  { key: 'choose', label: 'Needs your choice', kinds: ['panel', 'end', 'feeder'], note: 'The drawing doesn\'t say enough, so Breeze asks instead of guessing.' },
  { key: 'count', label: 'Table and 3D don\'t match', kinds: ['place', 'extra'], note: 'Place what is missing, or take out what isn\'t there.' },
  { key: 'wiring', label: 'Suggested wiring', kinds: ['wiring'], note: 'Dashed in the 3D. It isn\'t priced until you accept it.' },
  { key: 'note', label: 'Good to know', kinds: ['note'], note: 'Nothing to fix. Shown so nothing goes missing without a word.' },
];

/** Panel, circuit number, number of wires and wire size for one circuit. */
export function ChangeWiring({ c, data, onSave, onCancel }: { c: ElecCircuit; data: ElectricalData; onSave: (x: WiringChange) => void; onCancel: () => void }) {
  const s = settingsOf(data);
  const [v, setV] = useState<WiringChange>({ nodeId: c.nodeId, ckt: Number(c.ckt) || 1, wires: wiresIn(c, s), wire: c.wire || s.branchWire });
  const clash = data.circuits.find((x) => x.id !== c.id && x.nodeId === v.nodeId && Number(x.ckt) === v.ckt);
  const ok = v.ckt > 0 && v.wires > 0 && v.wires <= 60 && !!v.wire.trim() && !clash;
  return (
    <div className="bv-change" onClick={(e) => e.stopPropagation()}>
      <label>Panel<select className="bv-input" value={v.nodeId} onChange={(e) => setV({ ...v, nodeId: e.target.value })}>{data.nodes.map((n) => <option key={n.id} value={n.id}>{n.id === TBD && n.name === 'TBD' ? 'Not placed yet' : n.name}</option>)}</select></label>
      <label>Circuit<input className="bv-input" type="number" min={1} max={999} value={v.ckt || ''} onChange={(e) => setV({ ...v, ckt: Math.round(+e.target.value) })} /></label>
      <label>Wires<input className="bv-input" type="number" min={1} max={60} value={v.wires || ''} onChange={(e) => setV({ ...v, wires: Math.round(+e.target.value) })} /></label>
      <label>Wire size<input className="bv-input" value={v.wire} maxLength={80} list="bv-wire-sizes" onChange={(e) => setV({ ...v, wire: e.target.value })} /></label>
      <datalist id="bv-wire-sizes">{['#12 THHN', '#10 THHN', '#8 THHN', '#6 THHN', '#4 THHN', '#3 THHN', '#1 THHN'].map((w) => <option key={w} value={w} />)}</datalist>
      {clash && <div className="bv-warn small" style={{ gridColumn: '1 / -1' }}>Circuit {v.ckt} is already used for {clash.desc || 'something else'}.</div>}
      <div className="bv-row" style={{ gridColumn: '1 / -1' }}><button className="bv-btn primary" disabled={!ok} onClick={() => onSave({ ...v, wire: v.wire.trim() })}><Check size={14} />Use this</button><button className="bv-btn ghost" onClick={onCancel}>Cancel</button></div>
    </div>
  );
}

/** Accept, Change or Ignore for one circuit's wiring; once decided, what was decided and a way back. */
export function WiringActions({ c, data, choose, act }: { c: ElecCircuit; data: ElectricalData; choose?: boolean; act: NeedActions }) {
  const [edit, setEdit] = useState(false);
  if (edit) return <ChangeWiring c={c} data={data} onCancel={() => setEdit(false)} onSave={(x) => { act.change(c.id, x); setEdit(false); }} />;
  const change = <button className={`bv-btn ${choose ? 'primary' : ''}`} onClick={() => setEdit(true)}><Pencil size={13} />{choose ? 'Choose' : 'Change'}</button>;
  if (!undecided(c)) return (
    <div className="bv-row small"><span className="muted">{c.decision?.status === 'ignored' ? 'Left out: not priced.' : c.decision ? `Accepted${c.decision.by ? ` by ${c.decision.by}` : ''}.` : 'Set by hand.'}</span>{change}
      {c.decision && <button className="bv-btn ghost" onClick={() => act.reset([c.id])}><Undo2 size={13} />Back to suggestion</button>}</div>
  );
  return (
    <div className="bv-row" onClick={(e) => e.stopPropagation()}>
      {choose && change}
      <button className={`bv-btn ${choose ? '' : 'primary'}`} onClick={() => act.accept([c.id])}><Check size={14} />{choose ? 'Accept as is' : 'Accept'}</button>
      {!choose && change}
      <button className="bv-btn ghost" onClick={() => act.ignore([c.id])}>Ignore</button>
    </div>
  );
}

function Fix({ n, data, act }: { n: Need; data: ElectricalData; act: NeedActions }) {
  const [from, setFrom] = useState('');
  if (n.kind === 'note') return null;
  if (n.kind === 'wiring') { const c = data.circuits.find((x) => x.id === n.circuitId); return c ? <WiringActions c={c} data={data} choose={n.choose} act={act} /> : null; }
  if (n.kind === 'end') return (
    <div className="bv-row">
      {n.end?.to && <button className={`bv-btn ${n.choose ? '' : 'primary'}`} onClick={() => act.joinEnd(n, n.end!.to!.id)}><Check size={14} />Connect it</button>}
      <button className={`bv-btn ${n.choose ? 'primary' : ''}`} onClick={() => act.pickEnd(n)}><Crosshair size={14} />Tap where it goes</button>
      <button className="bv-btn ghost" onClick={() => act.joinEnd(n, null)}>Leave it</button>
    </div>
  );
  if (n.kind === 'panel') return <div className="bv-row"><button className="bv-btn primary" onClick={() => act.placePanel(n)}><MapPin size={14} />Show where it is</button></div>;
  if (n.kind === 'feeder') {
    const node = data.nodes.find((x) => x.id === n.nodeId);
    return (
      <div className="bv-row">
        {node?.fedFrom && <button className="bv-btn primary" onClick={() => act.feed(n.nodeId!, node.fedFrom!)}><Check size={14} />Accept</button>}
        <select className="bv-input" aria-label={`What feeds ${node?.name}`} value={from} onChange={(e) => { setFrom(e.target.value); if (e.target.value) act.feed(n.nodeId!, e.target.value === 'service' ? null : e.target.value); }}>
          <option value="">Pick what feeds it…</option>
          <option value="service">The main service</option>
          {data.nodes.filter((x) => x.id !== n.nodeId && x.name !== 'TBD').map((x) => <option key={x.id} value={x.id}>Panel {x.name}</option>)}
        </select>
      </div>
    );
  }
  return (
    <div className="bv-row">
      {n.kind === 'place' ? <button className="bv-btn primary" onClick={() => act.place(n)}><MapPin size={14} />Place {n.n === 1 ? 'it' : 'them'}</button> : <button className="bv-btn primary" onClick={() => act.takeOut(n)}><Crosshair size={14} />Tap the extra{n.n === 1 ? '' : 's'}</button>}
      <button className="bv-btn ghost" onClick={() => act.matchTable(n)}>Change the table instead</button>
    </div>
  );
}

export function NeedsPanel({ needs, data, locked, picked, onPick, act, onClose }: {
  needs: Need[]; data: ElectricalData; locked: boolean; picked: string | null; onPick: (n: Need) => void; act: NeedActions; onClose: () => void;
}) {
  const groups = GROUPS.map((g) => ({ ...g, list: needs.filter((n) => g.kinds.includes(n.kind)) })).filter((g) => g.list.length);
  const ready = needs.filter((n) => n.kind === 'wiring' && !n.choose);
  const drawn = ready.filter((n) => n.fromDrawing);
  const done = data.circuits.filter((c) => c.decision?.status === 'accepted' || (c.source === 'manual' && !c.decision)).length;
  const [armed, setArmed] = useState(false);
  return (
    <div className="bv-panel wide bv-needs">
      <div className="bv-panel-h">What needs attention<button className="bv-x" onClick={onClose} aria-label="Close"><X size={15} /></button></div>
      {!needs.length && <div className="bv-row"><CheckCircle2 size={18} color="#5cff7a" /><span>Everything is connected and matches the table.</span></div>}
      {groups.map((g) => (
        <section key={g.key}>
          <div className="bv-needs-h"><b>{g.label}</b><span>{g.list.length}</span></div>
          <div className="muted small">{g.note}{g.key === 'wiring' && done ? ` ${done} circuit${done === 1 ? '' : 's'} accepted so far.` : ''}</div>
          {g.key === 'wiring' && !locked && ready.length > 1 && (
            <div className="bv-row" style={{ marginTop: 6 }}>
              {drawn.length > 1 && <button className="bv-btn" onClick={() => act.accept(drawn.map((n) => n.circuitId!))}><Check size={14} />Accept the {drawn.length} marked on the drawing</button>}
              <button className={`bv-btn ghost ${armed ? 'on' : ''}`} onClick={() => { if (!armed) { setArmed(true); return; } setArmed(false); act.accept(ready.map((n) => n.circuitId!)); }}>{armed ? `Tap again to accept all ${ready.length}` : `Accept all ${ready.length}`}</button>
            </div>
          )}
          {g.list.slice(0, 200).map((n) => (
            <div key={n.key} className={`bv-need ${picked === n.key ? 'on' : ''} ${n.choose ? 'choose' : ''}`} onClick={() => onPick(n)} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) onPick(n); }}>
              <div className="bv-row between"><b>{n.title}</b>{n.kind === 'wiring' && <small>{circuitName(data.circuits.find((c) => c.id === n.circuitId)!, data)}</small>}</div>
              {(picked === n.key || n.kind !== 'wiring') && <div className="small muted">{n.text}</div>}
              {picked === n.key && !locked && <div style={{ marginTop: 6 }} onClick={(e) => e.stopPropagation()}><Fix n={n} data={data} act={act} /></div>}
            </div>
          ))}
          {g.list.length > 200 && <div className="muted small mt">And {g.list.length - 200} more. They show here as you finish these.</div>}
        </section>
      ))}
    </div>
  );
}

/** One tapped wire: what it is, how many wires of what size, how far, and whether it is accepted. */
export function WireCard({ route, data, need, locked, act, onClose, panelName }: {
  route: Route; data: ElectricalData; need?: Need; locked: boolean; act: NeedActions; onClose: () => void; panelName: (id: string) => string;
}) {
  const c = data.circuits.find((x) => x.id === route.circuitId);
  const what = route.kind === 'feeder' ? `Feeder from ${panelName(route.from)} to ${panelName(route.to)}` : route.kind === 'homerun' ? `Homerun to panel ${c ? panelName(c.nodeId) : '?'}` : route.kind === 'whip' ? 'Fixture whip' : route.from === route.to ? 'Drop down the wall' : 'Wire between devices';
  return (
    <div className="bv-card bv-review">
      <div className="bv-row between"><div className="bv-card-k">{c ? `Circuit ${circuitName(c, data)}` : 'Feeder'}</div><button className="bv-x" onClick={onClose} aria-label="Close"><X size={15} /></button></div>
      <div className="bv-name">{what}</div>
      <div>{route.kind === 'whip' ? route.wire : <>{route.conductors} wires, {route.wire ?? 'size not set'}{route.conduit ? <>, in {route.size} {route.conduit}</> : null}</>}</div>
      <div className="muted small">{r1(route.lengthFt)} ft{route.basis === 'measured' ? ', measured on the drawing' : route.basis === 'edited' ? ', set by hand' : ', worked out from the model'}{route.stub ? '. It stops at its arrow on the sheet until the panel is placed' : ''}</div>
      {need && <div className="small mt">{need.title}. {need.text}</div>}
      {c && !locked && <div className="mt"><WiringActions key={c.id} c={c} data={data} choose={need?.choose} act={act} /></div>}
    </div>
  );
}
