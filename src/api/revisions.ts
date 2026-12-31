// Drawing revisions: what changed between a takeoff and the revised drawing's takeoff, and what it costs. Items are
// matched by price-list item, else by name and unit. The money is material at the price list plus install labor at the
// given rate, before markup; the earlier estimate stays as it was until a person reviews and signs off the revision.
import type { Commodity, Detection, ElectricalData, Estimate, EstimateLine, Takeoff } from './types';

export interface RevisionRow {
  key: string; name: string; unit: string; kind: 'added' | 'removed' | 'changed' | 'same';
  fromQty: number; toQty: number; delta: number;
  unitCost: number; laborHours: number; material: number; laborHrs: number; cost: number;
  fromId?: string; toId?: string; commodityId: string | null;
}
export interface RevisionImpact {
  rows: RevisionRow[];
  added: number; removed: number; changed: number;
  material: number; laborHrs: number; labor: number; cost: number;
  /** Lines on the earlier estimate the changes touch. */
  affectedLines: { line: EstimateLine; row: RevisionRow }[];
  panels: { added: string[]; removed: string[] };
  circuits: { added: string[]; removed: string[]; moved: number };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9/#]+/g, ' ').trim();
const keyOf = (d: Pick<Detection, 'commodityId' | 'name' | 'unit'>) => (d.commodityId ? `c:${d.commodityId}` : `n:${norm(d.name)}|${d.unit.toUpperCase()}`);
/** Lines that count: approved, or still waiting for review (a revision may not be reviewed yet). Rejected lines don't. */
const live = (t: Pick<Takeoff, 'detections'>) => t.detections.filter((d) => d.status !== 'rejected');

export function compareTakeoffs(
  base: Pick<Takeoff, 'detections' | 'electrical'>, rev: Pick<Takeoff, 'detections' | 'electrical'>,
  commodities: Commodity[], laborRate: number, estimate?: Pick<Estimate, 'lines'> | null,
): RevisionImpact {
  const byId = new Map(commodities.map((c) => [c.id, c]));
  const group = (t: Pick<Takeoff, 'detections'>) => {
    const m = new Map<string, { qty: number; d: Detection }>();
    for (const d of live(t)) { const k = keyOf(d); const e = m.get(k); if (e) e.qty += d.qty; else m.set(k, { qty: d.qty, d }); }
    return m;
  };
  const A = group(base), B = group(rev);
  const rows: RevisionRow[] = [];
  for (const k of new Set([...A.keys(), ...B.keys()])) {
    const a = A.get(k), b = B.get(k);
    const d = (b ?? a)!.d;
    const c = d.commodityId ? byId.get(d.commodityId) : undefined;
    const fromQty = a?.qty ?? 0, toQty = b?.qty ?? 0, delta = Math.round((toQty - fromQty) * 100) / 100;
    const unitCost = c?.unitCost ?? 0, laborHours = c?.laborHours ?? 0;
    const material = delta * unitCost, laborHrs = delta * laborHours;
    rows.push({
      key: k, name: d.name, unit: d.unit, kind: !a ? 'added' : !b ? 'removed' : delta ? 'changed' : 'same',
      fromQty, toQty, delta, unitCost, laborHours, material, laborHrs, cost: material + laborHrs * laborRate,
      fromId: a?.d.id, toId: b?.d.id, commodityId: d.commodityId ?? null,
    });
  }
  rows.sort((x, y) => Math.abs(y.cost) - Math.abs(x.cost) || x.name.localeCompare(y.name));
  const moved = rows.filter((r) => r.kind !== 'same');
  const material = moved.reduce((s, r) => s + r.material, 0), laborHrs = moved.reduce((s, r) => s + r.laborHrs, 0);
  // Estimate lines that came from a changed item (by takeoff line) or carry its price-list item.
  const affectedLines: RevisionImpact['affectedLines'] = [];
  for (const line of estimate?.lines ?? []) {
    const r = moved.find((x) => (line.trace?.detId && line.trace.detId === x.fromId) || (line.commodityId && line.commodityId === x.commodityId));
    if (r) affectedLines.push({ line, row: r });
  }
  const names = (e?: ElectricalData | null) => new Set((e?.nodes ?? []).map((n) => n.name));
  const cks = (e?: ElectricalData | null) => new Map((e?.circuits ?? []).map((c) => [`${(e?.nodes ?? []).find((n) => n.id === c.nodeId)?.name ?? '?'}-${c.ckt}`, c]));
  const pa = names(base.electrical), pb = names(rev.electrical);
  const ca = cks(base.electrical), cb = cks(rev.electrical);
  const descMoved = [...cb.keys()].filter((k) => ca.has(k) && ca.get(k)!.desc !== cb.get(k)!.desc).length;
  return {
    rows, added: rows.filter((r) => r.kind === 'added').length, removed: rows.filter((r) => r.kind === 'removed').length, changed: rows.filter((r) => r.kind === 'changed').length,
    material, laborHrs, labor: laborHrs * laborRate, cost: material + laborHrs * laborRate, affectedLines,
    panels: { added: [...pb].filter((n) => !pa.has(n)), removed: [...pa].filter((n) => !pb.has(n)) },
    circuits: { added: [...cb.keys()].filter((k) => !ca.has(k)), removed: [...ca.keys()].filter((k) => !cb.has(k)), moved: descMoved },
  };
}

/** The next revision label in a chain: "Rev 1", "Rev 2", ... */
export const nextRevisionLabel = (chain: Pick<Takeoff, 'revision'>[]) => `Rev ${chain.length}`;
