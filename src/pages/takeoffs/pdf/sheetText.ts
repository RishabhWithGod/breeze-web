// Reads what the drawing itself prints: each sheet's number (E101, EP-103…) from the title block, and the drawing
// scale (1/8" = 1'-0", 1" = 20'…), so people can jump straight to a sheet and lengths are measured without setting the
// scale by hand. Works on the PDF's text layer, so scanned sets without text just come back empty.
import { useEffect, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';

export interface SheetScale { label: string; ptsPerFt: number }
export interface SheetText { page: number; number: string | null; scale: SheetScale | null }

const SHEET_RE = /^([A-Z]{1,3})[-.]?(\d{1,3}(?:\.\d{1,2})?[A-Z]?)$/;
// Letters that start real discipline sheet numbers. Keeps "NO 1", "UL 489" and the like out.
const DISCIPLINES = /^(G|GI|C|CS|L|A|AD|AS|ID|I|S|SD|M|MD|MP|P|PD|PL|FP|FA|F|E|ED|EP|EL|ES|EF|EA|ET|EX|T|TC|TN|LV|SY|Q|FS|K|D|X|R|O)$/;

/** Sheet letters for the electrical trade: E, EP, EL, ES… and fire alarm / low voltage. */
export const isElectricalSheet = (n: string | null | undefined) => !!n && /^(E[A-Z]{0,2}|FA|LV|T|TN|ET)[-.]?\d/i.test(n);

/** "E-101" and "e 101" both become "E101", for matching what people type. */
export const sheetKey = (s: string) => s.toUpperCase().replace(/[\s\-.]/g, '');

const FRACTION = /^(?:(\d+)\s+)?(\d+)\/(\d+)$|^(\d+(?:\.\d+)?)$/;
function inches(s: string): number | null {
  const m = FRACTION.exec(s.trim());
  if (!m) return null;
  if (m[4]) return parseFloat(m[4]);
  return (m[1] ? parseInt(m[1], 10) : 0) + parseInt(m[2], 10) / parseInt(m[3], 10);
}

const ARCH = /(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s*(?:"|”|''|IN\.?)\s*=\s*1\s*(?:'|’|FT\.?)\s*(?:-?\s*0\s*(?:"|”|'')?)?/gi;
const ENG = /\b1\s*(?:"|”|''|IN\.?)\s*=\s*(\d{1,4})\s*(?:'|’|FT\.?)(?!\s*-?\s*[1-9])/gi;

/** Every scale printed on the sheet, the plan's own scale first. */
export function findScales(text: string): SheetScale[] {
  const found: { s: SheetScale; plan: boolean; at: number }[] = [];
  const before = (i: number) => text.slice(Math.max(0, i - 90), i).toUpperCase();
  for (const m of text.matchAll(ARCH)) {
    const inch = inches(m[1]);
    if (!inch || inch > 3) continue;
    found.push({ s: { label: `${m[1].replace(/\s+/g, ' ')}" = 1'-0"`, ptsPerFt: inch * 72 }, plan: /PLAN/.test(before(m.index!)), at: m.index! });
  }
  for (const m of text.matchAll(ENG)) {
    const ft = parseInt(m[1], 10);
    if (!(ft >= 2 && ft <= 500)) continue;
    found.push({ s: { label: `1" = ${ft}'`, ptsPerFt: 72 / ft }, plan: /PLAN/.test(before(m.index!)), at: m.index! });
  }
  // A sheet's main plan is usually at the smallest scale, and labelled "… PLAN"; details come larger.
  found.sort((a, b) => Number(b.plan) - Number(a.plan) || a.s.ptsPerFt - b.s.ptsPerFt || a.at - b.at);
  const seen = new Set<number>();
  return found.map((f) => f.s).filter((s) => { const k = Math.round(s.ptsPerFt * 100); if (seen.has(k)) return false; seen.add(k); return true; });
}

type Item = { str: string; transform: number[] };
async function read(doc: PDFDocumentProxy, page: number): Promise<SheetText> {
  try {
    const p = await doc.getPage(page);
    const vp = p.getViewport({ scale: 1 });
    const tc = await p.getTextContent();
    const items = (tc.items as Item[]).filter((i) => typeof i.str === 'string' && i.str.trim());
    // Positions as the sheet is shown (rotation applied), 0..1 from the top left.
    const at = (i: Item) => { const [x, y] = vp.convertToViewportPoint(i.transform[4], i.transform[5]); return { x: x / vp.width, y: y / vp.height, size: Math.hypot(i.transform[2], i.transform[3]) }; };
    const sizes = items.map((i) => at(i).size).sort((a, b) => a - b);
    const median = sizes[Math.floor(sizes.length / 2)] || 1;
    const labels = items.filter((i) => /^(SHEET|DRAWING|DWG\.?)\s*(NO\.?|NUMBER|#)?:?$/i.test(i.str.trim())).map(at);
    let best: { n: string; score: number } | null = null;
    for (const it of items) {
      const m = SHEET_RE.exec(it.str.trim().toUpperCase());
      if (!m || !DISCIPLINES.test(m[1])) continue;
      const q = at(it);
      // The sheet number sits in the title block (right edge or bottom), in big type, often right by "SHEET NO".
      const nearLabel = labels.some((l) => Math.abs(l.x - q.x) < 0.08 && Math.abs(l.y - q.y) < 0.08);
      const inBlock = q.x > 0.8 || q.y > 0.85;
      if (!nearLabel && !(inBlock && q.size >= median * 1.6)) continue;
      const score = (q.size / median) * (nearLabel ? 3 : 1) * (q.x > 0.8 && q.y > 0.7 ? 2 : 1);
      if (!best || score > best.score) best = { n: `${m[1]}${m[2]}`, score };
    }
    const scales = findScales(items.map((i) => i.str).join(' '));
    return { page, number: best?.n ?? null, scale: scales[0] ?? null };
  } catch {
    return { page, number: null, scale: null };
  }
}

const cache = new WeakMap<PDFDocumentProxy, Map<number, Promise<SheetText>>>();
export function sheetText(doc: PDFDocumentProxy, page: number): Promise<SheetText> {
  let m = cache.get(doc);
  if (!m) { m = new Map(); cache.set(doc, m); }
  let v = m.get(page);
  if (!v) { v = read(doc, page); m.set(page, v); }
  return v;
}

/** Reads every sheet in the background, a few at a time, and fills in as it goes. */
export function useSheetIndex(doc: PDFDocumentProxy | null): Map<number, SheetText> {
  const [index, setIndex] = useState<Map<number, SheetText>>(new Map());
  useEffect(() => {
    setIndex(new Map());
    if (!doc) return;
    let off = false;
    const acc = new Map<number, SheetText>();
    (async () => {
      for (let start = 1; start <= doc.numPages && !off; start += 6) {
        const batch = await Promise.all(Array.from({ length: Math.min(6, doc.numPages - start + 1) }, (_, i) => sheetText(doc, start + i)));
        batch.forEach((s) => acc.set(s.page, s));
        if (!off) setIndex(new Map(acc));
      }
    })();
    return () => { off = true; };
  }, [doc]);
  return index;
}

/** A page number ("90") or a sheet number ("E101", "ep-103") to the page it is on. */
export function resolveSheet(q: string, pages: number, names: Map<number, string | null | undefined>): number | null {
  const s = q.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) { const n = parseInt(s, 10); return n >= 1 && n <= pages ? n : null; }
  const k = sheetKey(s);
  for (const [p, n] of names) if (n && sheetKey(n) === k) return p;
  for (const [p, n] of names) if (n && sheetKey(n).startsWith(k)) return p;
  return null;
}
