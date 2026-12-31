// Redlines: red markups on the drawing sheets (revision clouds, lines, arrows and text), kept with the takeoff and shown
// on the sheets and printed plans. They are notes for people; they never change a count or a length.
import type { Redline, RedlineKind } from './types';

export const REDLINE_KINDS: RedlineKind[] = ['cloud', 'line', 'arrow', 'text'];
export const MAX_REDLINES = 2000;
const POINTS: Record<RedlineKind, [number, number]> = { cloud: [2, 2], line: [2, 200], arrow: [2, 2], text: [1, 1] };

export class RedlineError extends Error {}

/** Checks a whole set of redlines from the client: kinds, point counts, sizes. Bad items are refused, not dropped. */
export function cleanRedlines(raw: unknown, by: string, now = new Date().toISOString()): Redline[] {
  if (!Array.isArray(raw)) throw new RedlineError('Redlines must be a list');
  if (raw.length > MAX_REDLINES) throw new RedlineError(`Keep it under ${MAX_REDLINES} markups per takeoff`);
  return raw.map((x, i) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const kind = r.kind as RedlineKind;
    if (!REDLINE_KINDS.includes(kind)) throw new RedlineError(`Markup ${i + 1} has an unknown kind`);
    const page = Math.round(Number(r.page));
    if (!Number.isFinite(page) || page < 1 || page > 5000) throw new RedlineError(`Markup ${i + 1} has a bad page`);
    const pts = Array.isArray(r.pts) ? r.pts : [];
    const [lo, hi] = POINTS[kind];
    if (pts.length < lo || pts.length > hi) throw new RedlineError(`Markup ${i + 1} needs ${lo === hi ? lo : `${lo} to ${hi}`} point${hi === 1 ? '' : 's'}`);
    const clean = pts.map((p) => {
      const [a, b] = Array.isArray(p) ? p : [];
      if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 1e5 || Math.abs(b) > 1e5) throw new RedlineError(`Markup ${i + 1} has a bad point`);
      return [Math.round(a * 10) / 10, Math.round(b * 10) / 10] as [number, number];
    });
    const text = typeof r.text === 'string' ? r.text.trim().slice(0, 500) : '';
    if (kind === 'text' && !text) throw new RedlineError(`Markup ${i + 1} has no text`);
    return { id: typeof r.id === 'string' && r.id ? r.id.slice(0, 64) : `rl-${i}-${now}`, page, kind, pts: clean, text, by: typeof r.by === 'string' && r.by ? r.by.slice(0, 120) : by, at: typeof r.at === 'string' && r.at ? r.at.slice(0, 40) : now };
  });
}

/** A revision cloud: scalloped arcs around the box from a to b, as an SVG path. */
export function cloudPath(a: [number, number], b: [number, number], bump = 8) {
  const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])], [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
  const side = (p: [number, number], q: [number, number]) => {
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const n = Math.max(1, Math.round(len / (bump * 2)));
    let d = '';
    for (let i = 1; i <= n; i++) d += ` A ${len / n / 2} ${len / n / 2} 0 0 1 ${p[0] + ((q[0] - p[0]) * i) / n} ${p[1] + ((q[1] - p[1]) * i) / n}`;
    return d;
  };
  const c: [number, number][] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  return `M ${x0} ${y0}${side(c[0], c[1])}${side(c[1], c[2])}${side(c[2], c[3])}${side(c[3], c[0])} Z`;
}
