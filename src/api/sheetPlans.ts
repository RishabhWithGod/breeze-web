// Sorts out which plan is which on a sheet. One sheet often prints two floors, one above the other ("FIRST FLOOR LIGHTING
// PLAN", "SECOND FLOOR LIGHTING PLAN"), and the lighting, power and fire alarm sheets rarely put the same floor at the same
// spot on the paper. The titles under the plans say which floor each one is; the room names, then the walls themselves,
// say how far to slide one plan so it lies on the other. Pure functions, so they are tested on their own.
import type { RoomLabel, SheetWord } from './rooms';

type Pt = [number, number];
/** Does this sheet have a plan on it at all (its title block aside)? */
export const hasPlanTitle = (words: SheetWord[]) => words.some((w) => IS_TITLE.test(w.str.trim()) && !/\b(SEE|REFER|PER|KEY)\b/.test(w.str));
/** One plan on a sheet: its floor (null when its title names none) and the part of the paper it takes, in points. */
export interface SheetPlan { lvl: number | null; title: string; x0: number; y0: number; x1: number; y1: number }

const ORD: Record<string, number> = { BASEMENT: 0, GROUND: 1, MAIN: 1, FIRST: 1, SECOND: 2, THIRD: 3, FOURTH: 4, FIFTH: 5, SIXTH: 6, SEVENTH: 7, EIGHTH: 8, NINTH: 9, TENTH: 10 };
/** The floor a plan's title names: "SECOND FLOOR LIGHTING PLAN", "LEVEL 2 - POWER PLAN", "2ND FLOOR PLAN". */
export function titleFloor(s: string): number | null {
  const t = s.toUpperCase();
  const o = t.match(/\b(BASEMENT|GROUND|MAIN|FIRST|SECOND|THIRD|FOURTH|FIFTH|SIXTH|SEVENTH|EIGHTH|NINTH|TENTH)\b(?=\s+(?:FLOOR|LEVEL)|.*\bPLAN\b)/);
  if (o) return ORD[o[1]];
  const n = t.match(/\b(?:LEVEL|FLOOR)\s+(\d{1,2})\b/) ?? t.match(/\b(\d{1,2})(?:ST|ND|RD|TH)\s+(?:FLOOR|LEVEL)\b/);
  return n ? +n[1] : null;
}
const IS_TITLE = /^(?:\d{1,2}\s+)?[A-Z0-9 .,&/()'-]{4,60}\bPLAN(?:\s*[-–]\s*[A-Z0-9 ]{1,24})?$/;

/**
 * The plans on one sheet. Plans are titled underneath, so a title's plan runs up to the title of the one above it, and
 * across to the title of the one beside it. Only when two or more plans name a floor is the sheet taken apart.
 */
export function sheetPlans(words: SheetWord[], size: { w: number; h: number }): SheetPlan[] {
  const usual = [...words].map((w) => w.size).sort((a, b) => a - b)[Math.floor(words.length / 2)] ?? 6;
  const all = words.filter((w) => IS_TITLE.test(w.str.trim()) && w.size >= usual && !/\b(SEE|REFER|PER|KEY|SITE)\b/.test(w.str));
  const floors = new Set(all.map((w) => titleFloor(w.str)).filter((l) => l !== null));
  if (floors.size < 2) return [];
  const rows: SheetWord[][] = [];
  for (const w of [...all].sort((a, b) => a.y - b.y)) {
    const r = rows[rows.length - 1];
    if (r && w.y - r[0].y < size.h * 0.06) r.push(w); else rows.push([w]);
  }
  const under = usual * 3;
  return rows.flatMap((r, i) => {
    const row = [...r].sort((a, b) => a.x - b.x);
    // A plan usually starts a little left of its title, where the title's number bubble is.
    const start = (k: number) => row[k].x - Math.max(under, (row[k].x - row[k - 1].x - (row[k - 1].w ?? 0)) * 0.1);
    return row.map((w, k) => ({ lvl: titleFloor(w.str), title: w.str.trim(), x0: k ? start(k) : 0, x1: row[k + 1] ? start(k + 1) : size.w, y0: i ? rows[i - 1][0].y + under : 0, y1: i === rows.length - 1 ? size.h : w.y + under }));
  });
}
export const planAt = (plans: SheetPlan[], x: number, y: number) => plans.find((p) => x >= p.x0 && x < p.x1 && y >= p.y0 && y < p.y1);

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
const mid = (r: RoomLabel) => r.cx ?? r.x;
/** What stays the same for a room from sheet to sheet, or for the room above it: "Small Group 171" and "Small Group 271". */
const roomKey = (r: RoomLabel, acrossFloors: boolean) => {
  const m = r.name.toUpperCase().match(/^(.*?)\s*(\d{2,4}[A-Z]?)$/);
  return !m ? null : acrossFloors ? (m[2].length >= 3 ? `${m[1]}|${m[2].slice(1)}` : null) : `${m[1]}|${m[2]}`;
};

/** How far to move plan `b` so its rooms lie on plan `a`'s, in points. `sure` when several rooms agree. Null with no match. */
export function offsetByRooms(a: RoomLabel[], b: RoomLabel[], ppf: number, acrossFloors = false): { d: Pt; n: number; sure: boolean } | null {
  const by = new Map(a.map((r) => [roomKey(r, acrossFloors), r]));
  const ds: Pt[] = [];
  for (const r of b) { const k = roomKey(r, acrossFloors); const o = k ? by.get(k) : undefined; if (o) ds.push([mid(o) - mid(r), o.y - r.y]); }
  if (ds.length < 2) return null;
  const d: Pt = [median(ds.map((x) => x[0])), median(ds.map((x) => x[1]))];
  const near = ds.filter((x) => Math.hypot(x[0] - d[0], x[1] - d[1]) < 4 * ppf).length;
  return { d, n: ds.length, sure: near >= 3 && near >= ds.length * 0.6 };
}

export interface Line { a: Pt; b: Pt }
/**
 * The exact slide between two prints of one floor, from the long straight lines they share. Starts at `from` and looks
 * `reach` feet around it. Null when no slide stands out: different buildings, or a sheet with no linework.
 */
export function offsetByLines(a: Line[], b: Line[], ppf: number, from: Pt, reach = 16): { d: Pt; score: number } | null {
  const step = ppf / 4;
  const axis = (ls: Line[], up: boolean) => {
    const out: { at: number; lo: number; hi: number }[] = [];
    for (const l of ls) {
      const dx = Math.abs(l.b[0] - l.a[0]), dy = Math.abs(l.b[1] - l.a[1]);
      if (up ? dx > 0.06 * ppf || dy < 5 * ppf : dy > 0.06 * ppf || dx < 5 * ppf) continue;
      const k = up ? 0 : 1, m = up ? 1 : 0;
      out.push({ at: l.a[k], lo: Math.min(l.a[m], l.b[m]), hi: Math.max(l.a[m], l.b[m]) });
    }
    // The longest ones are walls; on a busy sheet the rest is furniture, hatching and lettering.
    return out.sort((p, q) => (q.hi - q.lo) - (p.hi - p.lo)).slice(0, 3000).sort((p, q) => p.at - q.at);
  };
  // Each direction on its own: lines standing up give the slide across, level ones give the slide down.
  const best = (up: boolean): { d: number; score: number } | null => {
    const A = axis(a, up), B = axis(b, up);
    if (A.length < 8 || B.length < 8) return null;
    const k = up ? 0 : 1, other = from[1 - k], R = Math.round((reach * ppf) / step);
    const votes = new Float64Array(2 * R + 1);
    let i0 = 0;
    for (const q of B) {
      const lo = q.at + from[k] - reach * ppf, hi = q.at + from[k] + reach * ppf;
      i0 = lowerBound(A, lo);
      for (let i = i0; i < A.length && A[i].at <= hi; i++) {
        const p = A[i], over = Math.min(p.hi, q.hi + other) - Math.max(p.lo, q.lo + other);
        const long = Math.max(p.hi - p.lo, q.hi - q.lo);
        // Lines of one length are the same wall; a short line passing a long one says little.
        if (over < long * 0.4) continue;
        votes[Math.round((p.at - q.at - from[k]) / step) + R] += Math.min(over, 40 * ppf);
      }
    }
    const sum = (i: number) => (votes[i - 1] ?? 0) + votes[i] + (votes[i + 1] ?? 0);
    let at = 0, top = -1;
    for (let i = 0; i < votes.length; i++) if (sum(i) > top) { top = sum(i); at = i; }
    const typical = median([...votes.keys()].map(sum));
    return top > 0 ? { d: from[k] + (at - R) * step, score: top / Math.max(typical, ppf) } : null;
  };
  const x = best(true), y = best(false);
  return x && y && x.score >= 3 && y.score >= 3 ? { d: [x.d, y.d], score: Math.min(x.score, y.score) } : null;
}
function lowerBound(v: { at: number }[], x: number) {
  let lo = 0, hi = v.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (v[m].at < x) lo = m + 1; else hi = m; }
  return lo;
}

