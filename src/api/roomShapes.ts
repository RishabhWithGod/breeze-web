// Turns the room names printed on a plan sheet into places on the 3D floor: where each room is and, when the walls
// around its name were read off the sheet, how big it is. Pure functions in feet, so they are tested on their own.
import type { RoomLabel } from './rooms';

export interface RoomShape {
  /** The printed name and number, kept apart as on the sample plan ("Classroom", "174"). */
  name: string; no: string;
  /** As devices name their room ("Classroom 174"). */
  label: string;
  x: number; y: number; w: number; h: number;
  walkway: boolean;
  /** Fewer than four walls were found around the name: the spot is right, the size is only a guess. */
  approx: boolean;
}
interface Wall { a: [number, number]; b: [number, number] }
/** Left, top, right, bottom in feet. */
export type Area = [number, number, number, number];

const WALKWAY = /\b(corridor|hall|hallway|lobby|vestibule)\b/i;
/** Past this a wall belongs to another part of the building; corridors run longer than rooms. */
const MAX_ROOM = 60, MAX_WALKWAY = 200;
/** A doorway or a short break in the linework doesn't open a room up to the next one. */
const GAP = 4;
const GUESS = 6;

/** The same name printed twice close together (a tag and its schedule note) is one room. */
const SAME_ROOM_FT = 25;

export function roomShapes(labels: RoomLabel[], walls: Wall[], ppf: number, floor: { w: number; h: number }, area?: Area): RoomShape[] {
  const [x0, y0, x1, y1] = area ?? [0, 0, floor.w, floor.h];
  const pts = labels.map((l) => ({ name: l.name, x: (l.cx ?? l.x) / ppf, y: l.y / ppf }))
    // Title blocks and legends beside the plan name rooms too.
    .filter((p) => p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1);
  const places = pts.filter((p, i) => !pts.some((q, k) => k < i && q.name === p.name && Math.hypot(q.x - p.x, q.y - p.y) < SAME_ROOM_FT));
  const hz = walls.filter((s) => Math.abs(s.a[1] - s.b[1]) < 0.01), vt = walls.filter((s) => Math.abs(s.a[0] - s.b[0]) < 0.01);
  return places.map((p) => {
    const walkway = WALKWAY.test(p.name);
    const max = walkway ? MAX_WALKWAY : MAX_ROOM;
    const spans = (a: number, b: number, v: number) => v >= Math.min(a, b) - GAP && v <= Math.max(a, b) + GAP;
    const xs = vt.filter((s) => spans(s.a[1], s.b[1], p.y)).map((s) => s.a[0]), ys = hz.filter((s) => spans(s.a[0], s.b[0], p.x)).map((s) => s.a[1]);
    const side = (at: number[], from: number, dir: 1 | -1) => {
      const d = at.map((v) => (v - from) * dir).filter((v) => v > 1.5 && v <= max);
      return d.length ? Math.min(...d) : null;
    };
    let l = side(xs, p.x, -1), r = side(xs, p.x, 1), t = side(ys, p.y, -1), b = side(ys, p.y, 1);
    const inside = () => (l === null || r === null || t === null || b === null ? undefined
      : places.find((q) => q !== p && q.x > p.x - l! && q.x < p.x + r! && q.y > p.y - t! && q.y < p.y + b!));
    // Another room's name inside these walls: the room isn't a plain rectangle. Stop at the wall between the two that
    // leaves the most floor.
    for (let q = inside(), n = 0; q && n < 4; q = inside(), n++) {
      const other = q, size = [l!, r!, t!, b!];
      const dx = Math.abs(q.x - p.x), dy = Math.abs(q.y - p.y);
      const atX = vt.filter((s) => spans(s.a[1], s.b[1], other.y)).map((s) => (s.a[0] - p.x) * Math.sign(other.x - p.x)).filter((d) => d > 1.5 && d < dx);
      const atY = hz.filter((s) => spans(s.a[0], s.b[0], other.x)).map((s) => (s.a[1] - p.y) * Math.sign(other.y - p.y)).filter((d) => d > 1.5 && d < dy);
      const cuts: number[][] = [];
      if (atX.length) { const d = Math.max(...atX); cuts.push(q.x < p.x ? [d, size[1], size[2], size[3]] : [size[0], d, size[2], size[3]]); }
      if (atY.length) { const d = Math.max(...atY); cuts.push(q.y < p.y ? [size[0], size[1], d, size[3]] : [size[0], size[1], size[2], d]); }
      if (!cuts.length) break;
      [l, r, t, b] = cuts.sort((m, k) => (k[0] + k[1]) * (k[2] + k[3]) - (m[0] + m[1]) * (m[2] + m[3]))[0];
    }
    const [w, h] = [(l ?? 0) + (r ?? 0), (t ?? 0) + (b ?? 0)];
    const closed = l !== null && r !== null && t !== null && b !== null
      // Two names inside the same four walls: a wall between them was missed, so the size can't be trusted.
      && !inside() && w >= 5 && h >= 5; // smaller is a tag or a table drawn around the name
    const no = p.name.match(/ ([A-Z]?\d{2,4}[A-Z]?)$/)?.[1] ?? '';
    const base = { name: no ? p.name.slice(0, -no.length - 1) : p.name, no, label: p.name, walkway };
    return closed
      ? { ...base, x: p.x - l!, y: p.y - t!, w, h, approx: false }
      : { ...base, x: p.x - GUESS, y: p.y - GUESS, w: GUESS * 2, h: GUESS * 2, approx: true };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.no.localeCompare(b.no, undefined, { numeric: true }));
}
