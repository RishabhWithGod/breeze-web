// The "What needs attention" list behind the 3D view: every place the wiring or the counts are not settled yet, in plain
// words, with the fix Breeze suggests. Nothing here changes the takeoff; the estimator accepts, changes or ignores each
// one. Where the drawings don't say enough to suggest something, the list asks instead of making something up.
import type { Detection, ElecCircuit, ElectricalData } from './types';
import { kindOf, type Kind } from '@/pages/takeoffs/plan/model';
import { isCircuitDevice, looseEnds, OPEN, placeNodes, settingsOf, spanning, TBD, wireWords, type LooseEnd, type Net, type NetItem, type P3, type Route } from './electrical';

export type NeedKind = 'panel' | 'end' | 'feeder' | 'place' | 'extra' | 'wiring' | 'note';
export interface Need {
  key: string; kind: NeedKind;
  /** True when the drawings don't say enough, so the estimator has to pick. */
  choose: boolean;
  title: string; text: string;
  floor: number | null; at: P3 | null;
  circuitId?: string; nodeId?: string; detId?: string; end?: LooseEnd;
  /** Devices it is about, and for counts how many are still to place (or too many). */
  itemIds: string[]; n: number;
  /** The wiring comes from a circuit number printed on the drawing (else it is worked out by Breeze). */
  fromDrawing?: boolean;
}

const WORD: Partial<Record<Kind, [string, string]>> = {
  troffer: ['light', 'lights'], exit: ['exit sign', 'exit signs'], receptacle: ['outlet', 'outlets'], gfci: ['GFCI outlet', 'GFCI outlets'], switch: ['switch', 'switches'],
  junction: ['equipment connection', 'equipment connections'], panel: ['panel', 'panels'], firealarm: ['fire alarm device', 'fire alarm devices'], lowvolt: ['data or low-voltage device', 'data or low-voltage devices'],
};
/** "9 lights and 1 switch" */
export function countWords(items: { kind: string }[]): string {
  const by = new Map<string, number>();
  for (const i of items) by.set(i.kind, (by.get(i.kind) ?? 0) + 1);
  const parts = [...by].sort((a, b) => b[1] - a[1]).map(([k, n]) => { const w = WORD[k as Kind] ?? ['item', 'items']; return `${n} ${w[n === 1 ? 0 : 1]}`; });
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? '';
}
export const circuitName = (c: ElecCircuit, data: ElectricalData) => `${data.nodes.find((n) => n.id === c.nodeId)?.name ?? '?'}-${c.ckt}`;
/** Breeze's suggestion that nobody has accepted, changed or ignored yet. */
export const undecided = (c: ElecCircuit) => !c.decision && c.source !== 'manual';

/** Kinds that stand somewhere on a plan, so a count can be compared with what is in the model. */
const ON_PLAN = new Set<Kind>(['troffer', 'exit', 'receptacle', 'gfci', 'switch', 'junction', 'panel', 'firealarm', 'lowvolt']);