/* ------------------------------------------------------------------ the whole set */

/** One sheet as the layout needs it. Words, lines and marks are in points; `lvl` is the floor its title block gives. */
export interface LayoutSheet {
  page: number; lvl: number; byHand: boolean; titled: boolean; ppf: number; w: number; h: number;
  plans: SheetPlan[]; rooms: RoomLabel[]; lines: Line[]; marks: Pt[];
}
/** A plan placed on its floor: the part of the sheet it takes and how far it slides, in feet. */
export interface PlanPart { page: number; lvl: number; rect: { x0: number; y0: number; x1: number; y1: number } | null; dx: number; dy: number; lined: boolean }
export interface FloorBase { page: number; rect: PlanPart['rect']; dx: number; dy: number; rooms: RoomLabel[] }
export interface Layout {
  parts: PlanPart[]; floors: Map<number, FloorBase>;
  /** Sheets taken apart by their plan titles, with the floors found on each. */
  split: Map<number, number[]>;
  /** Sheets whose plan couldn't be matched to the others, so it stays where the paper has it. */
  loose: number[];
}

/** Where a spot on a sheet stands: its floor and place in that floor's feet. Null when it isn't on any floor's plan. */
export function spotOn(l: Layout, page: number, x: number, y: number): { lvl: number; x: number; y: number } | null {
  const p = l.parts.find((q) => q.page === page && (!q.rect || (x >= q.rect.x0 && x < q.rect.x1 && y >= q.rect.y0 && y < q.rect.y1)));
  return p ? { lvl: p.lvl, x: x + p.dx, y: y + p.dy } : null;
}

