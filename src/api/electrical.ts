// The electrical chain behind a takeoff: service and gear, the feeders between them, panels, circuits and the devices on
// each circuit. From that chain it works out wire and conduit runs (homeruns, branch runs, fixture whips and feeders,
// horizontal and vertical apart), the material they need, and checks the model for gaps (floating wires, devices on no
// circuit, plan counts that don't match the panel schedules).
//
// Pure functions with no browser or server imports: the web app, the phone apps and the API all run the same math.
// Units are feet. A placed item stands on a floor at x (east), y (south), z (height above that floor).
import type { ElecCircuit, ElecLink, ElecNode, ElecNodeType, ElecOrigin, ElecSettings, ElecSystem, ElectricalData, RouteEdit, CalcLine, Commodity, Detection, EstimateLine, Takeoff } from './types';

export type { ElecCircuit, ElecLink, ElecNode, ElecNodeType, ElecOrigin, ElecSettings, ElecSystem, ElectricalData, RouteEdit, CalcLine };

/* ------------------------------------------------------------------ the model the math reads */

export type P3 = [number, number, number];
/** One placed thing on a floor, the shape of the Building view's items. */
export interface NetItem { id: string; detId: string | null; kind: string; floor: number; x: number; y: number; z: number; page: number | null; room?: string; label?: string }
/** One drawn or measured run, the shape of the Building view's runs. */
export interface NetRun { id: string; detId: string | null; kind: string; floor: number; pts: P3[]; length: number; page: number | null; label?: string; layer?: string }
export interface NetFloor {
  lvl: number; name: string; elev: number; ceiling: number; w: number; h: number; scaleGuess?: boolean;
  /** How far this floor's feet sit from the building's: two floors can be drawn at different places on the paper. */
  dx?: number; dy?: number;
  /** Walls and doors when known (read from the sheet, or the sample building): used by the coordination checks. */
  walls?: { a: [number, number]; b: [number, number]; exterior?: boolean }[]; doors?: { x: number; y: number; w: number; dir: 'h' | 'v' }[];
}
/** A homerun tag printed on a plan sheet ("H1BA-13"), in feet on its floor. */
export interface NetTag { panel: string; ckts: number[]; floor: number; x: number; y: number; page: number | null }
/** The item id of a panel the estimator put in place by hand. */
export const spotId = (nodeId: string) => `ps-${nodeId}`;
export interface Net { floors: NetFloor[]; items: NetItem[]; runs: NetRun[]; tags?: NetTag[] }

/** A panel schedule as the takeoff AI reads it (services/ai schema PanelSchedule). */
export interface PanelScheduleIn { panel: string; page?: number; voltage?: string | null; circuits: { ckt: number; desc: string; amps?: number | null; poles?: number; va?: number | null; phase?: string | null }[] }

export const DEFAULT_SETTINGS: ElecSettings = {
  branchConduit: 'EMT', branchSize: '3/4"', branchWire: '#12 THHN', branchConductors: 3,
  homerunConduit: 'EMT', homerunSize: '3/4"',
  feederConduit: 'EMT', feederSize: '2"', feederWire: '#3/0 THHN', feederConductors: 4,
  whipFt: 6, whipCable: 'MC 12/2 fixture whip', plenumFt: 1,
  conduitWastePct: 5, wireWastePct: 10, makeupFt: 1, panelMakeupFt: 5,
  couplingEveryFt: 10, strapEveryFt: 10, boxPerFixture: true, panelTopFt: 6.5,
  lightingVaLimit: 1920, powerVaLimit: 1440,
};
export const settingsOf = (d?: ElectricalData | null): ElecSettings => ({ ...DEFAULT_SETTINGS, ...(d?.settings ?? {}) });

/** Volt-amps a device puts on its circuit, the usual estimating values (NEC 220.14(I) for receptacles). */
const VA: Record<string, number> = { troffer: 40, exit: 5, receptacle: 180, gfci: 180, junction: 180, switch: 0 };
/** Things that sit on a branch circuit. Panels, boxes, fittings and runs don't. */
const ON_CIRCUIT = new Set(['troffer', 'exit', 'receptacle', 'gfci', 'switch', 'junction']);
const FIXTURE = new Set(['troffer', 'exit']);
export const isCircuitDevice = (kind: string) => ON_CIRCUIT.has(kind);
export const systemOf = (kind: string): ElecSystem => (kind === 'troffer' || kind === 'exit' || kind === 'switch' ? 'lighting' : kind === 'junction' ? 'equipment' : 'power');

export const SYSTEM_LABEL: Record<ElecSystem, string> = { lighting: 'Lighting', power: 'Receptacles', equipment: 'Equipment', 'fire alarm': 'Fire alarm', 'low voltage': 'Low voltage', other: 'Other' };
export const NODE_LABEL: Record<ElecNodeType, string> = { service: 'Service', switchgear: 'Switchgear', transformer: 'Transformer', panel: 'Panel', disconnect: 'Disconnect', generator: 'Generator', ats: 'Transfer switch' };
export const ORIGIN_LABEL: Record<ElecOrigin, string> = { documented: 'From the drawings', inferred: 'Suggested by Breeze', manual: 'Set by hand' };

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const h2 = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
export const r1 = (n: number) => Math.round(n * 10) / 10;

/* ------------------------------------------------------------------ distribution from the drawings */

