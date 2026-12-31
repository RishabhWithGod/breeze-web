// Reads walls off a vector PDF sheet: the heavy straight lines of the floor plan (and paired thin lines, which is how
// many architects draw a wall), joined up, with doors where a wall line breaks for a doorway. Scanned sheets have no
// linework, so they get no walls, and the Building view keeps to the fly-over there instead of walking a blank sheet.
import { OPS, Util, type PDFPageProxy } from 'pdfjs-dist';
import type { BDoor, BWall } from './scene';

type Pt = [number, number];
interface Seg { a: Pt; b: Pt; w: number }

const STROKE = new Set<number>([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
const FILL = new Set<number>([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);

/** Every straight line on the page, in the page's shown coordinates (points, y down), with its stroke width. */
export interface SheetLines { lines: Seg[]; fills: Seg[] }
export async function sheetLines(page: PDFPageProxy): Promise<SheetLines> {
  const ol = await page.getOperatorList();
  const vt = page.getViewport({ scale: 1 }).transform;
  let ctm = [1, 0, 0, 1, 0, 0], lw = 1, dashed = false;
  const stack: [number[], number, boolean][] = [];
  let path: { lines: [Pt, Pt][]; rects: [Pt, Pt, Pt, Pt][] } = { lines: [], rects: [] };
  const lines: Seg[] = [], fills: Seg[] = [];
  const P = (x: number, y: number): Pt => { const p = Util.applyTransform(Util.applyTransform([x, y], ctm), vt); return [p[0], p[1]]; };
  for (let i = 0; i < ol.fnArray.length; i++) {
    const fn = ol.fnArray[i], args = ol.argsArray[i] as unknown[];
    if (fn === OPS.save) stack.push([ctm, lw, dashed]);
    else if (fn === OPS.restore) { const s = stack.pop(); if (s) [ctm, lw, dashed] = s; }
    // Walls are never dashed: dashed lines are wiring, hidden work and ceilings above.
    else if (fn === OPS.setDash) dashed = ((args[0] as number[]) ?? []).length > 0;
    else if (fn === OPS.transform) ctm = Util.transform(ctm, args as number[]);
    else if (fn === OPS.setLineWidth) lw = args[0] as number;
    else if (fn === OPS.constructPath) {
      const ops = args[0] as number[], a = args[1] as number[];
      let j = 0, cur: Pt | null = null, start: Pt | null = null;
      for (const op of ops) {
        if (op === OPS.moveTo) { cur = start = P(a[j], a[j + 1]); j += 2; }
        else if (op === OPS.lineTo) { const n = P(a[j], a[j + 1]); j += 2; if (cur) path.lines.push([cur, n]); cur = n; }
        else if (op === OPS.rectangle) {
          const [x, y, w, h] = [a[j], a[j + 1], a[j + 2], a[j + 3]]; j += 4;
          const c: [Pt, Pt, Pt, Pt] = [P(x, y), P(x + w, y), P(x + w, y + h), P(x, y + h)];
          path.rects.push(c);
          c.forEach((p, k) => path.lines.push([p, c[(k + 1) % 4]]));
          cur = start = c[0];
        } else if (op === OPS.curveTo) { j += 4; cur = P(a[j], a[j + 1]); j += 2; }
        else if (op === OPS.curveTo2 || op === OPS.curveTo3) { j += 2; cur = P(a[j], a[j + 1]); j += 2; }
        else if (op === OPS.closePath) { if (cur && start) path.lines.push([cur, start]); cur = start; }
      }
    } else if (STROKE.has(fn) || FILL.has(fn) || fn === OPS.endPath) {
      if (STROKE.has(fn) && !dashed) {
        const scale = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) * Math.hypot(vt[0], vt[1]);
        for (const [a, b] of path.lines) lines.push({ a, b, w: lw * scale });
      }
      // A thin filled rectangle is a solid wall drawn as a shape: keep its long centerline.
      if (FILL.has(fn)) for (const c of path.rects) {
        const w = Math.hypot(c[1][0] - c[0][0], c[1][1] - c[0][1]), h = Math.hypot(c[3][0] - c[0][0], c[3][1] - c[0][1]);
        const mid = (p: Pt, q: Pt): Pt => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
        if (w >= h) fills.push({ a: mid(c[0], c[3]), b: mid(c[1], c[2]), w: h });
        else fills.push({ a: mid(c[0], c[1]), b: mid(c[3], c[2]), w });
      }
      path = { lines: [], rects: [] };
    }
    if (lines.length > 400000) break;
  }
  return { lines, fills };
}

interface Ax { h: boolean; at: number; lo: number; hi: number; w: number }
const toAx = (s: Seg, tol = 0.025): Ax | null => {
  const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], L = Math.hypot(dx, dy);
  if (!L) return null;
  if (Math.abs(dy) <= L * tol) return { h: true, at: (s.a[1] + s.b[1]) / 2, lo: Math.min(s.a[0], s.b[0]), hi: Math.max(s.a[0], s.b[0]), w: s.w };
  if (Math.abs(dx) <= L * tol) return { h: false, at: (s.a[0] + s.b[0]) / 2, lo: Math.min(s.a[1], s.b[1]), hi: Math.max(s.a[1], s.b[1]), w: s.w };
  return null;
};

/** Two lines further apart than this, in feet, are not the faces of one wall. */
const MAX_THICK = 1.7;
/** Stairs, lockers and shelves: four or more short lines alike, stacked at even steps. Takes them out of the list. */
function dropLadders(cand: Ax[], ppf: number) {
  const drop = new Set<Ax>();
  const short = cand.filter((c) => c.hi - c.lo < 9 * ppf).sort((p, q) => Number(p.h) - Number(q.h) || p.at - q.at);
  for (let i = 0; i < short.length; i++) {
    const run = [short[i]];
    for (let k = i + 1; k < short.length && short[k].h === short[i].h; k++) {
      const last = run[run.length - 1], s = short[k];
      if (s.at - last.at > 1.5 * ppf) break;
      if (Math.abs(s.lo - last.lo) < 0.5 * ppf && Math.abs(s.hi - last.hi) < 0.5 * ppf && s.at - last.at > 0.15 * ppf) run.push(s);
    }
    if (run.length >= 4 && run[run.length - 1].at - run[0].at > 2 * ppf) run.forEach((r) => drop.add(r));
  }
  if (drop.size) cand.splice(0, cand.length, ...cand.filter((c) => !drop.has(c)));
}

export interface WallFind { walls: BWall[]; doors: BDoor[]; confident: boolean }

/**
 * Picks the walls out of a sheet's linework. ppf is points per foot; `area` limits the search to the plan itself
 * (where the devices are), so title blocks, borders and scale bars don't become walls.
 */
export function findWalls(src: { lines: Seg[]; fills: Seg[] }, ppf: number, page: { w: number; h: number }, area?: [number, number, number, number]): WallFind {
  const ft = (pt: number) => pt / ppf;
  const minLen = 3 * ppf;
  const margin = Math.max(page.w, page.h) * 0.035;
  const [ax0, ay0, ax1, ay1] = area ?? [margin, margin, page.w - margin, page.h - margin];
  const inside = (a: Ax) => {
    const [x0, x1, y0, y1] = a.h ? [a.lo, a.hi, a.at, a.at] : [a.at, a.at, a.lo, a.hi];
    return x1 >= ax0 && x0 <= ax1 && y1 >= ay0 && y0 <= ay1 && x0 > margin && x1 < page.w - margin && y0 > margin && y1 < page.h - margin;
  };
  const all = src.lines.map((s) => toAx(s)).filter((a): a is Ax => !!a && a.hi - a.lo >= minLen && a.hi - a.lo < Math.max(page.w, page.h) * 0.85 && inside(a));
  if (!all.length) return { walls: [], doors: [], confident: false };
  const widths = all.map((a) => a.w).sort((p, q) => p - q);
  const median = widths[Math.floor(widths.length / 2)] || 1;
  // Wall lines are the heavy pen: heavier than most of the sheet's linework, and at least about half the weight of the
  // heaviest pen that draws a real run of lines (exterior walls), which keeps lighter interior partitions in.
  const runBy = new Map<number, number>();
  for (const a of all) runBy.set(a.w, (runBy.get(a.w) ?? 0) + a.hi - a.lo);
  const heavy = Math.max(0, ...[...runBy].filter(([, len]) => len >= 40 * ppf).map(([w]) => w));
  const thickMin = Math.max(1, 0.1 * ppf, Math.min(median * 1.2, heavy * 0.45 || Infinity));
  const cand: Ax[] = all.filter((a) => a.w >= thickMin);
  // Solid filled walls, 2" to 14" thick.
  for (const f of src.fills) { const a = toAx(f); if (a && a.hi - a.lo >= minLen && f.w >= 0.15 * ppf && f.w <= 1.2 * ppf && inside(a)) cand.push({ ...a, w: f.w }); }
  // Two thin parallel lines 3" to 20" apart that run together: a wall drawn as its two faces (outside walls are the thick ones).
  const thin = all.filter((a) => a.w < thickMin).sort((p, q) => Number(p.h) - Number(q.h) || p.at - q.at);
  if (thin.length < 20000) {
    for (let i = 0; i < thin.length; i++) {
      const a = thin[i];
      for (let k = i + 1; k < thin.length; k++) {
        const b = thin[k];
        if (b.h !== a.h) break;
        const gap = b.at - a.at;
        if (gap > MAX_THICK * ppf) break;
        if (gap < 0.25 * ppf) continue;
        const lo = Math.max(a.lo, b.lo), hi = Math.min(a.hi, b.hi);
        if (hi - lo >= minLen) cand.push({ h: a.h, at: (a.at + b.at) / 2, lo, hi, w: gap });
      }
    }
  }
  dropLadders(cand, ppf);
  // Join pieces on the same line, and find doorway-sized breaks between them.
  const tol = 0.45 * ppf;
  cand.sort((p, q) => Number(p.h) - Number(q.h) || p.at - q.at || p.lo - q.lo);
  const lines: { h: boolean; at: number; parts: [number, number][] }[] = [];
  for (const c of cand) {
    let line = lines.find((l) => l.h === c.h && Math.abs(l.at - c.at) <= tol);
    if (!line) { line = { h: c.h, at: c.at, parts: [] }; lines.push(line); }
    line.parts.push([c.lo, c.hi]);
  }
  const merged: Ax[] = [];
  const doors: BDoor[] = [];
  for (const l of lines) {
    const ps = l.parts.sort((p, q) => p[0] - q[0]);
    const out: [number, number][] = [];
    for (const p of ps) { const last = out[out.length - 1]; if (last && p[0] <= last[1] + 0.5 * ppf) last[1] = Math.max(last[1], p[1]); else out.push([...p]); }
    out.forEach((p, i) => {
      merged.push({ h: l.h, at: l.at, lo: p[0], hi: p[1], w: 0 });
      const n = out[i + 1];
      if (n) { const gap = n[0] - p[1]; if (gap >= 2.3 * ppf && gap <= 8 * ppf) doors.push(l.h ? { x: ft((p[1] + n[0]) / 2), y: ft(l.at), w: ft(gap), dir: 'h' } : { x: ft(l.at), y: ft((p[1] + n[0]) / 2), w: ft(gap), dir: 'v' }); }
    });
  }
  // Keep walls that meet another wall: a lone line (a scale bar, a dimension, a leader) isn't part of a building.
  const near = 1.2 * ppf;
  const touches = (a: Ax, b: Ax) => {
    if (a.h === b.h) return Math.abs(a.at - b.at) < near && (Math.abs(a.lo - b.hi) < near || Math.abs(a.hi - b.lo) < near);
    const [hz, vt] = a.h ? [a, b] : [b, a];
    return vt.at >= hz.lo - near && vt.at <= hz.hi + near && hz.at >= vt.lo - near && hz.at <= vt.hi + near;
  };
  const kept = merged.filter((a) => merged.some((b) => b !== a && touches(a, b)));
  // The outermost lines each way are the building's shell; doors in them lead outside, which is where a walk starts.
  const ext = (h: boolean) => { const ats = kept.filter((a) => a.h === h).map((a) => a.at); return [Math.min(...ats), Math.max(...ats)]; };
  const [hy0, hy1] = ext(true), [vx0, vx1] = ext(false);
  const isExt = (h: boolean, at: number) => (h ? Math.min(Math.abs(at - hy0), Math.abs(at - hy1)) : Math.min(Math.abs(at - vx0), Math.abs(at - vx1))) < 0.6 * ppf;
  const walls: BWall[] = kept.map((a) => ({ ...(a.h ? { a: [ft(a.lo), ft(a.at)], b: [ft(a.hi), ft(a.at)] } : { a: [ft(a.at), ft(a.lo)], b: [ft(a.at), ft(a.hi)] }), exterior: isExt(a.h, a.at) }) as BWall);
  doors.forEach((d) => (d.exterior = isExt(d.dir === 'h', (d.dir === 'h' ? d.y : d.x) * ppf)));
  const total = kept.reduce((s, a) => s + ft(a.hi - a.lo), 0);
  const hz = kept.filter((a) => a.h).length, vtc = kept.length - hz;
  const confident = kept.length >= 5 && hz >= 2 && vtc >= 2 && total >= 60;
  const keptDoors = doors.filter((d) => walls.some((w) => (d.dir === 'h' ? Math.abs(w.a[1] - d.y) < 0.6 && w.a[1] === w.b[1] : Math.abs(w.a[0] - d.x) < 0.6 && w.a[0] === w.b[0])));
  return confident ? { walls, doors: keptDoors.slice(0, 400), confident } : { walls: [], doors: [], confident: false };
}