export function buildNeeds(net: Net, data: ElectricalData, routes: Route[], detections: Detection[], opts: { counts?: boolean; sized?: Set<string>; offPlan?: Record<string, { page: number; n: number }[]>; offRuns?: { id: string; detId: string | null; page: number; length: number | null }[]; sheetName?: (page: number) => string } = {}): Need[] {
  const out: Need[] = [];
  const s = settingsOf(data);
  const dets = new Map(detections.map((d) => [d.id, d]));
  const where = placeNodes(net, data);
  const onCircuit = new Map<string, NetItem[]>();
  for (const i of net.items) { const c = data.links[i.id]?.circuitId; if (c && c !== OPEN && isCircuitDevice(i.kind)) onCircuit.set(c, [...(onCircuit.get(c) ?? []), i]); }

  // Panels with circuits but no place on the plan.
  for (const n of data.nodes) {
    if (where.has(n.id)) continue;
    const cs = data.circuits.filter((c) => c.nodeId === n.id && c.decision?.status !== 'ignored' && onCircuit.has(c.id));
    if (!cs.length) continue;
    const first = onCircuit.get(cs[0].id)![0];
    const many = `${cs.length} circuit${cs.length === 1 ? '' : 's'}`;
    out.push({
      key: `panel:${n.id}`, kind: 'panel', choose: true, nodeId: n.id, itemIds: [], n: cs.length, floor: first.floor, at: [first.x, first.y, first.z],
      title: n.id === TBD && n.name === 'TBD' ? 'Where is the electrical panel?' : `Where is panel ${n.name}?`,
      text: n.id === TBD && n.name === 'TBD' ? `No electrical panel was found on these sheets, so ${many} can't be taken back to one. Tap its spot in the 3D and the wires will run to it.`
        : `The drawing sends ${many} to panel ${n.name}, but doesn't show where it stands. Wires stop at their arrow on the sheet until you tap the panel's spot.`,
    });
  }
  // Panels nothing is shown feeding. One panel with nothing above it is the main one, so it isn't asked about.
  const inUse = new Set(data.circuits.filter((c) => onCircuit.has(c.id)).map((c) => c.nodeId));
  const tops = data.nodes.filter((n) => !n.fedFrom && n.fedFromSource !== 'manual' && n.type === 'panel' && n.id !== TBD && inUse.has(n.id));
  const asked = data.nodes.some((n) => !n.fedFrom && (n.fedFromSource === 'manual' || n.type !== 'panel')) || tops.length > 1 ? tops : [];
  for (const n of [...asked, ...data.nodes.filter((n) => n.fedFrom && n.fedFromSource === 'inferred' && inUse.has(n.id))]) {
    const p = where.get(n.id);
    const from = n.fedFrom ? data.nodes.find((x) => x.id === n.fedFrom)?.name : null;
    out.push({
      key: `feeder:${n.id}`, kind: 'feeder', choose: !from, nodeId: n.id, itemIds: p ? [p.id] : [], n: 1, floor: p?.floor ?? null, at: p ? [p.x, p.y, p.z] : null,
      title: `What feeds panel ${n.name}?`, text: from ? `The drawing doesn't say. Suggested: a feeder from panel ${from}.` : 'The drawing doesn\'t say. Pick the panel that feeds it, or say it comes straight from the main service.',
    });
  }
  // Drawn wires with an end that reaches nothing.
  for (const e of looseEnds(net, data, (id) => (id ? dets.get(id)?.name ?? '' : ''))) {
    const name = (e.run.detId && dets.get(e.run.detId)?.name) || e.run.label || 'This wire';
    const toName = e.to ? (e.to.detId && dets.get(e.to.detId)?.name) || e.to.label || (WORD[e.to.kind as Kind]?.[0] ?? 'item') : '';
    out.push({
      key: `end:${e.key}`, kind: 'end', choose: !e.sure, end: e, itemIds: e.to ? [e.to.id] : [], n: 1, floor: e.run.floor, at: e.at, title: `${name}: one end is loose`,
      text: e.sure ? `It stops ${e.distFt} ft short. Suggested: connect it to ${toName}.`
        : e.to ? `The drawing doesn't show what it connects to. The closest is ${toName}, ${e.distFt} ft away. Connect it there, or tap what it should go to.` : 'The drawing doesn\'t show what it connects to. Tap what it should go to.',
    });
  }
  // The table's counts against what stands in the model.
  if (opts.counts !== false) for (const d of detections) {
    if (d.unit !== 'EA' || d.status === 'rejected' || !ON_PLAN.has(kindOf(d))) continue;
    const here = net.items.filter((i) => i.detId === d.id);
    const have = here.reduce((a, i) => a + ((i as { n?: number }).n ?? 1), 0);
    const diff = d.qty - have;
    if (!diff) continue;
    const at = here[0];
    const off = diff > 0 ? opts.offPlan?.[d.id] : undefined;
    const seen = off?.length ? ` ${off.reduce((a, x) => a + x.n, 0) === 1 ? 'It is' : 'They are'} marked on ${off.map((x) => opts.sheetName?.(x.page) ?? `page ${x.page}`).join(' and ')}, away from the floor plan.` : '';
    out.push({
      key: `${diff > 0 ? 'place' : 'extra'}:${d.id}`, kind: diff > 0 ? 'place' : 'extra', choose: true, detId: d.id, n: Math.abs(diff), itemIds: here.map((i) => i.id), floor: at?.floor ?? null, at: at ? [at.x, at.y, at.z] : null,
      title: diff > 0 ? `${d.name}: ${diff} still to place` : `${d.name}: ${-diff} too many in the 3D`,
      text: diff > 0 ? `The table says ${d.qty}, the 3D has ${have}.${seen} Tap where ${diff === 1 ? (have ? 'the other one goes' : 'it goes') : have ? 'the others go' : 'they go'}.${isCircuitDevice(kindOf(d)) ? ' Its wires are then suggested.' : ''}` : `The table says ${d.qty}, the 3D has ${have}. Take out the extra${diff === -1 ? '' : 's'}, or set the table to ${have}.`,
    });
  }
  // Wires drawn on a detail or a routing plan at another scale: they can't be stood up in the model, so it says so.
  for (const r of opts.offRuns ?? []) {
    const d = r.detId ? dets.get(r.detId) : undefined;
    if (!d || d.status === 'rejected') continue;
    const page = opts.sheetName?.(r.page) ?? `page ${r.page}`;
    out.push({ key: `note:${r.id}`, kind: 'note', choose: false, detId: d.id, itemIds: [], n: 1, floor: null, at: null, title: `${d.name}: drawn on a separate plan`,
      text: `${page} shows it on a routing plan or detail of its own, at a different scale, so it isn't drawn in this building. It stays in the table${d.unit === 'FT' || d.unit === 'LF' ? ` at ${d.qty} ft` : ''} and is priced from there.` });
  }
  // Wiring Breeze worked out, one line per circuit.
  for (const c of data.circuits) {
    const items = onCircuit.get(c.id);
    if (!items || !undecided(c)) continue;
    const fromDrawing = c.source === 'documented';
    // Motors and equipment need their own breaker and wire size; without a panel schedule that isn't known.
    const unsized = !c.wires && !opts.sized?.has(c.id) && items.some((i) => i.kind === 'junction' && !/junction|j-box|\bbox\b/i.test((i.detId && dets.get(i.detId)?.name) || 'box'));
    const mine = routes.filter((r) => r.circuitId === c.id && r.kind !== 'whip' && r.kind !== 'feeder');
    const base = mine.find((r) => r.kind === 'homerun')?.conductors ?? Math.min(...mine.map((r) => r.conductors), 99);
    const sw = mine.find((r) => r.conductors > base);
    const rooms = [...new Set(items.map((i) => i.room).filter((x): x is string => !!x))];
    const place = rooms.length ? ` in ${rooms.slice(0, 2).join(' and ')}${rooms.length > 2 ? ` and ${rooms.length - 2} more` : ''}` : '';
    const node = data.nodes.find((n) => n.id === c.nodeId);
    const known = !!node && node.name !== 'TBD';
    const first = items[0];
    const wires = base === 99 ? '' : `${base} wires, ${s.branchWire} (${wireWords(base, c)}), in ${s.branchSize} ${s.branchConduit}${sw ? `, and ${sw.conductors} wires to the switch${items.filter((i) => i.kind === 'switch').length === 1 ? '' : 'es'} (${wireWords(sw.conductors, c, true)})` : ''}`;
    out.push({
      key: `wiring:${c.id}`, kind: 'wiring', choose: unsized, circuitId: c.id, fromDrawing, itemIds: items.map((i) => i.id), n: items.length, floor: first.floor, at: [first.x, first.y, first.z],
      title: `${countWords(items)}${place}`,
      text: `${fromDrawing ? `The drawing puts ${items.length === 1 ? 'it' : 'these'} on circuit ${circuitName(c, data)}, but doesn't show every wire.` : `No wire or circuit is shown for ${items.length === 1 ? 'it' : 'these'}.`} Suggested: ${unsized ? 'a starting point of ' : ''}${wires}, ${known ? `to panel ${node!.name}, circuit ${c.ckt}` : 'to the panel once you place it'}.${unsized ? ' The drawing doesn\'t give the breaker or wire size this equipment needs, so please choose.' : ''}`,
    });
  }
  const order: NeedKind[] = ['panel', 'end', 'feeder', 'place', 'extra', 'wiring', 'note'];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || Number(!!b.fromDrawing) - Number(!!a.fromDrawing));
}

/* ------------------------------------------------------------------ fire alarm and data */

/** A path shown so nothing hangs loose, for systems that aren't on a power panel. Never part of the wire that is priced. */
export interface SignalPath { id: string; floor: number; system: 'fire alarm' | 'low voltage'; pts: P3[]; detId: string | null }
const isControl = (name: string) => /control (panel|unit)|\bfac[pu]\b/i.test(name);

/**
 * Fire alarm devices joined one to the next and back to the control panel; data and low-voltage outlets with their stub up
 * above the ceiling, which is how both are put in. Items that stay or come out get none.
 */
export function signalPaths(net: Net, nameOf: (detId: string | null) => string, plenumFt = 1): SignalPath[] {
  const out: SignalPath[] = [];
  for (const f of net.floors) {
    const z = f.ceiling + plenumFt - 0.3;
    const here = net.items.filter((i) => i.floor === f.lvl);
    for (const i of here) if (i.kind === 'lowvolt') out.push({ id: `lv-${i.id}`, floor: f.lvl, system: 'low voltage', detId: i.detId, pts: [[i.x, i.y, i.z], [i.x, i.y, z + 0.6]] });
    const fa = here.filter((i) => i.kind === 'firealarm');
    if (!fa.length) continue;
    const start = fa.find((i) => isControl(nameOf(i.detId) || i.label || '')) ?? fa[0];
    for (const i of fa) out.push({ id: `fa-${i.id}`, floor: f.lvl, system: 'fire alarm', detId: i.detId, pts: [[i.x, i.y, i.z], [i.x, i.y, z]] });
    for (const [a, b] of spanning(fa, start)) out.push({ id: `fa-${a.id}-${b.id}`, floor: f.lvl, system: 'fire alarm', detId: b.detId, pts: [[a.x, a.y, z], [b.x, a.y, z], [b.x, b.y, z]] });
  }
  return out;
}

/** Circuit decisions applied to the chain: accept, ignore, or put back to a suggestion. */
export function decide(data: ElectricalData, circuitIds: string[], status: 'accepted' | 'ignored' | null, by: string, at: string): ElectricalData {
  const ids = new Set(circuitIds);
  return { ...data, approved: null, circuits: data.circuits.map((c) => { if (!ids.has(c.id)) return c; const { decision: _was, ...rest } = c; void _was; return status ? { ...rest, decision: { status, by, at } } : rest; }) };
}
/** The runs whose wiring the estimator has accepted: circuits accepted or set by hand, runs approved one by one, and feeders that aren't guesses. */
export function acceptedRoutes(routes: Route[], data: ElectricalData): Route[] {
  const ok = new Set(data.circuits.filter((c) => c.decision?.status === 'accepted' || (!c.decision && c.source === 'manual')).map((c) => c.id));
  const node = new Map(data.nodes.map((n) => [n.id, n]));
  return routes.filter((r) => r.status === 'approved' || (r.status === 'suggested' && (r.kind === 'feeder' ? node.get(r.to)?.fedFromSource === 'manual' || !!node.get(r.to)?.feederCircuitId || !!node.get(r.to)?.feeder : !!r.circuitId && ok.has(r.circuitId))));
}