/** Panel names written on a drawing ("Panel LP-1, 208Y/120V" → "LP-1"). */
export function panelNameFrom(text: string): string | null {
  const m = text.match(/\b(?:panel(?:board)?|pnl)\s*[:#-]?\s*([A-Z0-9][A-Z0-9.\-]{0,11})/i) ?? text.match(/\b((?:LP|PP|RP|HP|DP|MDP|MSB|LDP|EP|EM|H|L|P)[- ]?\d{0,3}[A-Z]?(?:-\d{1,2})?)\b/);
  const n = m?.[1]?.replace(/[.,]$/, '');
  return n && /\d|^(MDP|MSB|LDP)$/i.test(n) ? n.toUpperCase() : null;
}
/** Reads what feeds a panel from schedule notes or circuit text: "FED FROM MDP", "SUBFEED TO LP-2". */
function fedFromText(text: string): string | null {
  const m = text.match(/fed\s+from\s+(?:panel\s+)?([A-Z0-9][A-Z0-9\-]{0,11})/i);
  return m ? m[1].toUpperCase() : null;
}
const subfeedTo = (desc: string) => desc.match(/\b(?:sub-?feed|feeder|panel)\s*(?:to\s*)?(?:panel\s*)?((?:LP|PP|RP|HP|DP|EP|L|P|H)[- ]?\d{1,3}[A-Z]?(?:-\d{1,2})?)\b/i)?.[1]?.toUpperCase() ?? null;

const systemFromDesc = (desc: string): ElecSystem => {
  const d = desc.toLowerCase();
  if (/fire|facp|fa\b|smoke/.test(d)) return 'fire alarm';
  if (/light|ltg|lts|exit|emerg/.test(d)) return 'lighting';
  if (/recep|rcpt|rec\b|outlet|gfi|gfci|conv/.test(d)) return 'power';
  if (/data|tel|av\b|security|camera|card/.test(d)) return 'low voltage';
  if (/spare|space/.test(d)) return 'other';
  return 'equipment';
};

/**
 * Panels and circuits from the panel schedules the AI read: documented, so they're trusted over anything guessed. A
 * schedule circuit that feeds another panel becomes that panel's feeder. Keeps every manual entry already in `prev`.
 */
export function distributionFromSchedules(schedules: PanelScheduleIn[], prev?: ElectricalData | null): Pick<ElectricalData, 'nodes' | 'circuits'> {
  const nodes = [...(prev?.nodes ?? [])];
  const circuits = [...(prev?.circuits ?? [])];
  const byName = new Map(nodes.map((n) => [norm(n.name), n]));
  for (const s of schedules) {
    const name = s.panel?.trim();
    if (!name) continue;
    let node = byName.get(norm(name));
    if (!node) {
      node = { id: `pnl-${norm(name).toLowerCase()}`, name: name.toUpperCase(), type: /^(MSB|SWBD|MDS)/i.test(name) ? 'switchgear' : 'panel', voltage: s.voltage ?? null, fedFrom: null, source: 'documented', page: s.page ?? null };
      nodes.push(node);
      byName.set(norm(name), node);
    } else if (node.source !== 'manual') {
      node.voltage = node.voltage ?? s.voltage ?? null;
      node.page = node.page ?? s.page ?? null;
    }
    for (const c of s.circuits ?? []) {
      if (!Number.isFinite(c.ckt)) continue;
      const id = `${node.id}-${c.ckt}`;
      if (circuits.some((x) => x.id === id && x.source === 'manual')) continue;
      const row: ElecCircuit = { id, nodeId: node.id, ckt: c.ckt, desc: c.desc ?? '', amps: c.amps ?? null, poles: c.poles ?? 1, va: c.va ?? null, phase: c.phase ?? null, source: 'documented', system: systemFromDesc(c.desc ?? '') };
      const at = circuits.findIndex((x) => x.id === id);
      // What the estimator decided about its wiring stays with it.
      if (at >= 0) circuits[at] = { ...row, ...(circuits[at].wires ? { wires: circuits[at].wires } : {}), ...(circuits[at].wire ? { wire: circuits[at].wire } : {}), ...(circuits[at].decision ? { decision: circuits[at].decision } : {}) }; else circuits.push(row);
    }
  }
  // A circuit labeled "Panel LP-2" or "Subfeed to LP-2" is LP-2's feeder.
  for (const c of circuits) {
    const to = subfeedTo(c.desc);
    const child = to ? byName.get(norm(to)) : undefined;
    if (child && child.id !== c.nodeId && !child.fedFrom && child.source !== 'manual') { child.fedFrom = c.nodeId; child.feederCircuitId = c.id; }
  }
  for (const n of nodes) if (!n.fedFrom) {
    const from = fedFromText(n.notes ?? '');
    const p = from ? byName.get(norm(from)) : undefined;
    if (p && p.id !== n.id) n.fedFrom = p.id;
  }
  return { nodes, circuits };
}

/* ------------------------------------------------------------------ where each node sits */

/** The placed panel item for each node: the one linked by hand, else one whose label names it, else the nearest panel on its floor. */
export function placeNodes(net: Net, data: ElectricalData): Map<string, NetItem> {
  const panels = net.items.filter((i) => i.kind === 'panel');
  const out = new Map<string, NetItem>();
  const taken = new Set<string>();
  for (const n of data.nodes) {
    const it = n.itemId ? panels.find((p) => p.id === n.itemId) : undefined;
    if (it) { out.set(n.id, it); taken.add(it.id); }
  }
  for (const n of data.nodes) {
    if (out.has(n.id)) continue;
    const it = panels.find((p) => !taken.has(p.id) && p.label && panelNameFrom(p.label) && norm(panelNameFrom(p.label)!) === norm(n.name));
    if (it) { out.set(n.id, it); taken.add(it.id); }
  }
  // Last: a node with a known floor takes a free panel on that floor. A node with no floor and no matching label is
  // placed only when it is the one node left and there is one panel left; otherwise it stays unplaced (and the check
  // says so) rather than landing on a panel on some other floor.
  for (const n of data.nodes) {
    if (out.has(n.id) || n.floor == null) continue;
    const it = panels.find((p) => !taken.has(p.id) && p.floor === n.floor);
    if (it) { out.set(n.id, it); taken.add(it.id); }
  }
  const leftNodes = data.nodes.filter((n) => !out.has(n.id)), leftPanels = panels.filter((p) => !taken.has(p.id));
  if (leftNodes.length === 1 && leftPanels.length === 1 && leftNodes[0].floor == null) out.set(leftNodes[0].id, leftPanels[0]);
  return out;
}

/**
 * Fills in what the drawings didn't say: a panel for every panel on the plan, and a circuit for every group of devices
 * by floor, room and system, each sized to the circuit's load limit. Everything added is marked `inferred` so the
 * reviewer can tell it apart from what the drawings show. Manual and documented entries are never changed.
 */
export function inferChain(net: Net, data: ElectricalData): ElectricalData {
  const s = settingsOf(data);
  const kept = withoutStale(net, data);
  const nodes = kept.nodes, circuits = kept.circuits, links = kept.links;
  const tags = net.tags ?? [];
  // A panel for every panel named in a homerun tag on the sheets, and the circuit the tag names.
  for (const t of tags) if (!nodes.some((n) => norm(n.name) === norm(t.panel))) nodes.push({ id: `pnl-${norm(t.panel).toLowerCase()}`, name: t.panel, type: 'panel', voltage: null, fedFrom: null, source: 'documented', page: t.page });
  const placed = placeNodes(net, { ...data, nodes });
  const used = new Set([...placed.values()].map((i) => i.id));
  // A node for every panel on the plan that the schedules didn't name.
  for (const p of net.items.filter((i) => i.kind === 'panel' && !used.has(i.id))) {
    const nm = (p.label && panelNameFrom(p.label)) || `P-${p.floor}${String.fromCharCode(65 + nodes.filter((n) => n.floor === p.floor).length)}`;
    if (nodes.some((n) => norm(n.name) === norm(nm))) continue;
    nodes.push({ id: `pnl-${p.id}`, name: nm, type: 'panel', voltage: null, fedFrom: null, itemId: p.id, floor: p.floor, source: 'inferred' });
  }
  const where = placeNodes(net, { ...data, nodes });
  const floorNodes = (f: number) => nodes.filter((n) => where.get(n.id)?.floor === f);
  // Panels on upper floors with nothing feeding them: fed from the main panel (the lowest floor's first panel).
  const root = [...nodes].sort((a, b) => (where.get(a.id)?.floor ?? 99) - (where.get(b.id)?.floor ?? 99))[0];
  for (const n of nodes) if (!n.fedFrom && root && n.id !== root.id && n.source !== 'manual' && n.fedFromSource !== 'manual' && n.type === 'panel' && !tags.length) { n.fedFrom = root.id; n.fedFromSource = 'inferred'; }

  // Devices with no circuit yet, grouped by floor, room and system.
  const groups = new Map<string, NetItem[]>();
  for (const i of net.items) {
    if (!isCircuitDevice(i.kind) || links[i.id]) continue;
    const key = `${i.floor}|${i.room ?? `zone ${Math.floor(i.x / 30)}-${Math.floor(i.y / 30)}`}|${systemOf(i.kind)}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  if (!nodes.length && groups.size) nodes.push({ id: TBD, name: 'TBD', type: 'panel', voltage: null, fedFrom: null, floor: null, source: 'inferred' });
  // Each homerun tag belongs to the group of devices it is printed next to (on its own sheet). A group with one tag is
  // on that circuit; with several, each device goes to the nearest one.
  const keyOf = new Map<string, string>();
  for (const [k, list] of groups) for (const i of list) keyOf.set(i.id, k);
  const tagged = new Map<string, NetTag[]>();
  for (const t of tags) {
    let best: string | null = null, bd = TAG_REACH_FT;
    for (const i of net.items) {
      const k = keyOf.get(i.id);
      if (!k || i.floor !== t.floor || (t.page !== null && i.page !== t.page)) continue;
      const d = Math.hypot(i.x - t.x, i.y - t.y);
      if (d < bd) { bd = d; best = k; }
    }
    if (best) tagged.set(best, [...(tagged.get(best) ?? []), t]);
  }
  for (const [key, list] of tagged) {
    const [, room, sys] = key.split('|');
    const near = new Map<NetTag, NetItem[]>();
    for (const i of groups.get(key)!) { const t = [...list].sort((a, b) => h2(a, i) - h2(b, i))[0]; near.set(t, [...(near.get(t) ?? []), i]); }
    for (const [t, items] of near) {
      const node = nodes.find((n) => norm(n.name) === norm(t.panel))!;
      const sorted = [...items].sort((a, b) => a.x - b.x || a.y - b.y);
      sorted.forEach((i, n) => {
        const ckt = t.ckts[Math.min(t.ckts.length - 1, Math.floor((n * t.ckts.length) / sorted.length))];
        let c = circuits.find((x) => x.nodeId === node.id && Number(x.ckt) === ckt);
        if (!c) { c = { id: circuits.some((x) => x.id === `${node.id}-${ckt}`) ? `${node.id}-${ckt}-t` : `${node.id}-${ckt}`, nodeId: node.id, ckt, desc: `${SYSTEM_LABEL[sys as ElecSystem]} ${room}`, amps: 20, poles: 1, va: 0, phase: null, source: 'documented', system: sys as ElecSystem }; circuits.push(c); }
        links[i.id] = { circuitId: c.id, source: 'documented' };
      });
    }
    groups.delete(key);
  }
  /** The panel the sheets use for this system nearest here: lights and receptacles are often on different panels. */
  const tagNode = (i: NetItem, sys: string) => {
    const t = [...tagged].filter(([k]) => k.endsWith(`|${sys}`)).flatMap(([, l]) => l).filter((x) => x.floor === i.floor).sort((a, b) => h2(a, i) - h2(b, i))[0];
    return t ? nodes.find((n) => norm(n.name) === norm(t.panel)) : undefined;
  };
  const nextCkt = (nodeId: string) => {
    const nums = [...circuits.filter((c) => c.nodeId === nodeId).map((c) => Number(c.ckt) || 0), ...tags.filter((t) => norm(t.panel) === norm(nodes.find((n) => n.id === nodeId)?.name ?? '')).flatMap((t) => t.ckts)];
    let n = 1;
    while (nums.includes(n)) n++;
    return n;
  };
  for (const [key, items] of [...groups.entries()].sort()) {
    const [fl, room, sys] = key.split('|');
    const floor = +fl;
    // The nearest panel on this floor, else the nearest anywhere.
    const cands = floorNodes(floor).length ? floorNodes(floor) : nodes;
    const c0 = items[0];
    const node = tagNode(c0, sys) ?? [...cands].sort((a, b) => dist(where.get(a.id), c0) - dist(where.get(b.id), c0))[0];
    if (!node) continue;
    // A documented circuit whose description names this room and system takes the devices first.
    const roomNo = room.match(/\d{2,4}[A-Z]?/)?.[0];
    const doc = roomNo ? circuits.find((c) => c.nodeId === node.id && c.source === 'documented' && c.system === sys && new RegExp(`\\b${roomNo}\\b`).test(c.desc)) : undefined;
    if (doc) { for (const i of items) links[i.id] = { circuitId: doc.id, source: 'inferred' }; continue; }
    const limit = sys === 'lighting' ? s.lightingVaLimit : s.powerVaLimit;
    // Devices added to a room later join its suggested circuit while there is room on it.
    const name = `${SYSTEM_LABEL[sys as ElecSystem]} ${room}`;
    let cur: ElecCircuit | null = circuits.find((c) => c.nodeId === node.id && c.source === 'inferred' && !c.decision && c.desc === name) ?? null;
    let load = cur?.va ?? 0;
    for (const i of [...items].sort((a, b) => a.x - b.x || a.y - b.y)) {
      const va = VA[i.kind] ?? 180;
      if (!cur || (load + va > limit && load > 0)) {
        const n = nextCkt(node.id);
        cur = { id: circuits.some((x) => x.id === `ckt-${node.id}-${n}`) ? `ckt-${node.id}-${n}-${circuits.length}` : `ckt-${node.id}-${n}`, nodeId: node.id, ckt: n, desc: name, amps: 20, poles: 1, va: 0, phase: null, source: 'inferred', system: sys as ElecSystem };
        circuits.push(cur);
        load = 0;
      }
      load += va;
      cur.va = (cur.va ?? 0) + va;
      links[i.id] = { circuitId: cur.id, source: 'inferred' };
    }
  }
  return { ...data, nodes, circuits, links };
}
/** The stand-in panel used when the sheets show none, until the estimator says where the panel is. */
export const TBD = 'pnl-tbd';
/** How far from a homerun tag its devices can be (ft). */
const TAG_REACH_FT = 30;

/** A spot on floor `from`, in floor `to`'s feet: straight up or down through the building. */
export const onFloor = <T extends { x: number; y: number }>(p: T, from: NetFloor | undefined, to: NetFloor | undefined): T =>
  ({ ...p, x: p.x + (from?.dx ?? 0) - (to?.dx ?? 0), y: p.y + (from?.dy ?? 0) - (to?.dy ?? 0) });

/** A copy of the saved chain without what the model no longer has: links to items that are gone, and suggested circuits
 * and panels nobody has decided on that are left with nothing. Anything from the drawings or set by hand is kept. */
function withoutStale(net: Net, data: ElectricalData) {
  const items = new Map(net.items.map((i) => [i.id, i]));
  const runs = new Set(net.runs.map((r) => r.id));
  const edited = new Set((data.edits ?? []).map((e) => e.routeId));
  const links: Record<string, ElecLink> = {};
  for (const [k, l] of Object.entries(data.links)) {
    const i = items.get(k);
    if (l.source !== 'manual' && !runs.has(k) && (!i || !isCircuitDevice(i.kind))) continue;
    links[k] = l;
  }
  const used = new Set(Object.values(links).map((l) => l.circuitId));
  const panels = net.items.filter((i) => i.kind === 'panel');
  let nodes = data.nodes.map((n) => ({ ...n }));
  let circuits = data.circuits.map((c) => ({ ...c })).filter((c) => c.source !== 'inferred' || c.decision || used.has(c.id) || [...edited].some((e) => e.includes(c.id)));
  const tbd = nodes.find((n) => n.id === TBD);
  if (tbd && !tbd.itemId && panels.length) {
    // The panel is on the plan now: it takes the stand-in's place.
    const p = panels.find((x) => !nodes.some((n) => n.itemId === x.id)) ?? panels[0];
    const name = (p.label && panelNameFrom(p.label)) || `P-${p.floor}A`;
    if (!nodes.some((n) => n !== tbd && norm(n.name) === norm(name))) Object.assign(tbd, { name, itemId: p.id, floor: p.floor });
  }
  // A suggested panel that stood on something that isn't a power panel any more (or is gone).
  const gone = new Set(nodes.filter((n) => n.source === 'inferred' && (n.itemId ? !panels.some((p) => p.id === n.itemId) : n.id === TBD && panels.length > 0 && n.name === 'TBD')
    && !circuits.some((c) => c.nodeId === n.id && (c.source !== 'inferred' || c.decision))).map((n) => n.id));
  if (gone.size) {
    const dropped = new Set(circuits.filter((c) => gone.has(c.nodeId)).map((c) => c.id));
    circuits = circuits.filter((c) => !dropped.has(c.id));
    for (const [k, l] of Object.entries(links)) if (dropped.has(l.circuitId)) delete links[k];
    nodes = nodes.filter((n) => !gone.has(n.id)).map((n) => (n.fedFrom && gone.has(n.fedFrom) ? { ...n, fedFrom: null } : n));
  }
  return { nodes, circuits, links };
}
const dist = (a: NetItem | undefined, b: { x: number; y: number }) => (a ? h2(a, b) : 1e9);

/* ------------------------------------------------------------------ routes */

export type RouteKind = 'homerun' | 'branch' | 'whip' | 'feeder';
export interface Route {
  id: string;
  kind: RouteKind;
  circuitId: string | null;
  nodeId: string | null;
  floor: number;
  /** What it connects, by item id (or node id for feeders). */
  from: string; to: string;
  /** Floor-relative points; feeders between floors use the source floor and carry `rise`. */
  pts: P3[];
  horizFt: number; vertFt: number;
  /** Length before any hand edit, and the length used. */
  calcFt: number; lengthFt: number;
  conduit: string | null; size: string | null;
  wire: string | null; conductors: number;
  /** A ground written separately from the phase conductors (feeders), as its own wire line. */
  groundWire?: string; groundConductors?: number;
  /** calculated: worked out by Breeze; measured: a hand or AI run on the drawing took its place; edited: changed by hand. */
  basis: 'calculated' | 'measured' | 'edited';
  status: 'suggested' | 'approved' | 'open' | 'proposed';
  /** How the length was found, in words, for the calculation view. */
  how: string;
  /** The homerun stops at its tag on the sheet, because the panel itself isn't on the plan. */
  stub?: boolean;
}

/**
 * Wires in a circuit's runs: a hot for each pole, a neutral (single pole only) and a ground. A run to a switch carries
 * one more, the switched hot going back to the lights. A count set by hand on the circuit is used as it is.
 */
export function wiresIn(c: Pick<ElecCircuit, 'poles' | 'wires'>, s: Pick<ElecSettings, 'branchConductors'>, toSwitch = false): number {
  if (c.wires) return c.wires;
  return (c.poles > 1 ? c.poles + 1 : s.branchConductors) + (toSwitch ? 1 : 0);
}
/** The same wires in words: "hot, switched hot, neutral and ground". */
export function wireWords(n: number, c: Pick<ElecCircuit, 'poles' | 'wires'>, toSwitch = false): string {
  if (c.wires || (c.poles <= 1 && n !== (toSwitch ? 4 : 3))) return `${n} wires`;
  return c.poles > 1 ? `${c.poles} hots${toSwitch ? ', a switched hot' : ''} and a ground` : toSwitch ? 'hot, switched hot, neutral and ground' : 'hot, neutral and ground';
}

const segLen = (pts: P3[]) => pts.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1], p[2] - pts[i][2]), 0);

/** Splits a 3D polyline's length into its horizontal and vertical parts. */
export function splitHV(pts: P3[]) {
  let h = 0, v = 0;
  for (let i = 1; i < pts.length; i++) { h += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); v += Math.abs(pts[i][2] - pts[i - 1][2]); }
  return { h, v };
}

/* ------------------------------------------------------------------ routing around the building */

/** Clear space kept under the floor above when a run is lowered to fit (slab, beams and their fireproofing). */
export const STRUCTURE_CLEAR_FT = 0.5;
/** Least room between the ceiling and the floor above to run conduit in at all. */
const MIN_PLENUM_FT = 0.75;
/** How far past the end of a wall a detour goes. */
const AROUND_FT = 1.5;

/** The height to run at above this floor's ceiling: the usual plenum height, lowered to stay clear of the floor above
 * when it would hit it. When there is no room at all, the usual height is kept and the slab check flags it. */
export function runHeight(f: NetFloor | undefined, above: NetFloor | undefined, plenumFt: number): { z: number; lowered: boolean } {
  const ceil = f?.ceiling ?? 9;
  const z = ceil + plenumFt;
  if (!f || !above) return { z, lowered: false };
  const room = above.elev - f.elev;
  if (z <= room - STRUCTURE_CLEAR_FT) return { z, lowered: false };
  if (room - ceil < MIN_PLENUM_FT) return { z, lowered: false };
  return { z: r1(room - STRUCTURE_CLEAR_FT), lowered: true };
}

/** Real penetrations of the walls along a path, plus any turn placed on a wall (a detour may not bend on one). Ends are
 * left alone: a device on an outside wall is fine. */
const crossings = (pts: [number, number][], walls: { a: [number, number]; b: [number, number] }[]) => {
  let n = 0;
  for (let i = 1; i < pts.length; i++) for (const w of walls) if (cross(pts[i - 1], pts[i], w.a, w.b)) n++;
  for (const p of pts.slice(1, -1)) for (const w of walls) if (onWall(p, w)) n++;
  return n;
};
const onWall = (p: [number, number], w: { a: [number, number]; b: [number, number] }) => {
  const cr = (w.b[0] - w.a[0]) * (p[1] - w.a[1]) - (w.b[1] - w.a[1]) * (p[0] - w.a[0]);
  const l = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) || 1;
  return Math.abs(cr) / l < 1e-6 && p[0] >= Math.min(w.a[0], w.b[0]) - 1e-6 && p[0] <= Math.max(w.a[0], w.b[0]) + 1e-6 && p[1] >= Math.min(w.a[1], w.b[1]) - 1e-6 && p[1] <= Math.max(w.a[1], w.b[1]) + 1e-6;
};
const len2 = (pts: [number, number][]) => pts.slice(1).reduce((a, p, i) => a + Math.abs(p[0] - pts[i][0]) + Math.abs(p[1] - pts[i][1]), 0);

/**
 * A path square to the building from a to b that goes through as few outside walls as it can: the usual L (across, then
 * along), the other L, or a detour past the end of a wall in the way, staying inside the floor. Only outside walls are
 * avoided (runs above the ceiling pass over inside walls); beams and ducts aren't on the drawings we read, so they're not.
 * Returns the usual L when nothing better exists, so the wall check still flags it.
 */
export function pathAround(a: [number, number], b: [number, number], f: NetFloor | undefined): { pts: [number, number][]; around: number } {
  const usual: [number, number][] = [a, [b[0], a[1]], b];
  const walls = f && !f.scaleGuess ? (f.walls ?? []).filter((w) => w.exterior) : [];
  if (!walls.length) return { pts: usual, around: 0 };
  const base = crossings(usual, walls);
  if (!base) return { pts: usual, around: 0 };
  const inside = (p: [number, number]) => !f || (p[0] >= 0 && p[1] >= 0 && p[0] <= f.w && p[1] <= f.h);
  const cands: [number, number][][] = [[a, [a[0], b[1]], b]];
  for (const w of walls) {
    const dx = w.b[0] - w.a[0], dy = w.b[1] - w.a[1], l = Math.hypot(dx, dy) || 1;
    for (const [e, s] of [[w.a, -1], [w.b, 1]] as const) {
      const p: [number, number] = [e[0] + (s * dx * AROUND_FT) / l, e[1] + (s * dy * AROUND_FT) / l];
      cands.push([a, [a[0], p[1]], [b[0], p[1]], b], [a, [p[0], a[1]], [p[0], b[1]], b]);
    }
  }
  let best = usual, bn = base, bl = len2(usual);
  for (const c of cands) {
    if (!c.every(inside)) continue;
    const n = crossings(c, walls), l = len2(c);
    if (n < bn || (n === bn && n < base && l < bl - 1e-6)) { best = c; bn = n; bl = l; }
  }
  // Drop points that don't turn (an L found by a detour that collapsed).
  const pts = best.filter((p, i) => i === 0 || i === best.length - 1 || !((p[0] === best[i - 1][0] && p[0] === best[i + 1][0]) || (p[1] === best[i - 1][1] && p[1] === best[i + 1][1])));
  return { pts, around: base - bn };
}
const lift = (pts: [number, number][], z: number): P3[] => pts.map((p) => [p[0], p[1], z]);

/** The shortest tree joining a list of things, square to the building, from `start` outward: each pair is [already joined, next]. */
export function spanning<T extends { id: string; x: number; y: number }>(list: T[], start: T): [T, T][] {
  const left = new Map(list.filter((i) => i.id !== start.id).map((i) => [i.id, { i, from: start, d: h2(i, start) }]));
  const out: [T, T][] = [];
  while (left.size) {
    let best: { i: T; from: T; d: number } | null = null;
    for (const e of left.values()) if (!best || e.d < best.d) best = e;
    left.delete(best!.i.id);
    out.push([best!.from, best!.i]);
    for (const e of left.values()) { const d = h2(e.i, best!.i); if (d < e.d) { e.d = d; e.from = best!.i; } }
  }
  return out;
}

/** The way from one device back to its panel: its own drop or whip, each branch run in between, the homerun, and the feeder. */
export function pathToPanel(routes: Route[], itemId: string): Route[] {
  const own = routes.find((r) => (r.kind === 'whip' || r.kind === 'branch') && r.from === itemId && r.to === itemId);
  if (!own) return [];
  const same = routes.filter((r) => r.circuitId === own.circuitId && r.floor === own.floor && r.kind !== 'feeder');
  const into = new Map(same.filter((r) => r.kind === 'branch' && r.from !== r.to).map((r) => [r.to, r]));
  const out = [own];
  for (let at = itemId, n = 0; into.has(at) && n < 5000; n++) { const r = into.get(at)!; out.push(r); at = r.from; }
  const hr = same.find((r) => r.kind === 'homerun');
  if (hr) out.push(hr);
  const fd = routes.find((r) => r.kind === 'feeder' && r.to === own.nodeId);
  if (fd) out.push(fd);
  return out;
}

/**
 * Works out every run the chain needs. For each circuit on each floor: a branch tree joining its devices the short way
 * (minimum spanning tree, routed square to the building above the ceiling), a drop to each wall device, a whip to each
 * fixture, and one homerun from the device nearest the panel back to it. Feeders join each panel to what feeds it,
 * with a riser between floors. Hand edits and measured runs linked to a circuit take precedence.
 */
export function computeRoutes(net: Net, data: ElectricalData): Route[] {
  const s = settingsOf(data);
  const floorOf = new Map(net.floors.map((f) => [f.lvl, f]));
  const where = placeNodes(net, data);
  const byCircuit = new Map<string, NetItem[]>();
  for (const i of net.items) {
    const l = data.links[i.id];
    if (l && isCircuitDevice(i.kind)) byCircuit.set(l.circuitId, [...(byCircuit.get(l.circuitId) ?? []), i]);
  }
  // Runs on the drawing linked to a circuit (a traced homerun): they replace the calculated homerun for that circuit.
  const measuredFor = new Map<string, NetRun[]>();
  for (const r of net.runs) { const l = data.links[r.id]; if (l) measuredFor.set(l.circuitId, [...(measuredFor.get(l.circuitId) ?? []), r]); }
  const edits = new Map((data.edits ?? []).map((e) => [e.routeId, e]));
  const routes: Route[] = [];
  const push = (r: Omit<Route, 'lengthFt' | 'basis' | 'status' | 'calcFt'> & { basis?: Route['basis'] }) => {
    const calcFt = r1(r.horizFt + r.vertFt);
    const e = edits.get(r.id);
    const lengthFt = e?.lengthFt != null ? e.lengthFt : calcFt;
    routes.push({ ...r, calcFt, lengthFt, basis: e?.lengthFt != null ? 'edited' : r.basis ?? 'calculated', status: e?.status ?? (off.has(r.circuitId ?? '') ? 'open' : ok.has(r.circuitId ?? '') ? 'approved' : 'suggested') });
  };
  const ok = new Set(data.circuits.filter((c) => c.decision?.status === 'accepted').map((c) => c.id)), off = new Set(data.circuits.filter((c) => c.decision?.status === 'ignored').map((c) => c.id));

  for (const c of data.circuits) {
    const devs = byCircuit.get(c.id) ?? [];
    const home = where.get(c.nodeId);
    const perFloor = new Map<number, NetItem[]>();
    for (const d of devs) perFloor.set(d.floor, [...(perFloor.get(d.floor) ?? []), d]);
    for (const [fl, list] of perFloor) {
      const f = floorOf.get(fl);
      const panel = home && home.floor !== fl ? onFloor(home, floorOf.get(home.floor), f) : home;
      const above = [...net.floors].filter((g) => f && g.elev > f.elev).sort((x, y) => x.elev - y.elev)[0];
      const { z: zr, lowered } = runHeight(f, above, s.plenumFt);
      const lowWords = lowered ? `, kept ${r1(STRUCTURE_CLEAR_FT * 12)} in under the floor above at ${r1(zr)} ft` : '';
      // Minimum spanning tree over the devices, distances square to the building, starting from the one nearest the panel.
      // (on another floor: nearest the riser above or below the panel)
      // (with no panel on the plan: nearest the circuit's own tag on the sheet, where its homerun arrow is)
      const nm = norm(data.nodes.find((n) => n.id === c.nodeId)?.name ?? '');
      const tag = panel ? undefined : (net.tags ?? []).filter((t) => t.floor === fl && norm(t.panel) === nm && t.ckts.includes(Number(c.ckt))).map((t) => ({ t, d: Math.min(...list.map((i) => h2(i, t))) })).sort((a, b) => a.d - b.d)[0]?.t;
      const aim = panel ?? tag;
      const start = aim ? [...list].sort((a, b) => h2(a, aim) - h2(b, aim))[0] : list[0];
      const edges = spanning(list, start);
      const hasLight = list.some((i) => FIXTURE.has(i.kind));
      const leg = (...xs: NetItem[]) => hasLight && xs.some((i) => i.kind === 'switch');
      for (const [a, b] of edges) {
        const path = pathAround([a.x, a.y], [b.x, b.y], f);
        const horiz = len2(path.pts);
        push({ id: `br-${c.id}-${a.id}-${b.id}`, kind: 'branch', circuitId: c.id, nodeId: c.nodeId, floor: fl, from: a.id, to: b.id, pts: lift(path.pts, zr), horizFt: horiz, vertFt: 0,
          conduit: s.branchConduit, size: s.branchSize, wire: c.wire || s.branchWire, conductors: wiresIn(c, s, leg(a, b)),
          how: path.around ? `${r1(horiz)} ft square to the building, around ${path.around === 1 ? 'an outside wall' : `${path.around} outside walls`}, above the ceiling${lowWords}` : `${r1(Math.abs(a.x - b.x))} ft + ${r1(Math.abs(a.y - b.y))} ft square to the building, above the ceiling${lowWords}` });
      }
      // Each wall device drops from the ceiling run; each fixture gets a whip.
      for (const d of list) {
        if (FIXTURE.has(d.kind)) {
          push({ id: `wh-${d.id}`, kind: 'whip', circuitId: c.id, nodeId: c.nodeId, floor: fl, from: d.id, to: d.id, pts: [[d.x, d.y, zr], [d.x, d.y, Math.min(d.z, zr)]], horizFt: Math.max(0, s.whipFt - Math.max(0, zr - d.z)), vertFt: Math.min(s.whipFt, Math.max(0, zr - d.z)),
            conduit: null, size: null, wire: s.whipCable, conductors: 1, how: `${s.whipFt} ft whip per fixture` });
        } else {
          const drop = Math.max(0, zr - d.z);
          push({ id: `dr-${d.id}`, kind: 'branch', circuitId: c.id, nodeId: c.nodeId, floor: fl, from: d.id, to: d.id, pts: [[d.x, d.y, zr], [d.x, d.y, d.z]], horizFt: 0, vertFt: drop,
            conduit: s.branchConduit, size: s.branchSize, wire: c.wire || s.branchWire, conductors: wiresIn(c, s, leg(d)), how: `Drop from ${r1(zr)} ft above the floor to the box at ${r1(d.z)} ft` });
        }
      }
      // The homerun: from the first device back to the panel (or to the floor's riser when the panel is on another floor).
      const measured = measuredFor.get(c.id)?.filter((r) => r.floor === fl) ?? [];
      if (measured.length) {
        const pts = measured[0].pts;
        const hv = splitHV(pts);
        const k = measured.reduce((a, r) => a + r.length, 0);
        const scale = hv.h + hv.v > 0 ? k / (hv.h + hv.v) : 1;
        push({ id: `hr-${c.id}-${fl}`, kind: 'homerun', circuitId: c.id, nodeId: c.nodeId, floor: fl, from: start.id, to: c.nodeId, pts, horizFt: r1(hv.h * scale), vertFt: r1(hv.v * scale), basis: 'measured',
          conduit: s.homerunConduit, size: s.homerunSize, wire: c.wire || s.branchWire, conductors: wiresIn(c, s), how: `Traced on the drawing (${measured.length} run${measured.length === 1 ? '' : 's'})` });
      } else if (panel) {
        const sameFloor = panel.floor === fl;
        const target = sameFloor ? panel : { x: panel.x, y: panel.y };
        const ptop = s.panelTopFt;
        const path = pathAround([start.x, start.y], [target.x, target.y], f);
        const pts: P3[] = lift(path.pts, zr);
        if (sameFloor) pts.push([target.x, target.y, ptop]);
        else pts.push([target.x, target.y, (floorOf.get(panel.floor)?.elev ?? 0) - (floorOf.get(fl)?.elev ?? 0) + ptop]);
        const horiz = len2(path.pts);
        const aroundWords = path.around ? `, around ${path.around === 1 ? 'an outside wall' : `${path.around} outside walls`}` : '';
        // Vertical: from this floor's ceiling space to the panel's top, measured building-high, so a panel one floor
        // down adds the drop to its top and a panel one floor up takes the climb from below its floor.
        const riseFt = sameFloor ? 0 : Math.abs(((floorOf.get(fl)?.elev ?? 0) + zr) - ((floorOf.get(panel.floor)?.elev ?? 0) + ptop));
        const vert = sameFloor ? Math.max(0, zr - ptop) : riseFt;
        push({ id: `hr-${c.id}-${fl}`, kind: 'homerun', circuitId: c.id, nodeId: c.nodeId, floor: fl, from: start.id, to: c.nodeId, pts, horizFt: horiz, vertFt: vert,
          conduit: s.homerunConduit, size: s.homerunSize, wire: c.wire || s.branchWire, conductors: wiresIn(c, s),
          how: (sameFloor ? `${r1(horiz)} ft across the ceiling to the panel${aroundWords}, then ${r1(Math.max(0, zr - ptop))} ft down to its top` : `${r1(horiz)} ft to the riser above the panel${aroundWords}, then ${r1(riseFt)} ft between floors`) + lowWords });
      } else if (tag) {
        // The panel isn't on these sheets: the homerun goes as far as its arrow on the drawing, and says so.
        const path = pathAround([start.x, start.y], [tag.x, tag.y], f);
        push({ id: `hr-${c.id}-${fl}`, kind: 'homerun', circuitId: c.id, nodeId: c.nodeId, floor: fl, from: start.id, to: c.nodeId, pts: lift(path.pts, zr), horizFt: len2(path.pts), vertFt: 0, stub: true,
          conduit: s.homerunConduit, size: s.homerunSize, wire: c.wire || s.branchWire, conductors: wiresIn(c, s), how: `As far as the homerun tag ${tag.panel}-${c.ckt} on the sheet. The panel isn't placed on the plan, so the rest of the way isn't counted yet` });
      }
    }
  }
  // Feeders: each node to the node feeding it.
  for (const n of data.nodes) {
    if (!n.fedFrom) continue;
    const a0 = where.get(n.id), b = where.get(n.fedFrom);
    if (!a0 || !b) continue;
    const a = a0.floor === b.floor ? a0 : onFloor(a0, floorOf.get(a0.floor), floorOf.get(b.floor));
    const fa = floorOf.get(a.floor), fb = floorOf.get(b.floor);
    const za = (fa?.elev ?? 0) + s.panelTopFt, zb = (fb?.elev ?? 0) + s.panelTopFt;
    const zr = (fb?.ceiling ?? 9) + s.plenumFt;
    const horiz = h2(a, b);
    // Up from the source panel to its ceiling space, across, then up or down to the fed panel's top.
    const zrAbs = (fb?.elev ?? 0) + zr;
    const vert = a.floor === b.floor ? 2 * Math.max(0, zr - s.panelTopFt) : Math.max(0, zrAbs - zb) + Math.abs(zrAbs - za);
    // Floor-relative to the source floor; the last point is the fed panel's top, on its own floor.
    const pts: P3[] = [[b.x, b.y, s.panelTopFt], [b.x, b.y, zr], [a.x, b.y, zr], [a.x, a.y, zr], [a.x, a.y, za - (fb?.elev ?? 0)]];
    const spec = n.feeder ?? {};
    // A feeder length written on the drawings (riser diagram, schedule) is used as given, split like the calculated path.
    const given = typeof spec.lengthFt === 'number' && spec.lengthFt > 0 ? spec.lengthFt : null;
    const k = given && horiz + vert > 0 ? given / (horiz + vert) : 1;
    const parsed = spec.conductors ? parseConductors(spec.conductors) : null;
    push({ id: `fd-${n.id}`, kind: 'feeder', circuitId: n.feederCircuitId ?? null, nodeId: n.id, floor: b.floor, from: n.fedFrom, to: n.id, pts, horizFt: horiz * k, vertFt: vert * k,
      conduit: spec.conduit ? conduitType(spec.conduit) : s.feederConduit, size: spec.conduit ? conduitSize(spec.conduit) ?? s.feederSize : s.feederSize,
      wire: parsed?.wire ?? s.feederWire, conductors: parsed?.count ?? s.feederConductors,
      ...(parsed?.ground ? { groundWire: parsed.ground.wire, groundConductors: parsed.ground.count } : {}),
      basis: given ? 'measured' : 'calculated',
      how: given ? `${r1(given)} ft as given on the drawings` : a.floor === b.floor ? `${r1(horiz)} ft across, up and down at both panels` : `${r1(horiz)} ft across and ${r1(vert)} ft up and down between the two panels' tops` });
  }
  return routes;
}

// "4#3/0, 1#4G in 2" EMT" → parts.
const conduitType = (t: string) => (t.match(/\b(EMT|RMC|IMC|PVC|GRC|ENT|FMC|LFMC)\b/i)?.[1] ?? 'EMT').toUpperCase();
const conduitSize = (t: string) => t.match(/(\d+(?:[-\s]\d\/\d)?(?:\/\d)?)\s*(?:"|in\b)/)?.[1]?.concat('"') ?? null;
/**
 * A feeder's conductors as written: "4#3/0, 1#4G", "(3) SETS OF 4#350 KCMIL, 1#1/0 GND", "3#500 + 1#2G".
 * The phase and neutral group, times parallel sets; the ground on its own (one per set in its own conduit).
 */
export function parseConductors(t: string): { wire: string; count: number; ground: { wire: string; count: number } | null } | null {
  const sets = +(t.match(/\(?(\d+)\)?\s*SETS?\b/i)?.[1] ?? 1) || 1;
  const groups = [...t.matchAll(/(\d+)\s*#\s*(\d+\/0|\d+)\s*(KCMIL|MCM)?\s*(G\b|GND\b|GRD\b|GROUND\b|EG\b|EGC\b)?/gi)];
  if (!groups.length) return null;
  const size = (g: RegExpMatchArray) => `#${g[2]}${g[3] ? ' kcmil' : ''} THHN`;
  const main = groups.find((g) => !g[4]) ?? groups[0];
  const gnd = groups.find((g) => g !== main && (g[4] || groups.indexOf(g) > groups.indexOf(main)));
  return { wire: size(main), count: +main[1] * sets, ground: gnd ? { wire: size(gnd), count: +gnd[1] * sets } : null };
}

/* ------------------------------------------------------------------ material from routes */

/** Trade size in inches: '3/4"' → 0.75, '1-1/4"' → 1.25, '2"' → 2. */
export function sizeIn(size: string | null): number {
  const t = (size ?? '').trim();
  const m = t.match(/^(?:(\d+)[-\s])?(\d+)\/(\d+)/); // 3/4", 1-1/4", 1 1/2"
  if (m) return (m[1] ? +m[1] : 0) + +m[2] / +m[3];
  const w = t.match(/^(\d+(?:\.\d+)?)/);
  return w ? +w[1] : 0;
}
/** Right-angle turns along a run: each change of direction between segments. */
export function bendsIn(pts: P3[]): number {
  const dirs = pts.slice(1).map((p, i) => [p[0] - pts[i][0], p[1] - pts[i][1], p[2] - pts[i][2]]).filter((d) => Math.hypot(d[0], d[1], d[2]) > 1e-6)
    .map((d) => { const l = Math.hypot(d[0], d[1], d[2]); return d.map((v) => v / l); });
  let n = 0;
  for (let i = 1; i < dirs.length; i++) if (dirs[i][0] * dirs[i - 1][0] + dirs[i][1] * dirs[i - 1][1] + dirs[i][2] * dirs[i - 1][2] < 0.5) n++;
  return n;
}

/**
 * Turns runs into estimate lines: conduit by type and size, wire by size (conductors × length plus makeup at each box
 * and the panel), MC whips, and the fittings each run needs. Every line says which runs it came from and how, so the
 * estimator can check the math. Waste is added once, here, and shown on the line.
 */
export function materialsFrom(routes: Route[], data: ElectricalData): CalcLine[] {
  const s = settingsOf(data);
  // Fixtures end in their own box at the ceiling; a whip route is one per fixture.
  const fixtures = new Set(routes.filter((r) => r.kind === 'whip').map((r) => r.from));
  const lines = new Map<string, CalcLine>();
  const add = (key: string, base: Omit<CalcLine, 'qty' | 'baseQty' | 'routeIds' | 'horizFt' | 'vertFt'> & { qty: number }, r: Route, hv?: { h: number; v: number }) => {
    const l = lines.get(key) ?? { ...base, qty: 0, baseQty: 0, routeIds: [], horizFt: 0, vertFt: 0 };
    l.baseQty += base.qty;
    if (r && !l.routeIds.includes(r.id)) l.routeIds.push(r.id);
    if (hv) { l.horizFt += hv.h; l.vertFt += hv.v; }
    lines.set(key, l);
  };
  const live = routes.filter((r) => r.status !== 'open' && r.status !== 'proposed');
  for (const r of live) {
    const k = r.lengthFt / Math.max(0.01, r.calcFt);
    const hv = { h: r.horizFt * k, v: r.vertFt * k };
    if (r.kind === 'whip') {
      const wk = `whip|${r.wire}`;
      add(wk, { key: wk, name: r.wire ?? 'Fixture whip', group: 'Wire', unit: 'FT', wastePct: 0, allowance: 'Factory whip length, no waste', formula: `${s.whipFt} ft per fixture`, qty: r.lengthFt }, r, hv);
      if (s.boxPerFixture) add('box|fixture', { key: 'box|fixture', name: '4" square box with cover, for fixture whip', group: 'Boxes', unit: 'EA', wastePct: 0, allowance: 'One per fixture', formula: '1 per fixture', qty: 1 }, r);
      continue;
    }
    if (r.conduit) {
      const ck = `conduit|${r.conduit}|${r.size}`;
      add(ck, { key: ck, name: `${r.size} ${r.conduit} conduit`, group: 'Conduit', unit: 'FT', wastePct: s.conduitWastePct, allowance: '', formula: 'Horizontal + vertical run length', qty: r.lengthFt }, r, hv);
      // Fittings: a coupling per stick, a connector at each box end, a strap near each box and along the run.
      const ends = r.from === r.to ? 1 : 2;
      const fk = (t: string) => `${t}|${r.conduit}|${r.size}`;
      // Sticks joined end to end: n sticks need n - 1 couplings (a 10 ft run is one stick, 20 ft is two sticks and one coupling).
      const stick = Math.max(1, s.couplingEveryFt || 10), strapEvery = Math.max(1, s.strapEveryFt || 10);
      const couplings = Math.max(0, Math.ceil(r.lengthFt / stick - 1e-9) - 1);
      if (couplings) add(fk('coupling'), { key: fk('coupling'), name: `${r.size} ${r.conduit} coupling`, group: 'Fittings', unit: 'EA', wastePct: 0, allowance: '', formula: `1 between each ${s.couplingEveryFt} ft stick (sticks - 1)`, qty: couplings }, r);
      add(fk('connector'), { key: fk('connector'), name: `${r.size} ${r.conduit} connector`, group: 'Fittings', unit: 'EA', wastePct: 0, allowance: '', formula: '1 at each box or panel end', qty: ends }, r);
      add(fk('strap'), { key: fk('strap'), name: `${r.size} ${r.conduit} strap`, group: 'Fittings', unit: 'EA', wastePct: 0, allowance: '', formula: `1 within 3 ft of each end, then every ${s.strapEveryFt} ft`, qty: ends + Math.floor(r.lengthFt / strapEvery) }, r);
      // Elbows: conduit up to 1" is bent in the field (no fitting); larger conduit gets a factory 90 at each bend.
      const bends = bendsIn(r.pts);
      if (bends && sizeIn(r.size) > 1) add(fk('elbow'), { key: fk('elbow'), name: `${r.size} ${r.conduit} 90° elbow`, group: 'Fittings', unit: 'EA', wastePct: 0, allowance: 'Conduit up to 1" is field-bent', formula: '1 at each 90° turn of the run', qty: bends }, r);
    }
    if (r.wire) {
      // Makeup where conductors terminate: a feeder in a panel at each end; a homerun in its panel (its device end is
      // the device's own box, counted on that box's drop or whip box); a drop in its box; a ceiling branch between two
      // devices only at fixture boxes it ends in (wall-device boxes are counted on their drops, not twice).
      const fixtureEnds = r.kind === 'branch' && r.from !== r.to ? [r.from, r.to].filter((id) => fixtures.has(id)).length : 0;
      const makeup = r.kind === 'feeder' ? 2 * s.panelMakeupFt : r.kind === 'homerun' ? s.panelMakeupFt : r.from === r.to ? s.makeupFt : s.makeupFt * fixtureEnds;
      const wk = `wire|${r.wire}`;
      add(wk, { key: wk, name: `${r.wire} conductor`, group: 'Wire', unit: 'FT', wastePct: s.wireWastePct, allowance: `${s.makeupFt} ft makeup per box, ${s.panelMakeupFt} ft at each panel`, formula: 'Conductors × (run length + makeup)', qty: r.conductors * (r.lengthFt + makeup) }, r, hv);
      if (r.groundWire && r.groundConductors) {
        const gk = `wire|${r.groundWire}`;
        add(gk, { key: gk, name: `${r.groundWire} conductor`, group: 'Wire', unit: 'FT', wastePct: s.wireWastePct, allowance: `${s.panelMakeupFt} ft at each panel`, formula: 'Ground conductors × (run length + makeup)', qty: r.groundConductors * (r.lengthFt + makeup) }, r);
      }
    }
  }
  return [...lines.values()].filter((l) => l.baseQty > 0).map((l) => ({ ...l, horizFt: r1(l.horizFt), vertFt: r1(l.vertFt), qty: Math.ceil(l.baseQty * (1 + l.wastePct / 100)), baseQty: r1(l.baseQty) }))
    .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
}

/* ------------------------------------------------------------------ checks */

export type IssueLevel = 'critical' | 'warning' | 'info';
export type IssueKind =
  | 'floating_run' | 'open_end' | 'no_circuit' | 'fixture_unconnected' | 'circuit_no_panel' | 'missing_link' | 'duplicate' | 'off_floor'
  | 'mount_height' | 'unverified_scale' | 'route_conflict' | 'missing_spec' | 'count_2d_3d' | 'length_mismatch' | 'overloaded'
  | 'schedule_unused' | 'not_on_schedule' | 'panel_unplaced' | 'feeder_missing' | 'touching_unwired' | 'open_route'
  | 'wall_penetration' | 'panel_clearance' | 'blocked_door' | 'slab_clash' | 'model_clash';
export interface Issue {
  key: string; kind: IssueKind; level: IssueLevel; title: string; detail: string;
  /** What it is about: item, run, circuit or node ids, and where. */
  refs: string[]; floor: number | null; at: P3 | null;
}
export const ISSUE_LABEL: Record<IssueKind, string> = {
  floating_run: 'Floating wire or conduit', open_end: 'Run ends with nothing to connect to', no_circuit: 'Device on no circuit', fixture_unconnected: 'Fixture not connected',
  circuit_no_panel: 'Circuit with no panel', missing_link: 'Link to something that no longer exists', duplicate: 'Possible duplicate', off_floor: 'Outside its floor',
  mount_height: 'Mounting height differs', unverified_scale: 'Sheet scale not confirmed', route_conflict: 'Runs on top of each other', missing_spec: 'Missing wire or conduit spec',
  count_2d_3d: '2D and 3D counts differ', length_mismatch: 'Run length doesn\'t match its drawing', overloaded: 'Circuit over its load limit', schedule_unused: 'Schedule circuit with nothing on the plan',
  not_on_schedule: 'Circuit not on any panel schedule', panel_unplaced: 'Panel not found on the plan', feeder_missing: 'Panel with no feeder', touching_unwired: 'Touching but not wired together', open_route: 'Left open on purpose',
  wall_penetration: 'Runs through an outside wall', panel_clearance: 'Panel working space not clear', blocked_door: 'Device in a doorway', slab_clash: 'Run hits the floor above',
  model_clash: 'Run hits another trade\'s model',
};

/** Two points this close (feet) count as the same connection. */
const SNAP = 1.5;
/** Panels are wide, and runs enter anywhere along the top: allow more room around them. */
const PANEL_SNAP = 3;
const near = (p: P3, i: { x: number; y: number; z: number }, tolZ = 3) => Math.hypot(p[0] - i.x, p[1] - i.y) <= SNAP && Math.abs(p[2] - i.z) <= tolZ;

/** Tells whether a point of a drawn run lands on something: a device, box, panel or another run. */
function endChecker(net: Net) {
  const floors = new Map(net.floors.map((f) => [f.lvl, f]));
  const itemsOn = new Map<number, NetItem[]>(), runsOn = new Map<number, NetRun[]>();
  for (const i of net.items) if (i.kind !== 'demo') itemsOn.set(i.floor, [...(itemsOn.get(i.floor) ?? []), i]);
  for (const r of net.runs) runsOn.set(r.floor, [...(runsOn.get(r.floor) ?? []), r]);
  const hits = (p: P3, list: NetItem[]) => list.some((i) => near(p, i, 12) || (i.kind === 'panel' && Math.hypot(p[0] - i.x, p[1] - i.y) <= PANEL_SNAP && Math.abs(p[2] - i.z) <= 12));
  return (r: NetRun, p: P3) => {
    // A riser's top end lands on the floor above: check it against that floor's items, at that floor's height.
    const f = floors.get(r.floor);
    const up = f ? net.floors.filter((g) => g.elev > f.elev).sort((a, b) => a.elev - b.elev)[0] : undefined;
    return hits(p, itemsOn.get(r.floor) ?? [])
      || (!!up && !!f && p[2] >= up.elev - f.elev - 0.5 && hits([p[0] + (f.dx ?? 0) - (up.dx ?? 0), p[1] + (f.dy ?? 0) - (up.dy ?? 0), p[2] - (up.elev - f.elev)], itemsOn.get(up.lvl) ?? []))
      || (runsOn.get(r.floor) ?? []).some((o) => o.id !== r.id && (o.pts.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) <= SNAP)
        || o.pts.slice(1).some((q, k) => distToSeg(p, o.pts[k], q) <= SNAP)));
  };
}

/** A drawn run's end that reaches nothing, and what it most likely goes to. `sure` when the drawing points to one thing. */
export interface LooseEnd { key: string; run: NetRun; end: 'a' | 'b'; at: P3; to: NetItem | null; distFt: number; sure: boolean }
/** Equipment marks in a name ("RTU-1 feeder" and "Rooftop unit RTU-1" share RTU-1). */
const marksIn = (name: string) => new Set([...name.toUpperCase().matchAll(/\b([A-Z]{1,5})[- ]?(\d{1,3}[A-Z]?)\b/g)].map((m) => `${m[1]}${m[2]}`));
const END_REACH_FT = 25, NAMED_REACH_FT = 80, CLOSE_FT = 6;

export function looseEnds(net: Net, data: ElectricalData, nameOf: (detId: string | null) => string = () => ''): LooseEnd[] {
  const ok = endChecker(net);
  const out: LooseEnd[] = [];
  for (const r of net.runs) {
    if (r.pts.length < 2 || r.kind === 'groundring' || r.kind === 'groundwire' || data.links[r.id]?.circuitId === OPEN) continue;
    const marks = marksIn(`${nameOf(r.detId)} ${r.label ?? ''}`);
    const named = (i: NetItem) => marks.size > 0 && i.kind !== 'panel' && [...marksIn(`${nameOf(i.detId)} ${i.label ?? ''}`)].some((m) => marks.has(m));
    // A feeder named for its equipment ("RTU-1 feeder") has one end there, the nearer one; the other comes from a panel.
    const gear = net.items.filter((i) => i.floor === r.floor && named(i));
    const nearest = (p: P3) => Math.min(Infinity, ...gear.map((i) => Math.hypot(i.x - p[0], i.y - p[1])));
    const gearEnd = nearest(r.pts[0]) <= nearest(r.pts[r.pts.length - 1]) ? 'a' : 'b';
    for (const end of ['a', 'b'] as const) {
      const at = end === 'a' ? r.pts[0] : r.pts[r.pts.length - 1];
      const key = `${r.id}:${end}`;
      if (data.joins?.[key] || ok(r, at)) continue;
      const cands = net.items.filter((i) => i.floor === r.floor && i.kind !== 'demo' && i.kind !== 'existing' && i.kind !== 'lowvolt' && i.kind !== 'firealarm' && (!gear.length || gearEnd === end || i.kind === 'panel'))
        .map((i) => ({ i, d: Math.hypot(i.x - at[0], i.y - at[1]), named: named(i) }))
        .filter((c) => (gear.length && gearEnd !== end) || c.d <= (c.named ? NAMED_REACH_FT : END_REACH_FT)).sort((a, b) => Number(b.named) - Number(a.named) || a.d - b.d);
      const [first, second] = cands;
      const sure = !!first && (first.named || (first.d <= CLOSE_FT && (!second || second.d >= first.d * 1.5)));
      out.push({ key, run: r, end, at, to: first?.i ?? null, distFt: first ? r1(first.d) : 0, sure });
    }
  }
  return out;
}

/** The leg that takes a loose end to an item: square to the building at the run's height, then down or up to it. */
export function legTo(at: P3, i: { x: number; y: number; z: number }): P3[] {
  const pts: P3[] = [at, [i.x, at[1], at[2]], [i.x, i.y, at[2]], [i.x, i.y, i.z]];
  return pts.filter((p, k) => k === 0 || Math.hypot(p[0] - pts[k - 1][0], p[1] - pts[k - 1][1], p[2] - pts[k - 1][2]) > 0.01);
}

/** Drawn runs with the estimator's joins made: each joined end carried to the item picked for it, its length included. */
export function joinRuns<R extends NetRun>(runs: R[], items: NetItem[], joins: ElectricalData['joins']): R[] {
  if (!joins || !Object.keys(joins).length) return runs;
  const by = new Map(items.map((i) => [i.id, i]));
  return runs.map((r) => {
    const a = by.get(joins[`${r.id}:a`]?.to ?? ''), b = by.get(joins[`${r.id}:b`]?.to ?? '');
    if (r.pts.length < 2 || (!a && !b)) return r;
    const head = a ? legTo(r.pts[0], a) : [], tail = b ? legTo(r.pts[r.pts.length - 1], b) : [];
    const pts = [...head.slice(1).reverse(), ...r.pts, ...tail.slice(1)];
    return { ...r, pts, length: r1(r.length + segLen(pts) - segLen(r.pts)) };
  });
}

/**
 * The model health check: everything a reviewer should look at before the numbers are trusted. Critical issues block
 * sign-off until they're fixed or accepted with a reason; warnings are listed.
 */
export function checkModel(net: Net, data: ElectricalData, routes: Route[], opts: { detections?: { id: string; name: string; qty: number; unit: string; status: string }[]; scheduled?: Set<string> } = {}): Issue[] {
  const out: Issue[] = [];
  const add = (kind: IssueKind, level: IssueLevel, key: string, detail: string, refs: string[], floor: number | null, at: P3 | null, title = ISSUE_LABEL[kind]) =>
    out.push({ key: `${kind}:${key}`, kind, level, title, detail, refs, floor, at });
  const floors = new Map(net.floors.map((f) => [f.lvl, f]));
  const circuits = new Map(data.circuits.map((c) => [c.id, c]));
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  const where = placeNodes(net, data);
  const itemsOn = new Map<number, NetItem[]>();
  for (const i of net.items) itemsOn.set(i.floor, [...(itemsOn.get(i.floor) ?? []), i]);
  const endOk = endChecker(net);

  // Drawn runs: each end should land on a device, box, panel or another run.
  for (const r of net.runs) {
    if (r.pts.length < 2) continue;
    if (data.links[r.id]?.circuitId === OPEN) { add('open_route', 'info', r.id, 'Marked as an intentional open or proposed run.', [r.id], r.floor, r.pts[0]); continue; }
    // An end the estimator left open on purpose is not a problem.
    const left = (e: 'a' | 'b') => data.joins?.[`${r.id}:${e}`]?.to === null;
    const a = left('a') || endOk(r, r.pts[0]), b = left('b') || endOk(r, r.pts[r.pts.length - 1]);
    if (!a && !b) add('floating_run', 'critical', r.id, `${r.label ?? 'This run'} doesn't reach any device, box, panel or other run at either end.`, [r.id], r.floor, r.pts[0]);
    else if (!a || !b) add('open_end', 'warning', r.id, `${r.label ?? 'This run'} has one end that doesn't reach anything.`, [r.id], r.floor, !a ? r.pts[0] : r.pts[r.pts.length - 1]);
    // A run's stated length against its drawn shape (more than 15% apart).
    const drawn = segLen(r.pts);
    if (drawn > 5 && Math.abs(r.length - drawn) / drawn > 0.15) add('length_mismatch', 'warning', r.id, `Counted as ${r1(r.length)} ft but drawn ${r1(drawn)} ft long.`, [r.id], r.floor, r.pts[0]);
  }
  // Devices: on a circuit, on a floor, at a usual height, not doubled up.
  const zByKind = new Map<string, number[]>();
  for (const i of net.items) {
    const f = floors.get(i.floor);
    if (f && (i.x < -5 || i.y < -5 || i.x > f.w + 5 || i.y > f.h + 5)) add('off_floor', 'warning', i.id, `Sits outside ${f.name}'s outline.`, [i.id], i.floor, [i.x, i.y, i.z]);
    if (isCircuitDevice(i.kind)) {
      const l = data.links[i.id];
      if (!l) add(FIXTURE.has(i.kind) ? 'fixture_unconnected' : 'no_circuit', FIXTURE.has(i.kind) ? 'critical' : 'warning', i.id, `${i.label ?? kindWord(i.kind)}${i.room ? ` in ${i.room}` : ''} isn't on any circuit yet.`, [i.id], i.floor, [i.x, i.y, i.z]);
      else if (!circuits.has(l.circuitId)) add('missing_link', 'critical', i.id, 'Linked to a circuit that was removed.', [i.id], i.floor, [i.x, i.y, i.z]);
      const k = `${i.floor}|${i.kind}`;
      zByKind.set(k, [...(zByKind.get(k) ?? []), i.z]);
    }
  }
  for (const [k, zs] of zByKind) {
    const [fl, kind] = k.split('|');
    const mode = modeOf(zs);
    const odd = net.items.filter((i) => i.floor === +fl && i.kind === kind && Math.abs(i.z - mode) > 0.25);
    if (odd.length && odd.length < zs.length / 2) for (const i of odd) add('mount_height', 'info', i.id, `${kindWord(kind)} at ${r1(i.z)} ft; most on this floor are at ${r1(mode)} ft.`, [i.id], i.floor, [i.x, i.y, i.z]);
  }
  // Same kind of device closer than 0.5 ft on one floor: probably counted twice.
  for (const list of itemsOn.values()) {
    const sorted = [...list].sort((a, b) => a.x - b.x);
    for (let a = 0; a < sorted.length; a++) for (let b = a + 1; b < sorted.length && sorted[b].x - sorted[a].x < 0.5; b++) {
      const p = sorted[a], q = sorted[b];
      if (p.kind === q.kind && Math.abs(p.y - q.y) < 0.5 && Math.abs(p.z - q.z) < 0.5) add('duplicate', 'warning', `${p.id}~${q.id}`, `Two ${kindWord(p.kind).toLowerCase()}s on the same spot.`, [p.id, q.id], p.floor, [p.x, p.y, p.z]);
    }
  }
  // Circuits: on a panel, within load, with a spec, matching the schedule.
  const devCount = new Map<string, number>();
  for (const [, l] of Object.entries(data.links)) devCount.set(l.circuitId, (devCount.get(l.circuitId) ?? 0) + 1);
  const s = settingsOf(data);
  // Where a circuit is: its first device, so the issue can be found on the model.
  const firstOn = new Map<string, NetItem>();
  for (const i of net.items) { const cid = data.links[i.id]?.circuitId; if (cid && !firstOn.has(cid)) firstOn.set(cid, i); }
  const placeOf = (cid: string): [number | null, P3 | null] => { const i = firstOn.get(cid); return i ? [i.floor, [i.x, i.y, i.z]] : [null, null]; };
  for (const c of data.circuits) {
    if (!nodes.has(c.nodeId)) add('circuit_no_panel', 'critical', c.id, `Circuit ${c.ckt} points to a panel that isn't in the list.`, [c.id], ...placeOf(c.id));
    const limit = (c.amps ?? 20) * 120 * 0.8;
    // The load of the devices linked now (hand changes included), or the figure given, whichever is larger.
    const linkedVa = net.items.reduce((a, i) => a + (data.links[i.id]?.circuitId === c.id ? VA[i.kind] ?? 0 : 0), 0);
    const load = Math.max(c.va ?? 0, linkedVa);
    if (c.source !== 'documented' && load > limit) add('overloaded', 'warning', c.id, `${nodes.get(c.nodeId)?.name ?? ''}-${c.ckt} carries about ${Math.round(load)} VA, over ${Math.round(limit)} VA (80% of ${c.amps ?? 20} A).`, [c.id], ...placeOf(c.id));
    if (c.source === 'documented' && !devCount.get(c.id) && c.system !== 'other' && !nodes.has(`pnl-${subfeedTo(c.desc)?.toLowerCase()}`)) {
      add('schedule_unused', 'info', c.id, `${nodes.get(c.nodeId)?.name ?? ''}-${c.ckt} "${c.desc}" is on the schedule, but no device on the plan is linked to it.`, [c.id], null, null);
    }
    if (c.source === 'inferred' && !c.decision && data.circuits.some((x) => x.source === 'documented' && x.nodeId === c.nodeId) && (!opts.scheduled || opts.scheduled.has(norm(nodes.get(c.nodeId)?.name ?? '')))) {
      add('not_on_schedule', 'warning', c.id, `${nodes.get(c.nodeId)?.name ?? ''} has a schedule, but this suggested circuit (${c.desc}) isn't on it. Link its devices to a scheduled circuit.`, [c.id], ...placeOf(c.id));
    }
  }
  if (!s.branchWire || !s.branchConduit) add('missing_spec', 'critical', 'branch', 'Branch wiring has no wire or conduit type set.', [], null, null);
  for (const n of data.nodes) {
    const it = where.get(n.id);
    if (!it) add('panel_unplaced', 'warning', n.id, `${NODE_LABEL[n.type]} ${n.name} isn't placed on any plan sheet, so its runs can't be worked out.`, [n.id], null, null);
    else if (!n.fedFrom && n.fedFromSource !== 'manual' && data.nodes.length > 1 && n.type !== 'service' && n !== rootOf(data, where)) add('feeder_missing', 'warning', n.id, `Nothing feeds ${n.name}. Set where its feeder comes from.`, [n.id], it.floor, [it.x, it.y, it.z]);
    if (n.fedFrom && !n.feeder?.conductors) add('missing_spec', 'info', `feeder-${n.id}`, `The feeder to ${n.name} has no conductor size from the drawings; the default (${s.feederConductors} × ${s.feederWire}) is used.`, [n.id], it?.floor ?? null, it ? [it.x, it.y, it.z] : null);
  }
  // Calculated runs stacked on one another (same floor, same path), other than runs of one circuit.
  const seen = new Map<string, Route>();
  for (const r of routes) {
    if (r.kind !== 'homerun') continue;
    const k = `${r.floor}|${r.pts.map((p) => p.map((v) => Math.round(v)).join(',')).join(';')}`;
    const o = seen.get(k);
    if (o && o.circuitId !== r.circuitId) add('route_conflict', 'info', `${o.id}~${r.id}`, 'Two homeruns take exactly the same path. Fine in one conduit if fill allows; check the conduit size.', [o.id, r.id], r.floor, r.pts[0]);
    else seen.set(k, r);
    if (r.status === 'open' || r.status === 'proposed') add('open_route', 'info', r.id, `Homerun ${r.status === 'open' ? 'left open' : 'proposed'} on purpose: ${data.edits?.find((e) => e.routeId === r.id)?.reason ?? ''}`, [r.id], r.floor, r.pts[0]);
  }
  for (const f of net.floors) if (f.scaleGuess) add('unverified_scale', 'warning', `floor-${f.lvl}`, `${f.name}'s sheet has no confirmed scale, so its lengths are a guess. Set the scale in Measure.`, [], f.lvl, null);
  // Each EA line's count against the items standing in 3D.
  for (const d of opts.detections ?? []) {
    if (d.unit !== 'EA' || d.status === 'rejected') continue;
    const n = net.items.filter((i) => i.detId === d.id).length;
    if (n && n !== d.qty) add('count_2d_3d', 'warning', d.id, `${d.name}: ${d.qty} on the takeoff, ${n} placed in the model.`, [d.id], null, null);
  }
  return out.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || a.kind.localeCompare(b.kind));
}
const LEVEL_ORDER: Record<IssueLevel, number> = { critical: 0, warning: 1, info: 2 };
/** A link to this id marks a run as intentionally open or proposed. */
export const OPEN = '__open__';
const rootOf = (data: ElectricalData, where: Map<string, NetItem>) => [...data.nodes].sort((a, b) => (where.get(a.id)?.floor ?? 99) - (where.get(b.id)?.floor ?? 99))[0];
const kindWord = (k: string) => ({ troffer: 'Light fixture', exit: 'Exit sign', receptacle: 'Receptacle', gfci: 'GFCI receptacle', switch: 'Switch', junction: 'Equipment connection', panel: 'Panel' } as Record<string, string>)[k] ?? 'Item';
function modeOf(xs: number[]) {
  const c = new Map<number, number>();
  for (const x of xs) { const k = Math.round(x * 4) / 4; c.set(k, (c.get(k) ?? 0) + 1); }
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
}
/** The point of a-b nearest to p, seen from above. */
function nearestOn(p: P3, a: P3, b: P3): P3 {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return [a[0] + t * dx, a[1] + t * dy, a[2] + t * (b[2] - a[2])];
}
function distToSeg(p: P3, a: P3, b: P3) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Issues still blocking sign-off: critical, and not accepted with a reason. */
export const blocking = (issues: Issue[], data?: ElectricalData | null) => issues.filter((i) => i.level === 'critical' && !['resolved', 'accepted'].includes(data?.issues?.[i.key]?.status ?? 'open'));

/* ------------------------------------------------------------------ connecting drawn runs to what they serve */

/**
 * Lands the ends of drawn runs on what they serve. A run drawn on a sheet has one height (above the ceiling), while
 * the device it reaches sits on a wall or a panel: the run gets a drop down to the device's box so it no longer floats,
 * and its length is the true 3D length. Ends that reach nothing stay as they are and the health check lists them.
 */
export function connectRuns<R extends NetRun>(runs: R[], items: NetItem[], tolFt = SNAP): R[] {
  const byFloor = new Map<number, NetItem[]>();
  for (const i of items) byFloor.set(i.floor, [...(byFloor.get(i.floor) ?? []), i]);
  return runs.map((r) => {
    if (r.pts.length < 2) return r;
    const list = byFloor.get(r.floor) ?? [];
    const land = (p: P3): P3 | null => {
      let best: NetItem | null = null, bd = Infinity;
      for (const i of list) { if (i.kind === 'demo') continue; const d = Math.hypot(i.x - p[0], i.y - p[1]); if (d <= (i.kind === 'panel' ? Math.max(tolFt, PANEL_SNAP) : tolFt) && d < bd) { bd = d; best = i; } }
      if (best) return [best.x, best.y, best.z];
      // Else the nearest point of another run within reach: a small drafting gap is closed, so the two meet.
      let q: P3 | null = null;
      for (const o of runs) if (o.id !== r.id && o.floor === r.floor) for (let k = 1; k < o.pts.length; k++) {
        const c = nearestOn(p, o.pts[k - 1], o.pts[k]);
        const d = Math.hypot(c[0] - p[0], c[1] - p[1]);
        if (d <= tolFt && d < bd) { bd = d; q = c; }
      }
      return q;
    };
    const pts = r.pts.map((p) => [...p] as P3);
    const a = land(pts[0]), b = land(pts[pts.length - 1]);
    let changed = false;
    const apart = (p: P3, q: P3) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > 0.05;
    // Across to it at the run's height, then straight up or down.
    const reach = (p: P3, t: P3) => ([[t[0], t[1], p[2]], t] as P3[]).filter((x, k, l) => apart(x, k ? l[k - 1] : p));
    if (b && apart(b, pts[pts.length - 1])) { pts.push(...reach(pts[pts.length - 1], b)); changed = true; }
    if (a && apart(a, pts[0])) { pts.unshift(...reach(pts[0], a).reverse()); changed = true; }
    if (!changed) return r;
    // Length: the AI's plan length, plus the drops just added.
    const before = segLen(r.pts), after = segLen(pts);
    return { ...r, pts, length: r1(r.length + (after - before)) };
  });
}

/* ------------------------------------------------------------------ coordination with the building */

const cross = (p: [number, number], q: [number, number], a: [number, number], b: [number, number]) => {
  const d = (u: [number, number], v: [number, number], w: [number, number]) => (v[0] - u[0]) * (w[1] - u[1]) - (v[1] - u[1]) * (w[0] - u[0]);
  const d1 = d(a, b, p), d2 = d(a, b, q), d3 = d(p, q, a), d4 = d(p, q, b);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
};
/** Working space in front of a panel (NEC 110.26(A)(1), 0-150 V to ground): 3 ft deep, 30 in wide. */
const PANEL_CLEAR_FT = 3;

/**
 * Checks the runs and devices against the building: runs through outside walls (sleeves and firestop), runs that sit
 * higher than the floor above (they'd hit the slab or structure), devices inside a door opening, and other devices in
 * a panel's working space. Only runs where walls and doors are known; guessed sheets are skipped, not passed.
 */
export function coordinationChecks(net: Net, routes: Route[]): Issue[] {
  const out: Issue[] = [];
  const add = (kind: IssueKind, level: IssueLevel, key: string, detail: string, refs: string[], floor: number | null, at: P3 | null) =>
    out.push({ key: `${kind}:${key}`, kind, level, title: ISSUE_LABEL[kind], detail, refs, floor, at });
  const sorted = [...net.floors].sort((a, b) => a.elev - b.elev);
  for (const f of net.floors) {
    if (f.scaleGuess) continue; // a guessed scale puts walls and runs in the wrong place: no pass, no fail
    const above = sorted.find((g) => g.elev > f.elev);
    const room = above ? above.elev - f.elev : Infinity;
    const outside = (f.walls ?? []).filter((w) => w.exterior);
    for (const r of routes) {
      if (r.floor !== f.lvl || r.kind === 'whip') continue;
      // Risers are meant to go up; every other run must stay below the floor above.
      if (r.kind !== 'feeder') {
        const top = Math.max(...r.pts.map((p) => p[2]));
        if (top > room - 0.25) add('slab_clash', 'critical', r.id, `Sits ${r1(top)} ft up, but the floor above is ${r1(room)} ft up. Lower the ceiling space or route it differently.`, [r.id, ...(r.circuitId ? [r.circuitId] : [])], f.lvl, r.pts.find((p) => p[2] === top) ?? null);
      }
      let n = 0, at: P3 | null = null;
      for (let i = 1; i < r.pts.length; i++) for (const w of outside) if (cross([r.pts[i - 1][0], r.pts[i - 1][1]], [r.pts[i][0], r.pts[i][1]], w.a, w.b)) { n++; at = at ?? r.pts[i]; }
      if (n) add('wall_penetration', 'warning', r.id, `Goes through an outside wall ${n === 1 ? 'once' : `${n} times`}. Allow for a sleeve, sealing and firestop, or route it inside.`, [r.id, ...(r.circuitId ? [r.circuitId] : [])], f.lvl, at);
    }
    const items = net.items.filter((i) => i.floor === f.lvl);
    for (const d of f.doors ?? []) {
      for (const i of items) {
        if (i.z > 7.5 || !isCircuitDevice(i.kind)) continue;
        const inside = d.dir === 'h' ? Math.abs(i.y - d.y) < 0.6 && Math.abs(i.x - d.x) < d.w / 2 : Math.abs(i.x - d.x) < 0.6 && Math.abs(i.y - d.y) < d.w / 2;
        if (inside) add('blocked_door', 'warning', i.id, `${i.label ?? kindWord(i.kind)} sits in a ${r1(d.w)} ft door opening. Move it to the wall beside the door.`, [i.id], f.lvl, [i.x, i.y, i.z]);
      }
    }
    for (const p of items.filter((i) => i.kind === 'panel')) {
      const near = items.filter((i) => i.id !== p.id && i.kind !== 'panel' && i.z < 6.5 && Math.hypot(i.x - p.x, i.y - p.y) < PANEL_CLEAR_FT);
      if (near.length) add('panel_clearance', 'warning', p.id, `${near.length} other item${near.length === 1 ? ' is' : 's are'} within ${PANEL_CLEAR_FT} ft of ${p.label?.replace(/,.*$/, '') ?? 'this panel'}. Keep its working space clear (NEC 110.26).`, [p.id, ...near.map((i) => i.id)], f.lvl, [p.x, p.y, p.z]);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ summary */

export interface ElectricalSummary { panels: number; circuits: number; documented: number; inferred: number; manual: number; linked: number; devices: number }
export function summarize(net: Net, data: ElectricalData): ElectricalSummary {
  const devs = net.items.filter((i) => isCircuitDevice(i.kind));
  return {
    panels: data.nodes.length, circuits: data.circuits.length,
    documented: data.circuits.filter((c) => c.source === 'documented').length, inferred: data.circuits.filter((c) => c.source === 'inferred').length, manual: data.circuits.filter((c) => c.source === 'manual').length,
    linked: devs.filter((d) => data.links[d.id] && data.circuits.some((c) => c.id === data.links[d.id].circuitId)).length, devices: devs.length,
  };
}

/** Everything a takeoff's electrical view shows, in one pass. */
export function analyze(net: Net, saved: ElectricalData | null | undefined, schedules: PanelScheduleIn[] = [], detections?: { id: string; name: string; qty: number; unit: string; status: string }[]) {
  const base: ElectricalData = { nodes: [], circuits: [], links: {}, ...(saved ?? {}) };
  // A line the reviewer removed takes its devices and runs out of the wiring too, so no wire is left going to nothing.
  const gone = new Set((detections ?? []).filter((d) => d.status === 'rejected').map((d) => d.id));
  const items = gone.size ? net.items.filter((i) => !i.detId || !gone.has(i.detId)) : net.items;
  const live: Net = { ...net, items, runs: joinRuns(gone.size ? net.runs.filter((r) => !r.detId || !gone.has(r.detId)) : net.runs, items, base.joins) };
  const doc = distributionFromSchedules(schedules, base);
  const data = inferChain(live, { ...base, ...doc });
  const routes = computeRoutes(live, data);
  const issues = [...checkModel(live, data, routes, { detections, scheduled: new Set(schedules.map((s) => norm(s.panel ?? ''))) }), ...coordinationChecks(live, routes)];
  const lines = materialsFrom(routes, data);
  // Circuits a panel schedule gives a breaker for: their size is known, not assumed.
  const sized = new Set(distributionFromSchedules(schedules, null).circuits.filter((c) => c.amps).map((c) => c.id));
  return { net: live, data, routes, sized, issues, lines, summary: summarize(live, data) };
}

/* ------------------------------------------------------------------ sign-off: estimate lines and the exception report */


const WIRE_KINDS = new Set(['conduit', 'wire', 'mc']);
/** Lines the AI measured as lengths of wire or conduit (the calculated runs can take their place). */
export const isAiLength = (d: Pick<Detection, 'unit' | 'category' | 'aiQty' | 'kind'>) =>
  d.unit.toUpperCase() === 'FT' && d.aiQty > 0 && (d.category === 'Wire' || d.category === 'Conduit & Fittings' || WIRE_KINDS.has(d.kind ?? ''));

/** The price-list item for a calculated line: same size and type in the name, else nothing (the estimator picks). */
export function matchCalcCommodity(l: Pick<CalcLine, 'name' | 'group' | 'commodityId'>, commodities: Commodity[]): Commodity | undefined {
  if (l.commodityId) return commodities.find((c) => c.id === l.commodityId);
  const words = (s: string) => s.toLowerCase().replace(/["”]/g, ' in ').match(/#?\d+(?:\/\d+)?|[a-z]{2,}/g) ?? [];
  const want = words(l.name).filter((w) => !['conductor', 'with', 'for', 'per'].includes(w));
  let best: Commodity | undefined, score = 0;
  for (const c of commodities) {
    const have = new Set(words(c.name));
    const hit = want.filter((w) => have.has(w)).length;
    // Sizes must match exactly: a 3/4" line never takes a 1" item.
    const sizes = want.filter((w) => /\d/.test(w));
    if (sizes.some((z) => !have.has(z))) continue;
    if (hit > score) { score = hit; best = c; }
  }
  return score >= Math.min(2, want.length) ? best : undefined;
}

const SECTION: Record<CalcLine['group'], string> = { Conduit: 'Conduit & Fittings', Fittings: 'Conduit & Fittings', Wire: 'Wire', Boxes: 'Devices' };
/** Approved calculated runs as estimate lines, each carrying the runs, lengths and waste behind it. */
export function linesFromCalc(lines: CalcLine[], commodities: Commodity[], newId: () => string): EstimateLine[] {
  return lines.filter((l) => l.qty > 0).map((l) => {
    const c = matchCalcCommodity(l, commodities);
    return {
      id: newId(), section: SECTION[l.group], description: c?.name ?? l.name, commodityId: c?.id ?? null, qty: l.qty, unit: l.unit,
      unitCost: c?.unitCost ?? 0, laborHours: c?.laborHours ?? 0,
      trace: { source: 'calc', detail: `${l.formula}. ${l.baseQty} ${l.unit.toLowerCase()} from ${l.routeIds.length} run${l.routeIds.length === 1 ? '' : 's'}${l.wastePct ? `, plus ${l.wastePct}% waste` : ''}${l.allowance ? `; ${l.allowance}` : ''}.`, routeIds: l.routeIds.slice(0, 500), horizFt: l.horizFt, vertFt: l.vertFt, wastePct: l.wastePct },
    };
  });
}

export interface TakeoffException { key: string; level: 'blocking' | 'warning'; text: string; detIds?: string[] }
/**
 * What must be looked at before a takeoff becomes an estimate. Blocking items stop sign-off unless the reviewer gives a
 * reason (kept in the takeoff's history); warnings are shown alongside.
 */
export function takeoffExceptions(t: Pick<Takeoff, 'detections' | 'electrical'> & Partial<Pick<Takeoff, 'measures'>>, commodities: Commodity[]): TakeoffException[] {
  const out: TakeoffException[] = [];
  const dets = t.detections;
  const pending = dets.filter((d) => d.status === 'pending');
  if (pending.length) out.push({ key: 'pending', level: 'blocking', text: `${pending.length} item${pending.length === 1 ? ' is' : 's are'} still waiting for review.`, detIds: pending.map((d) => d.id) });
  const live = dets.filter((d) => d.status === 'approved' && d.qty > 0);
  const byId = new Map(commodities.map((c) => [c.id, c]));
  const unpriced = live.filter((d) => !d.commodityId || !byId.get(d.commodityId)?.unitCost);
  if (unpriced.length) out.push({ key: 'unpriced', level: 'warning', text: `${unpriced.length} approved item${unpriced.length === 1 ? ' has' : 's have'} no priced price-list match, so ${unpriced.length === 1 ? 'it goes' : 'they go'} in at $0.`, detIds: unpriced.map((d) => d.id) });
  const noLabor = live.filter((d) => d.commodityId && byId.get(d.commodityId) && !byId.get(d.commodityId)!.laborHours && d.unit !== 'LS');
  if (noLabor.length) out.push({ key: 'nolabor', level: 'warning', text: `${noLabor.length} item${noLabor.length === 1 ? ' has' : 's have'} no install labor hours on its price-list match.`, detIds: noLabor.map((d) => d.id) });
  // The same price-list item on more than one approved line.
  const seen = new Map<string, string[]>();
  for (const d of live) if (d.commodityId) seen.set(d.commodityId, [...(seen.get(d.commodityId) ?? []), d.id]);
  for (const [cid, ids] of seen) if (ids.length > 1) out.push({ key: `dup:${cid}`, level: 'warning', text: `${byId.get(cid)?.name ?? 'One price-list item'} is on ${ids.length} approved lines. Check it isn't counted twice.`, detIds: ids });
  const e = t.electrical;
  if (e?.approved) {
    const aiLengths = live.filter(isAiLength);
    if (aiLengths.length && !e.approved.replaceAiLengths) out.push({ key: 'wire-twice', level: 'blocking', text: `Approved wire and conduit runs are going in, and ${aiLengths.length} AI length line${aiLengths.length === 1 ? ' is' : 's are'} still approved. Let the runs replace them, or reject those lines, so wire isn't counted twice.`, detIds: aiLengths.map((d) => d.id) });
    // Hand or Building-view lengths (not the AI's) can be the same runs the calculation already covers.
    const handLengths = live.filter((d) => d.unit === 'FT' && !d.aiQty && (d.category === 'Wire' || d.category === 'Conduit & Fittings'));
    if (handLengths.length) out.push({ key: 'hand-lengths', level: 'warning', text: `${handLengths.length} measured wire or conduit line${handLengths.length === 1 ? ' is' : 's are'} going in next to the calculated runs. Make sure ${handLengths.length === 1 ? "it isn't" : "they aren't"} the same runs, or remove ${handLengths.length === 1 ? 'it' : 'them'}.`, detIds: handLengths.map((d) => d.id) });
    if (e.approved.openCritical > 0) out.push({ key: 'critical', level: 'blocking', text: `The wire and conduit were approved with ${e.approved.openCritical} serious model issue${e.approved.openCritical === 1 ? '' : 's'} still open.` });
    if (e.approved.unlinked > 0) out.push({ key: 'unlinked', level: 'warning', text: `${e.approved.unlinked} device${e.approved.unlinked === 1 ? ' was' : 's were'} on no circuit when the runs were approved, so ${e.approved.unlinked === 1 ? 'its' : 'their'} wire isn't included.` });
  } else if (e && e.circuits.length) {
    out.push({ key: 'routes-unapproved', level: 'warning', text: 'Circuits are set up, but their wire and conduit runs haven\'t been approved, so they won\'t be in the estimate.' });
  }
  return out;
}

/** What changed between two saves of the chain, in words for the takeoff's history, and the reason given. */
export function electricalChangeNotes(prev: ElectricalData | null | undefined, next: ElectricalData): { text: string; reason?: string } | null {
  const notes: string[] = [];
  const manualLinks = Object.entries(next.links).filter(([k, l]) => l.source === 'manual' && JSON.stringify(prev?.links?.[k]) !== JSON.stringify(l)).length;
  if (manualLinks) notes.push(`${manualLinks} device${manualLinks === 1 ? '' : 's'} moved to another circuit by hand`);
  const newEdits = (next.edits ?? []).filter((e) => !(prev?.edits ?? []).some((p) => p.routeId === e.routeId && p.at === e.at));
  const KIND: Record<string, string> = { hr: 'Homerun', br: 'Branch run', wh: 'Fixture whip', fd: 'Feeder' };
  for (const e of newEdits) {
    const what = KIND[e.routeId.split('-')[0]] ?? 'A run';
    notes.push(`${what} ${e.lengthFt != null ? `set to ${e.lengthFt} ft` : ''}${e.status ? `${e.lengthFt != null ? ', ' : ''}${e.status === 'open' ? 'left open' : e.status === 'proposed' ? 'marked proposed' : 'approved'}` : ''} (${e.reason})`.replace(/ +/g, ' '));
  }
  const newCircuits = next.circuits.filter((c) => c.source === 'manual' && !(prev?.circuits ?? []).some((p) => p.id === c.id)).length;
  if (newCircuits) notes.push(`${newCircuits} circuit${newCircuits === 1 ? '' : 's'} added by hand`);
  if (JSON.stringify(next.nodes) !== JSON.stringify(prev?.nodes ?? [])) notes.push(`Panels and gear updated (${next.nodes.length})`);
  if (JSON.stringify(next.settings ?? {}) !== JSON.stringify(prev?.settings ?? {})) notes.push('Wire and conduit settings changed');
  const decided = (st: 'accepted' | 'ignored') => next.circuits.filter((c) => c.decision?.status === st && (prev?.circuits ?? []).find((p) => p.id === c.id)?.decision?.status !== st).length;
  for (const st of ['accepted', 'ignored'] as const) { const n = decided(st); if (n) notes.push(`Suggested wiring ${st} on ${n} circuit${n === 1 ? '' : 's'}`); }
  const joined = Object.entries(next.joins ?? {}).filter(([k, v]) => JSON.stringify(prev?.joins?.[k]) !== JSON.stringify(v)).length;
  if (joined) notes.push(`${joined} loose wire end${joined === 1 ? '' : 's'} settled`);
  const reviewed = Object.entries(next.issues ?? {}).filter(([k, v]) => JSON.stringify(prev?.issues?.[k]) !== JSON.stringify(v));
  for (const [, v] of reviewed.slice(0, 20)) if (v.status === 'accepted') notes.push(`A check was accepted (${v.note ?? ''})`);
  const handed = reviewed.filter(([k, v]) => (v.assignee ?? '') !== (prev?.issues?.[k]?.assignee ?? '')).length;
  if (handed) notes.push(`${handed} check${handed === 1 ? '' : 's'} assigned to someone`);
  const fixed = reviewed.filter(([, v]) => v.status === 'resolved').length;
  if (fixed) notes.push(`${fixed} check${fixed === 1 ? '' : 's'} marked fixed`);
  if (next.approved && JSON.stringify(next.approved) !== JSON.stringify(prev?.approved ?? null)) notes.push(`Approved wire and conduit: ${next.approved.lines.length} lines from ${next.approved.routes} runs${next.approved.reason ? ` (reason: ${next.approved.reason})` : ''}`);
  if (!next.approved && prev?.approved) notes.push('Wire and conduit approval cleared');
  return notes.length ? { text: notes.join('; '), reason: newEdits[0]?.reason ?? next.approved?.reason } : null;
}

type IssueReview = NonNullable<ElectricalData['issues']>[string];
/** Marks a model check fixed, accepted or open, and/or hands it to a person (a member id; '' takes it back). The person
 * stays on the check through status changes; a note is kept only with the change it explains. */
export function reviewIssue(issues: ElectricalData['issues'], key: string, change: { status?: IssueReview['status']; note?: string; assignee?: string }, by: string, at: string) {
  const prev = issues?.[key];
  const assignee = change.assignee !== undefined ? change.assignee : prev?.assignee;
  const status = change.status ?? prev?.status ?? 'open';
  const note = change.status ? change.note : change.note ?? prev?.note;
  const next: IssueReview = { status, ...(note ? { note } : {}), by, at, ...(assignee ? { assignee } : {}) };
  return { ...(issues ?? {}), [key]: next };
}
/** The open checks handed to one person. */
export const assignedTo = (issues: Issue[], data: ElectricalData | null | undefined, memberId: string) =>
  issues.filter((i) => data?.issues?.[i.key]?.assignee === memberId && (data?.issues?.[i.key]?.status ?? 'open') === 'open');

/* ------------------------------------------------------------------ checking what a screen saves */

const NODE_TYPES: ElecNodeType[] = ['service', 'switchgear', 'transformer', 'panel', 'disconnect', 'generator', 'ats'];
const ORIGINS: ElecOrigin[] = ['documented', 'inferred', 'manual'];
const SYSTEMS: ElecSystem[] = ['lighting', 'power', 'equipment', 'fire alarm', 'low voltage', 'other'];
export class ElecInputError extends Error {}
const bad = (m: string): never => { throw new ElecInputError(m); };
const str = (v: unknown, max: number, what: string, opt = false): string | null => {
  if (v === undefined || v === null || v === '') return opt ? null : bad(`${what} is missing`);
  if (typeof v !== 'string') return bad(`${what} must be text`);
  return v.slice(0, max);
};
const numOr = (v: unknown, what: string, lo = 0, hi = 1e7): number | null => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) return bad(`${what} must be a number from ${lo} to ${hi}`);
  return v;
};
const at = (v: unknown) => (typeof v === 'string' ? v.slice(0, 40) : new Date().toISOString());

const cleanSpot = (v: unknown): NonNullable<ElecNode['spot']> => {
  const p = v as Record<string, unknown>;
  if (!Number.isInteger(p.floor) || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y) || Math.abs(p.x) > 1e5 || Math.abs(p.y) > 1e5) bad('Bad panel spot');
  return { floor: p.floor as number, x: p.x as number, y: p.y as number };
};
const cleanDecision = (v: unknown): NonNullable<ElecCircuit['decision']> => {
  const d = v as Record<string, unknown>;
  if (d.status !== 'accepted' && d.status !== 'ignored') bad('Unknown decision on a circuit');
  return { status: d.status as 'accepted', ...(typeof d.by === 'string' ? { by: d.by.slice(0, 120) } : {}), at: at(d.at) };
};

/** Checks the electrical data a screen sends, field by field, and keeps it to sane sizes. */
export function cleanElectrical(raw: unknown): ElectricalData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('Bad electrical data');
  const x = raw as Record<string, unknown>;
  const list = (v: unknown, max: number, what: string) => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > max) bad(`Bad ${what}`); return v as Record<string, unknown>[]; };
  const nodes: ElecNode[] = list(x.nodes, 500, 'panel list').map((n) => {
    const type = n.type as ElecNodeType;
    if (!NODE_TYPES.includes(type)) bad('Unknown equipment type');
    if (!ORIGINS.includes(n.source as ElecOrigin)) bad('Unknown source');
    const feeder = n.feeder && typeof n.feeder === 'object' ? n.feeder as Record<string, unknown> : null;
    return {
      id: str(n.id, 80, 'Panel id')!, name: str(n.name, 40, 'Panel name')!, type, source: n.source as ElecOrigin,
      voltage: str(n.voltage, 40, 'Voltage', true), amps: numOr(n.amps, 'Amps', 0, 10000), fedFrom: str(n.fedFrom, 80, 'Fed from', true),
      feederCircuitId: str(n.feederCircuitId, 120, 'Feeder circuit', true), fedFromSource: ORIGINS.includes(n.fedFromSource as ElecOrigin) ? n.fedFromSource as ElecOrigin : undefined,
      feeder: feeder ? { conductors: str(feeder.conductors, 80, 'Feeder conductors', true), conduit: str(feeder.conduit, 80, 'Feeder conduit', true), lengthFt: numOr(feeder.lengthFt, 'Feeder length', 0, 1e5) } : null,
      itemId: str(n.itemId, 120, 'Plan item', true), floor: numOr(n.floor, 'Floor', -99, 200), page: numOr(n.page, 'Page', 0, 1e5), notes: str(n.notes, 1000, 'Notes', true) ?? undefined,
      ...(n.spot ? { spot: cleanSpot(n.spot) } : {}),
    };
  });
  const ids = new Set(nodes.map((n) => n.id));
  if (ids.size !== nodes.length) bad('Two panels share one id');
  for (const n of nodes) if (n.fedFrom && !ids.has(n.fedFrom)) bad(`${n.name} is fed from a panel that isn't in the list`);
  // No panel may feed itself through a loop.
  for (const n of nodes) {
    const seen = new Set<string>();
    let cur: ElecNode | undefined = n;
    while (cur?.fedFrom) { if (seen.has(cur.id)) bad(`${n.name} feeds itself through a loop`); seen.add(cur.id); cur = nodes.find((m) => m.id === cur!.fedFrom); }
  }
  const circuits: ElecCircuit[] = list(x.circuits, 20000, 'circuit list').map((c) => {
    if (!ORIGINS.includes(c.source as ElecOrigin)) bad('Unknown source');
    const nodeId = str(c.nodeId, 80, 'Circuit panel')!;
    if (!ids.has(nodeId)) bad('A circuit is on a panel that isn\'t in the list');
    const ckt = typeof c.ckt === 'number' && Number.isFinite(c.ckt) ? c.ckt : str(c.ckt, 20, 'Circuit number')!;
    return {
      id: str(c.id, 120, 'Circuit id')!, nodeId, ckt, desc: str(c.desc, 200, 'Description', true) ?? '', amps: numOr(c.amps, 'Breaker size', 0, 6000),
      poles: numOr(c.poles, 'Poles', 1, 3) ?? 1, va: numOr(c.va, 'Load', 0, 1e7), phase: str(c.phase, 10, 'Phase', true), source: c.source as ElecOrigin,
      system: SYSTEMS.includes(c.system as ElecSystem) ? c.system as ElecSystem : undefined,
      ...(numOr(c.wires, 'Number of wires', 1, 60) ? { wires: Math.round(c.wires as number) } : {}),
      ...(str(c.wire, 80, 'Wire', true) ? { wire: str(c.wire, 80, 'Wire', true) } : {}),
      ...(c.decision ? { decision: cleanDecision(c.decision) } : {}),
    };
  });
  const cids = new Set(circuits.map((c) => c.id));
  if (cids.size !== circuits.length) bad('Two circuits share one id');
  const linksIn = x.links ?? {};
  if (typeof linksIn !== 'object' || Array.isArray(linksIn) || Object.keys(linksIn).length > 100000) bad('Bad circuit links');
  const links: Record<string, ElecLink> = {};
  for (const [k, v] of Object.entries(linksIn as Record<string, Record<string, unknown>>)) {
    if (k.length > 160 || !v || typeof v !== 'object') bad('Bad circuit link');
    const circuitId = str(v.circuitId, 120, 'Circuit')!;
    if (circuitId !== OPEN && !cids.has(circuitId)) bad('A device is linked to a circuit that isn\'t in the list');
    if (!ORIGINS.includes(v.source as ElecOrigin)) bad('Unknown source');
    links[k] = { circuitId, source: v.source as ElecOrigin, ...(typeof v.by === 'string' ? { by: v.by.slice(0, 120) } : {}), ...(v.at ? { at: at(v.at) } : {}) };
  }
  let settings: Partial<ElecSettings> | undefined;
  if (x.settings !== undefined) {
    if (!x.settings || typeof x.settings !== 'object') bad('Bad settings');
    settings = {};
    const si = x.settings as Record<string, unknown>;
    for (const [k, d] of Object.entries(DEFAULT_SETTINGS) as [keyof ElecSettings, unknown][]) {
      if (si[k] === undefined) continue;
      if (typeof d === 'number') (settings as Record<string, unknown>)[k] = numOr(si[k], k, 0, 100000);
      else if (typeof d === 'boolean') (settings as Record<string, unknown>)[k] = !!si[k];
      else (settings as Record<string, unknown>)[k] = str(si[k], 60, k);
    }
  }
  const edits: RouteEdit[] = list(x.edits, 20000, 'run changes').map((e) => {
    const status = e.status === undefined ? undefined : (['approved', 'open', 'proposed'].includes(e.status as string) ? e.status as RouteEdit['status'] : bad('Unknown run status'));
    const reason = str(e.reason, 500, 'Reason')!;
    if (!reason.trim()) bad('Give a reason for the change');
    return { routeId: str(e.routeId, 200, 'Run')!, lengthFt: numOr(e.lengthFt, 'Length', 0, 1e5), ...(status ? { status } : {}), reason, ...(typeof e.by === 'string' ? { by: e.by.slice(0, 120) } : {}), at: at(e.at) };
  });
  const issuesIn = x.issues ?? {};
  if (typeof issuesIn !== 'object' || Array.isArray(issuesIn) || Object.keys(issuesIn).length > 20000) bad('Bad issue list');
  const issues: NonNullable<ElectricalData['issues']> = {};
  for (const [k, v] of Object.entries(issuesIn as Record<string, Record<string, unknown>>)) {
    if (!['open', 'resolved', 'accepted'].includes(v?.status as string)) bad('Unknown issue status');
    if (v.status === 'accepted' && !(typeof v.note === 'string' && v.note.trim())) bad('Say why the issue is accepted');
    issues[k.slice(0, 300)] = { status: v.status as 'open', ...(typeof v.note === 'string' ? { note: v.note.slice(0, 1000) } : {}), ...(typeof v.by === 'string' ? { by: v.by.slice(0, 120) } : {}), ...(v.at ? { at: at(v.at) } : {}), ...(typeof v.assignee === 'string' ? { assignee: v.assignee.slice(0, 120) } : {}) };
  }
  let approved: ElectricalData['approved'] = null;
  if (x.approved) {
    const a = x.approved as Record<string, unknown>;
    const lines = list(a.lines, 5000, 'approved lines').map((l) => {
      if (!['Conduit', 'Wire', 'Fittings', 'Boxes'].includes(l.group as string) || !['FT', 'EA'].includes(l.unit as string)) bad('Bad approved line');
      return {
        key: str(l.key, 200, 'Line key')!, name: str(l.name, 200, 'Line name')!, group: l.group as CalcLine['group'], unit: l.unit as CalcLine['unit'],
        baseQty: numOr(l.baseQty, 'Quantity', 0, 1e8) ?? 0, qty: numOr(l.qty, 'Quantity', 0, 1e8) ?? 0, wastePct: numOr(l.wastePct, 'Waste', 0, 100) ?? 0,
        allowance: str(l.allowance, 300, 'Allowance', true) ?? '', formula: str(l.formula, 300, 'Formula', true) ?? '',
        routeIds: Array.isArray(l.routeIds) ? (l.routeIds as unknown[]).filter((r): r is string => typeof r === 'string').slice(0, 5000).map((r) => r.slice(0, 200)) : [],
        horizFt: numOr(l.horizFt, 'Horizontal length', 0, 1e8) ?? 0, vertFt: numOr(l.vertFt, 'Vertical length', 0, 1e8) ?? 0, commodityId: str(l.commodityId, 80, 'Item', true),
      };
    });
    approved = {
      at: at(a.at), by: str(a.by, 120, 'Approved by', true) ?? '', lines, routes: numOr(a.routes, 'Runs', 0, 1e6) ?? 0, replaceAiLengths: a.replaceAiLengths !== false,
      openCritical: numOr(a.openCritical, 'Open issues', 0, 1e6) ?? 0, unlinked: numOr(a.unlinked, 'Unlinked devices', 0, 1e6) ?? 0, ...(typeof a.reason === 'string' ? { reason: a.reason.slice(0, 1000) } : {}),
    };
    if (approved.openCritical > 0 && !approved.reason?.trim()) bad('Say why the runs are approved with serious issues still open');
  }
  const joinsIn = x.joins ?? {};
  if (typeof joinsIn !== 'object' || Array.isArray(joinsIn) || Object.keys(joinsIn).length > 20000) bad('Bad run connections');
  const joins: NonNullable<ElectricalData['joins']> = {};
  for (const [k, v] of Object.entries(joinsIn as Record<string, Record<string, unknown>>)) {
    if (!/:[ab]$/.test(k) || k.length > 200 || !v || typeof v !== 'object') bad('Bad run connection');
    joins[k] = { to: str(v.to, 160, 'What the run connects to', true), ...(typeof v.by === 'string' ? { by: v.by.slice(0, 120) } : {}), at: at(v.at) };
  }
  return { nodes, circuits, links, ...(settings ? { settings } : {}), edits, issues, ...(Object.keys(joins).length ? { joins } : {}), approved };
}
