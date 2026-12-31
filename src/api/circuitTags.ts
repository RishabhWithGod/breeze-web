// Reads what the electrical sheets print about wiring: the homerun tags next to each group of devices ("H1BA-13" means
// panel H1BA, circuit 13), where a panel stands (its name on its own on the plan), and the drawing scale. Works on the
// PDF's text layer, so a scanned sheet simply gives nothing. Pure functions, so they are tested on their own.
import type { SheetWord } from './rooms';

export interface CircuitTag { panel: string; ckts: number[]; x: number; y: number }
export interface PanelSpot { panel: string; x: number; y: number }

const NAME = /^[A-Z]{1,4}\d{0,2}[A-Z]{0,4}\d{0,2}$/;
/** Names that look like a panel's all by themselves: at least two letters and a digit ("H1BA", "LP1", "L1BA3"). */
const strong = (n: string) => n.length >= 3 && /\d/.test(n) && n.replace(/\d/g, '').length >= 2;
/** Equipment, fixture and finish marks that are written the same way as a homerun tag ("RTU-1"). */
const EQUIPMENT = /^(RTU|AHU|VAV|FCU|ERV|DOAS|MAU|EF|SF|EH|UH|CUH|WH|EWH|HP|CU|AC|FD|SD|PT|WC|UR|SK|HB|EWC|TMV|ECG|GMP|K|E|S|A|M|P|FP|FA|WS|TV|SAP|PLAM|IG)$/;
const norm = (s: string) => s.trim().toUpperCase();

/** Panel names the sheets say outright: "PANEL 'H1BA'", "Panelboard: LP-1". */
export function namedPanels(words: Pick<SheetWord, 'str'>[]): Set<string> {
  const out = new Set<string>();
  for (const w of words) for (const m of w.str.matchAll(/\bpanel(?:board)?s?\s*:?\s*['"‘’“”]?([A-Z]{1,4}-?\d{0,2}[A-Z]{0,4}\d{0,2})\b/gi)) {
    const n = norm(m[1]);
    if (m[1] === n && /\d/.test(n)) out.add(n);
  }
  return out;
}

const ckList = (s: string) => [...new Set(s.split(/[,/&]/).map((x) => parseInt(x, 10)).filter((n) => n > 0 && n <= 84))];

/** The homerun tags on one sheet. A tag is often three pieces of text side by side ("H1BA", "-", "13"). */
export function findCircuitTags(words: SheetWord[], known: Set<string> = new Set()): CircuitTag[] {
  const out: CircuitTag[] = [];
  const ok = (n: string) => known.has(n) || (strong(n) && !EQUIPMENT.test(n.replace(/\d+$/, '')));
  for (const w of words) {
    const s = norm(w.str);
    const whole = s.match(/^([A-Z][A-Z0-9]{0,7}(?:-\d{0,2}[A-Z]?)?)\s*-\s*(\d{1,2}(?:\s*[,/&]\s*\d{1,2})*)$/);
    if (whole && ok(whole[1])) { const ckts = ckList(whole[2]); if (ckts.length) out.push({ panel: whole[1], ckts, x: w.x, y: w.y }); continue; }
    if (!NAME.test(s.replace('-', '')) || !ok(s)) continue;
    const size = w.size || 6;
    // The dash just right of the name, then the number just right of the dash, all on one line.
    const right = (from: SheetWord, re: RegExp, reach: number) => words.filter((o) => o !== from && re.test(o.str.trim()) && o.x > from.x && o.x - from.x <= reach && Math.abs(o.y - from.y) < size * 0.5).sort((a, b) => a.x - b.x)[0];
    const dash = right(w, /^[-–]$/, (w.w ?? s.length * size * 0.75) + size * 1.5);
    const num = dash ? right(dash, /^\d{1,2}(\s*[,/&]\s*\d{1,2})*$/, size * 2) : right(w, /^[-–]\s*\d{1,2}(\s*[,/&]\s*\d{1,2})*$/, (w.w ?? s.length * size * 0.75) + size * 1.5);
    const ckts = num ? ckList(num.str.trim().replace(/^[-–]\s*/, '')) : [];
    if (ckts.length) out.push({ panel: s, ckts, x: w.x, y: w.y });
  }
  return out;
}

/** Where panels stand on one plan sheet: a known panel's name with no circuit number after it. One spot per panel. */
export function findPanelSpots(words: SheetWord[], known: Set<string>, tags: CircuitTag[]): PanelSpot[] {
  const out = new Map<string, PanelSpot>();
  for (const w of words) {
    const s = norm(w.str).replace(/^PANEL\s+/, '');
    if (!known.has(s) || out.has(s) || tags.some((t) => t.panel === s && Math.abs(t.x - w.x) < 1 && Math.abs(t.y - w.y) < 1)) continue;
    out.set(s, { panel: s, x: w.x, y: w.y });
  }
  return [...out.values()];
}

/**
 * The scale printed on a full-size sheet, in PDF points per foot ("1/8\" = 1'-0\"" is 9). Null when none is printed, when
 * the plans on the sheet use different ones, or when the sheet is small enough to be a reduced print.
 */
export function printedScale(words: Pick<SheetWord, 'str'>[], size: { w: number; h: number }): number | null {
  if (Math.max(size.w, size.h) < 30 * 72) return null;
  const found = new Set<number>();
  for (const w of words) for (const m of w.str.matchAll(/(?:(\d+)\s+)?(\d+)(?:\/(\d+))?\s*["”]\s*=\s*1\s*['’]\s*-?\s*0?/g)) {
    const inch = (m[1] ? +m[1] : 0) + (m[3] ? +m[2] / +m[3] : +m[2]);
    if (inch > 0 && inch <= 3) found.add(Math.round(inch * 72 * 100) / 100);
  }
  return found.size === 1 ? [...found][0] : null;
}
