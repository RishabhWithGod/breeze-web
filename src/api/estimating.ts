// Estimate rules shared by the web app, the browser-only build and the API: costs added on top of the lines (labor
// burden, overhead, general conditions, allowances, material escalation), hand changes to quantities that came from a
// takeoff (each needs a reason, and the takeoff's number is kept), and saved versions with a compare.
import type { Estimate, EstimateAdjustments, EstimateLine, EstimateVersion } from './types';
import { estimateTotals } from './calc';

export class EstimateInputError extends Error {}
const bad = (m: string): never => { throw new EstimateInputError(m); };

/** Lines whose quantity came off the drawings: a changed quantity needs a reason. */
export const fromTakeoff = (l: Pick<EstimateLine, 'trace'>) => !!l.trace && ['ai', 'manual', 'calc'].includes(l.trace.source);

/**
 * Checks a new set of lines against the saved ones. A changed quantity on a takeoff line needs `override.reason`; the
 * takeoff's own quantity is kept in `override.from`, and setting it back clears the override. Trace and override can't
 * be made up by the screen: new lines lose them, and kept lines keep the saved trace.
 */
export function applyLineOverrides(prev: EstimateLine[], next: EstimateLine[], by: string, at = new Date().toISOString()): { lines: EstimateLine[]; notes: string[] } {
  const was = new Map(prev.map((l) => [l.id, l]));
  const notes: string[] = [];
  const lines = next.map((l) => {
    const p = was.get(l.id);
    const { trace: _t, override: inOv, ...rest } = l;
    if (!p) return rest as EstimateLine;
    const out: EstimateLine = { ...rest, ...(p.trace ? { trace: p.trace } : {}) };
    if (!fromTakeoff(p)) return out;
    const base = p.override?.from ?? p.qty;
    if (l.qty === p.qty) { if (p.override) out.override = p.override; return out; }
    if (l.qty === base) { notes.push(`${p.description}: back to the takeoff quantity (${base})`); return out; }
    const reason = typeof inOv?.reason === 'string' ? inOv.reason.trim().slice(0, 500) : '';
    if (!reason) bad(`Say why the quantity of "${p.description}" changed from the takeoff's ${base} ${p.unit}`);
    out.override = { from: base, reason, by, at };
    notes.push(`${p.description}: ${p.qty} → ${l.qty} ${p.unit} (${reason})`);
    return out;
  });
  for (const p of prev) if (fromTakeoff(p) && !next.some((l) => l.id === p.id)) notes.push(`Removed ${p.description} (${p.qty} ${p.unit} from the takeoff)`);
  return { lines, notes };
}

/** Checks the costs added on top of the lines. */
export function cleanAdjustments(raw: unknown): EstimateAdjustments {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) bad('Bad adjustments');
  const x = raw as Record<string, unknown>;
  const pct = (v: unknown, what: string) => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 200) bad(`${what} must be a percent from 0 to 200`);
    return v as number;
  };
  const amt = (v: unknown, what: string, lo = 0) => {
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > 1e9) bad(`${what} must be an amount from ${lo} to 1,000,000,000`);
    return Math.round((v as number) * 100) / 100;
  };
  const list = x.allowances === undefined ? undefined : Array.isArray(x.allowances) && x.allowances.length <= 100 ? x.allowances as Record<string, unknown>[] : bad('Bad allowance list');
  const out: EstimateAdjustments = {
    burdenPct: pct(x.burdenPct, 'Labor burden'), overheadPct: pct(x.overheadPct, 'Overhead'), materialAdjustPct: pct(x.materialAdjustPct, 'Material escalation'),
    generalConditions: amt(x.generalConditions, 'General conditions'),
    allowances: list?.map((a, i) => ({
      id: typeof a?.id === 'string' && a.id ? a.id.slice(0, 60) : `al-${i}`,
      description: typeof a?.description === 'string' && a.description.trim() ? a.description.trim().slice(0, 200) : bad('Each allowance needs a description'),
      amount: amt(a.amount, 'An allowance', -1e9) ?? 0,
    })),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as EstimateAdjustments;
}