interface Cut { page: number; lvl: number | null; rect: PlanPart['rect']; rooms: RoomLabel[]; lines: Line[]; marks: number }
/** Puts every plan on its floor, all sheets of a floor on top of each other, and each floor above the one below it. */
export function layoutPlans(sheets: LayoutSheet[]): Layout {
  const anySplit = sheets.some((s) => !s.byHand && s.plans.length);
  const cuts: Cut[] = [];
  const split: Layout['split'] = new Map();
  for (const s of sheets) {
    const k = 1 / s.ppf;
    const room = (r: RoomLabel): RoomLabel => ({ name: r.name, x: r.x * k, y: r.y * k, ...(r.cx !== undefined ? { cx: r.cx * k } : {}) });
    const cut = (lvl: number | null, q: SheetPlan | null): Cut => {
      const has = (x: number, y: number) => !q || (x >= q.x0 && x < q.x1 && y >= q.y0 && y < q.y1);
      return {
        page: s.page, lvl, rect: q && { x0: q.x0 * k, y0: q.y0 * k, x1: q.x1 * k, y1: q.y1 * k }, rooms: s.rooms.filter((r) => has(r.x, r.y)).map(room),
        lines: s.lines.filter((l) => has((l.a[0] + l.b[0]) / 2, (l.a[1] + l.b[1]) / 2)).map((l) => ({ a: [l.a[0] * k, l.a[1] * k], b: [l.b[0] * k, l.b[1] * k] })),
        marks: s.marks.filter((m) => has(m[0], m[1])).length,
      };
    };
    if (s.plans.length && !s.byHand) {
      s.plans.forEach((q) => cuts.push(cut(q.lvl, q)));
      split.set(s.page, [...new Set(s.plans.map((q) => q.lvl).filter((l): l is number => l !== null))].sort((a, b) => a - b));
    } else if (anySplit && !s.byHand && !s.titled) cuts.push({ ...cut(null, null), lines: [] }); // details and schedules, not a plan
    else cuts.push(cut(s.lvl, null));
  }
  const floors: Layout['floors'] = new Map();
  const bases = new Map<number, Cut>();
  const score = (c: Cut) => c.marks * (c.rooms.length ? 1 : 0.2);
  for (const c of cuts) if (c.lvl !== null && (!bases.has(c.lvl) || score(c) > score(bases.get(c.lvl)!))) bases.set(c.lvl, c);
  const slide = (a: Cut, b: Cut, across: boolean): { d: Pt; score: number } | null => {
    const r = offsetByRooms(a.rooms, b.rooms, 1, across);
    const l = offsetByLines(a.lines, b.lines, 1, r?.d ?? [0, 0], r ? 16 : 40);
    // With no room names to point the way, the walls must agree strongly.
    if (l && l.score >= (r ? 3.5 : 6)) return l;
    return r?.sure ? { d: r.d, score: 1 } : null;
  };
  const parts: PlanPart[] = [], loose = new Set<number>();
  const labels = new Map<number, RoomLabel[]>();
  const put = (c: Cut, lvl: number, d: Pt, lined: boolean) => {
    parts.push({ page: c.page, lvl, rect: c.rect, dx: d[0], dy: d[1], lined });
    labels.set(lvl, [...(labels.get(lvl) ?? []), ...c.rooms.map((r) => ({ ...r, x: r.x + d[0], y: r.y + d[1], ...(r.cx !== undefined ? { cx: r.cx + d[0] } : {}) }))]);
  };
  // Each sheet of a floor is laid on whichever placed sheet it matches best: the demolition plan may share few lines with
  // the lighting plan but nearly all of them with the power plan.
  for (const [lvl, base] of bases) {
    put(base, lvl, [0, 0], true);
    const down: { c: Cut; d: Pt }[] = [{ c: base, d: [0, 0] }];
    const found = new Map<Cut, { d: Pt; score: number }[]>();
    // Sheets that name their rooms go first. One without room names is then checked against all of them, and the place
    // most of them agree on wins, so one chance match of parallel lines can't pull it aside.
    for (const named of [true, false]) {
      let left = cuts.filter((c) => c.lvl === lvl && c !== base && c.rooms.length >= 2 === named), k = 0;
      while (left.length) {
        for (; k < down.length; k++) for (const c of left) {
          const s = slide(down[k].c, c, false);
          if (s) found.set(c, [...(found.get(c) ?? []), { d: [s.d[0] + down[k].d[0], s.d[1] + down[k].d[1]], score: s.score }]);
        }
        const best = (c: Cut) => (found.get(c) ?? []).map((x, _i, all) => {
          const same = all.filter((y) => Math.hypot(x.d[0] - y.d[0], x.d[1] - y.d[1]) < 2.5);
          return { d: x.d, n: same.length, own: x.score, score: same.reduce((t, y) => t + y.score, 0) };
        }).sort((p, q) => q.score - p.score || q.own - p.own)[0];
        const next = left.filter((c) => best(c)).sort((p, q) => best(q).score - best(p).score)[0];
        if (!next) break;
        const d = best(next).d;
        put(next, lvl, d, true);
        down.push({ c: next, d });
        left = left.filter((c) => c !== next);
      }
      for (const c of left) { loose.add(c.page); put(c, lvl, [0, 0], false); }
    }
  }
  for (const c of cuts) {
    if (c.lvl === null) {
      // A plan that names no floor (a routing or enlarged plan) is often at another scale. It is only laid on a floor when
      // its rooms sit exactly as far apart as they do there.
      const fit = [...bases].map(([lvl, b]) => ({ lvl, r: offsetByRooms(b.rooms, c.rooms, 1) })).filter((x) => x.r?.sure).sort((a, b) => b.r!.n - a.r!.n)[0];
      if (fit) put(c, fit.lvl, fit.r!.d, true);
    }
  }
  let below: { c: Cut; dx: number; dy: number } | null = null;
  for (const lvl of [...bases.keys()].sort((a, b) => a - b)) {
    const c = bases.get(lvl)!;
    let dx: number = below?.dx ?? 0, dy: number = below?.dy ?? 0;
    if (below) {
      const d: Pt | null = slide(below.c, c, true)?.d ?? null;
      if (d) { dx += d[0]; dy += d[1]; }
      else if (below.c.page === c.page && below.c.rect && c.rect) { dx += below.c.rect.x0 - c.rect.x0; dy += below.c.rect.y1 - c.rect.y1; }
    }
    floors.set(lvl, { page: c.page, rect: c.rect, dx, dy, rooms: agree(c.rooms, labels.get(lvl) ?? []) });
    below = { c, dx, dy };
  }
  return { parts, floors, split, loose: [...loose] };
}

/**
 * The base sheet's room names, checked against the other sheets: a light's tag can be read as a room number ("Workroom
 * A31"), so the number most sheets print there wins.
 */
function agree(base: RoomLabel[], all: RoomLabel[]): RoomLabel[] {
  const part = (n: string) => n.match(/^(.*?)\s+([A-Z]?\d{1,4}[A-Z]?)$/);
  const src = base.length ? base : all;
  return src.map((r) => {
    const m = part(r.name);
    if (!m) return r;
    const votes = new Map<string, number>();
    for (const o of all) { const p = part(o.name); if (p && p[1] === m[1] && Math.hypot(mid(o) - mid(r), o.y - r.y) < 15) votes.set(p[2], (votes.get(p[2]) ?? 0) + (/^\d{3,4}[A-Z]?$/.test(p[2]) ? 1.5 : 1)); }
    const [no, n] = [...votes].sort((a, b) => b[1] - a[1])[0] ?? [m[2], 0];
    return n > (votes.get(m[2]) ?? 0) ? { ...r, name: `${m[1]} ${no}` } : r;
  });
}
