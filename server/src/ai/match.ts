// Matches AI takeoff lines to the company's price list, so a fresh review isn't all "Not matched to price list".
// Scoring is token overlap between the line (name, kind, the AI's commodityHint) and each item (name, category),
// with the line's kind as must-match words: a GFCI line only matches a GFCI item, a plain receptacle never does,
// and sizes in the name (2x4, 20A, #12) can't contradict the item's. Only confident, unambiguous matches are set.
import type { Commodity, Detection } from '@shared/types';

const STOP = new Set(['a', 'an', 'the', 'and', 'with', 'of', 'for', 'to', 'in', 'on', 'ea', 'each', 'type', 'typ', 'new', 'existing', 'commercial', 'grade', 'standard', 'std', 'w', 'x']);
const SYN: Record<string, string> = {
  receptacles: 'receptacle', recep: 'receptacle', recept: 'receptacle', outlet: 'receptacle', outlets: 'receptacle', duplex: 'receptacle',
  switches: 'switch', sw: 'switch', troffers: 'troffer', fixtures: 'fixture', luminaire: 'fixture', luminaires: 'fixture', light: 'fixture', lights: 'fixture',
  boxes: 'box', jbox: 'box', panels: 'panel', panelboard: 'panel', breakers: 'breaker', cb: 'breaker', signs: 'sign', rods: 'rod', fittings: 'fitting',
  connectors: 'connector', couplings: 'coupling', conductors: 'conductor', wires: 'wire', grounding: 'ground', gfi: 'gfci', gfci: 'gfci',
};
const norm = (t: string) => SYN[t] ?? (t.length > 4 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);
export const tokens = (s: string) =>
  s.toLowerCase().replace(/(\d)\s*(a|amp|amps)\b/g, '$1a').replace(/(\d+)\s*x\s*(\d+)/g, '$1x$2').replace(/#\s*(\d)/g, '#$1')
    .split(/[^a-z0-9#]+/).filter(Boolean).map(norm).filter((t) => !STOP.has(t));

/** Must-match rules per AI kind: `all` must appear, at least one of `any`, none of `none`. */
const KIND: Record<string, { all?: string[]; any?: string[]; none?: string[] }> = {
  gfci: { all: ['gfci'], none: ['breaker'] },
  receptacle: { all: ['receptacle'], none: ['gfci'] },
  switch: { all: ['switch'], none: ['switchgear', 'disconnect', 'breaker'] },
  exit: { all: ['exit'] },
  troffer: { any: ['troffer', 'fixture'] },
  panel: { all: ['panel'] },
  breaker: { all: ['breaker'] },
  junction: { all: ['box'], none: ['pull', 'splice'] },
  pullbox: { all: ['box'], any: ['pull', 'splice'] },
  splice: { any: ['splice'] },
  fitting: { any: ['fitting', 'connector', 'coupling', 'strap', 'bushing', 'locknut'] },
  groundrod: { all: ['rod'], any: ['ground'] },
  lightningrod: { all: ['rod'], any: ['lightning', 'air'] },
  conduit: { any: ['conduit', 'emt', 'pvc', 'rmc', 'imc'] },
  wire: { any: ['thhn', 'xhhw', 'wire', 'conductor', 'thwn'], none: ['mc'] },
  mc: { all: ['mc'] },
  groundring: { any: ['ground', 'bare'] },
  groundwire: { any: ['ground', 'bare'] },
};
/** Size tokens: a line that names one only matches items with the same one (or none of that sort). */
const SIZES: RegExp[] = [/^\d+x\d+$/, /^\d+a$/, /^#\d+$/, /^\d+p$/];
/** Words that make a different product: they must be on both sides or neither (a duplex is not a GFCI receptacle). */
const MODIFIERS = ['gfci', 'afci', 'dimmer', 'usb', 'weatherproof', 'wp', 'emergency', 'occupancy', '3way', '4way', 'isolated', 'tamper', 'lightning'];

export const MIN_SCORE = 0.5;
const MARGIN = 0.15;

function passes(kind: string | undefined, have: Set<string>) {
  const r = kind ? KIND[kind] : undefined;
  if (!r) return true;
  if (r.all && !r.all.every((t) => have.has(t))) return false;
  if (r.any && !r.any.some((t) => have.has(t))) return false;
  if (r.none && r.none.some((t) => have.has(t))) return false;
  return true;
}
function sizesAgree(line: string[], item: Set<string>) {
  for (const re of SIZES) {
    const want = line.filter((t) => re.test(t));
    if (!want.length) continue;
    const got = [...item].filter((t) => re.test(t));
    if (got.length && !want.some((t) => got.includes(t))) return false;
  }
  return true;
}

export interface MatchInput { name: string; kind?: string; hint?: string | null; unit?: string }

/** Best price-list item for one line, or null when nothing is confident and clearly ahead. */
export function bestCommodity(line: MatchInput, list: Commodity[]): { id: string; score: number } | null {
  const words = [...new Set([...tokens(line.name), ...tokens(line.hint ?? '')])];
  if (!words.length || !list.length) return null;
  const hintWords = new Set(tokens(line.hint ?? ''));
  const items = list.map((c) => ({ c, have: new Set([...tokens(c.name), ...tokens(c.category)]) }));
  // Rare words tell items apart ("connector" vs "coupling"); words every item shares ("1", "emt") count for little.
  const df = (w: string) => items.reduce((n, i) => n + (i.have.has(w) ? 1 : 0), 0);
  const weight = new Map(words.map((w) => [w, Math.log(1 + items.length / Math.max(1, df(w))) * (hintWords.has(w) ? 2 : 1)]));
  const total = [...weight.values()].reduce((a, b) => a + b, 0);
  const scored = items.map(({ c, have }) => {
    if (!passes(line.kind, have) || !sizesAgree(words, have)) return { id: c.id, score: 0 };
    if (MODIFIERS.some((m) => have.has(m) !== words.includes(m))) return { id: c.id, score: 0 };
    if (line.unit && c.unit && line.unit.toUpperCase() !== c.unit.toUpperCase()) return { id: c.id, score: 0 };
    let hit = 0;
    for (const w of words) if (have.has(w)) hit += weight.get(w)!;
    // Small penalty for items with many extra words, so a short exact name beats a long kit description.
    const extra = Math.max(0, have.size - words.length);
    return { id: c.id, score: hit / total - extra * 0.01 };
  }).sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  if (!best || best.score < MIN_SCORE) return null;
  if (second && best.score - second.score < MARGIN) return null;
  return best;
}

export type MatchedDetection = Detection & { matchedBy?: 'auto' | 'manual'; kind?: string; commodityHint?: string | null };

/**
 * Fill commodityId on lines that have none. `previous` are the takeoff's lines before this result: a pick an estimator
 * made by hand (anything not marked auto) wins over a new automatic match for the same line.
 */
export function matchToPriceList(lines: MatchedDetection[], list: Commodity[], previous: MatchedDetection[] = []): MatchedDetection[] {
  const exists = (id: string | null) => id === null || list.some((c) => c.id === id);
  return lines.map((d) => {
    // A pick (or a deliberate "no item") made by hand stays, on this line or on the same line from the last run.
    if (d.matchedBy === 'manual' && exists(d.commodityId)) return d;
    const before = previous.find((p) => p.name === d.name && p.unit === d.unit);
    const byHand = before && (before.matchedBy === 'manual' || (before.commodityId && before.matchedBy !== 'auto'));
    if (before && byHand && exists(before.commodityId)) return { ...d, commodityId: before.commodityId, matchedBy: 'manual' };
    if (d.commodityId && exists(d.commodityId)) return d;
    const m = bestCommodity({ name: d.name, kind: d.kind, hint: d.commodityHint, unit: d.unit }, list);
    return m ? { ...d, commodityId: m.id, matchedBy: 'auto' } : { ...d, commodityId: null };
  });
}