/** Words for what changed in the adjustments, for the history. */
export function adjustmentNotes(a: EstimateAdjustments | undefined, b: EstimateAdjustments): string[] {
  const out: string[] = [];
  const pairs: [keyof EstimateAdjustments, string, string][] = [['burdenPct', 'Labor burden', '%'], ['overheadPct', 'Overhead', '%'], ['materialAdjustPct', 'Material escalation', '%'], ['generalConditions', 'General conditions', '$']];
  for (const [k, label, u] of pairs) if ((a?.[k] ?? 0) !== (b[k] ?? 0)) out.push(`${label} ${u === '$' ? `$${a?.[k] ?? 0} → $${b[k] ?? 0}` : `${a?.[k] ?? 0}% → ${b[k] ?? 0}%`}`);
  if (JSON.stringify(a?.allowances ?? []) !== JSON.stringify(b.allowances ?? [])) out.push(`Allowances: ${(b.allowances ?? []).length}`);
  return out;
}

/** A saved copy of the estimate as it stands. */
export function versionOf(e: Estimate, label: string, by: string, id: string): EstimateVersion {
  const no = (e.versions?.length ?? 0) + 1;
  return {
    id, no, at: new Date().toISOString(), by, label: label.trim().slice(0, 120) || `Version ${no}`, status: e.status,
    lines: e.lines, laborRate: e.laborRate, markupPct: e.markupPct, taxPct: e.taxPct, total: Math.round(estimateTotals(e).total * 100) / 100,
    ...(e.adjustments ? { adjustments: e.adjustments } : {}),
  };
}

export interface LineDiff { kind: 'added' | 'removed' | 'changed'; description: string; unit: string; fromQty: number; toQty: number; fromCost: number; toCost: number; delta: number }
/** What changed from one version to another, line by line, with each line's effect on cost (material plus labor). */
export function compareVersions(a: Pick<EstimateVersion, 'lines' | 'laborRate' | 'markupPct' | 'taxPct' | 'adjustments'>, b: Pick<EstimateVersion, 'lines' | 'laborRate' | 'markupPct' | 'taxPct' | 'adjustments'>) {
  const cost = (l: EstimateLine | undefined, rate: number) => (l ? estimateTotals({ lines: [l], laborRate: rate, markupPct: 0, taxPct: 0 }).cost : 0);
  const key = (l: EstimateLine) => l.id;
  const A = new Map(a.lines.map((l) => [key(l), l])), B = new Map(b.lines.map((l) => [key(l), l]));
  const out: LineDiff[] = [];
  for (const [k, l] of B) {
    const p = A.get(k);
    const fc = cost(p, a.laborRate), tc = cost(l, b.laborRate);
    if (!p) out.push({ kind: 'added', description: l.description, unit: l.unit, fromQty: 0, toQty: l.qty, fromCost: 0, toCost: tc, delta: tc });
    else if (p.qty !== l.qty || p.unitCost !== l.unitCost || p.laborHours !== l.laborHours || p.factor !== l.factor || Math.abs(fc - tc) > 0.005) out.push({ kind: 'changed', description: l.description, unit: l.unit, fromQty: p.qty, toQty: l.qty, fromCost: fc, toCost: tc, delta: tc - fc });
  }
  for (const [k, l] of A) if (!B.has(k)) { const fc = cost(l, a.laborRate); out.push({ kind: 'removed', description: l.description, unit: l.unit, fromQty: l.qty, toQty: 0, fromCost: fc, toCost: 0, delta: -fc }); }
  const ta = estimateTotals(a), tb = estimateTotals(b);
  return { lines: out.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta)), totalFrom: ta.total, totalTo: tb.total, delta: tb.total - ta.total };
}
