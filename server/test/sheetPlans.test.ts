// Two floors on one sheet, and the lighting, power and fire alarm sheets laid on top of each other.
import { describe, expect, it } from 'vitest';
import { layoutPlans, sheetPlans, spotOn, titleFloor, type LayoutSheet, type Line } from '@shared/sheetPlans';

const size = { w: 3024, h: 2160 };
const word = (str: string, x: number, y: number, s = 12) => ({ str, x, y, size: s, w: str.length * s * 0.6 });
const notes = Array.from({ length: 30 }, (_, i) => word('note', 2500, 100 + i * 10, 6));
const titles = (kind: string, y1 = 1000, y2 = 2000) => [...notes, word(`FIRST FLOOR ${kind} PLAN`, 300, y1), word(`SECOND FLOOR ${kind} PLAN`, 300, y2), word('KEY PLAN', 2600, 2050)];

// A small building: walls at uneven spacing so only one slide fits. In points at 9 to the foot.
const xs = [0, 17, 41, 52, 78, 83, 101, 119, 126, 140], ys = [0, 11, 27, 33, 52, 60, 64, 71, 85, 90];
const walls = (ox: number, oy: number): Line[] => [
  ...xs.map((x) => ({ a: [(x + ox) * 9, oy * 9], b: [(x + ox) * 9, (oy + 90) * 9] }) as Line), ...ys.map((y) => ({ a: [ox * 9, (y + oy) * 9], b: [(ox + 140) * 9, (y + oy) * 9] }) as Line)];
const rooms = (n: number, ox: number, oy: number) => [['Classroom', 73, 30, 70], ['Classroom', 74, 90, 70], ['Corridor', 70, 60, 20], ['Small Group', 71, 10, 20]].map(([a, no, x, y]) => ({ name: `${a} ${n}${no}`, x: (+x + ox) * 9, y: (+y + oy) * 9 }));
const sheet = (page: number, kind: string, o1: [number, number], o2: [number, number], named = true, marks = 5): LayoutSheet => ({
  page, lvl: 1, byHand: false, titled: true, ppf: 9, ...size, plans: sheetPlans(titles(kind), size),
  rooms: named ? [...rooms(1, ...o1), ...rooms(2, ...o2)] : [], lines: [...walls(...o1), ...walls(...o2)], marks: Array.from({ length: marks }, (_, i) => [(o1[0] + 10 + i) * 9, (o1[1] + 10) * 9]),
});

describe('plans on a sheet', () => {
  it('reads the floor from a plan title', () => {
    expect(['SECOND FLOOR LIGHTING PLAN', 'LEVEL 3 - POWER PLAN', '2ND FLOOR PLAN', 'GROUND FLOOR PLAN', 'RTU FEEDER ROUTING PLAN'].map(titleFloor)).toEqual([2, 3, 2, 1, null]);
  });
  it('takes a sheet apart only when it prints two floors', () => {
    const p = sheetPlans(titles('LIGHTING'), size);
    expect(p.map((x) => x.lvl)).toEqual([1, 2]);
    expect(p[0].y1).toBe(p[1].y0);
    expect(sheetPlans([...notes, word('FIRST FLOOR LIGHTING PLAN', 300, 2000)], size)).toEqual([]);
  });
});

describe('layoutPlans', () => {
  const l = layoutPlans([sheet(1, 'LIGHTING', [40, 10], [40, 120], true, 50), sheet(2, 'POWER', [42, 4], [39, 116]), sheet(3, 'DEMO', [44, 12], [43, 119], false)]);
  it('puts the same spot of the building in one place, whichever sheet it was read from', () => {
    const on = (page: number, ox: number, oy: number) => { const s = spotOn(l, page, ox + 20, oy + 30)!; return [s.lvl, Math.round(s.x * 2) / 2, Math.round(s.y * 2) / 2]; };
    expect([on(1, 40, 10), on(2, 42, 4), on(3, 44, 12)]).toEqual([[1, 60, 40], [1, 60, 40], [1, 60, 40]]);
    expect([on(1, 40, 120), on(2, 39, 116), on(3, 43, 119)]).toEqual([[2, 60, 150], [2, 60, 150], [2, 60, 150]]);
    expect(l.loose).toEqual([]);
  });
  it('stands the second floor on the first', () => {
    const f = l.floors.get(2)!;
    expect(f.dx).toBeCloseTo(0, 0); expect(f.dy).toBeCloseTo(-110, 0);
  });
  it('keeps details and schedules off the floors, and a floor picked by hand as it is', () => {
    const detail: LayoutSheet = { page: 9, lvl: 1, byHand: false, titled: false, ppf: 9, ...size, plans: [], rooms: [], lines: [], marks: [[100, 100]] };
    const m = layoutPlans([sheet(1, 'LIGHTING', [40, 10], [40, 120]), detail, { ...detail, page: 10, byHand: true, lvl: 3 }]);
    expect(spotOn(m, 9, 10, 10)).toBeNull();
    expect(spotOn(m, 10, 10, 10)).toEqual({ lvl: 3, x: 10, y: 10 });
  });
  it('says so when a sheet can\'t be matched', () => {
    const other: LayoutSheet = { ...sheet(4, 'SITE', [0, 0], [0, 120], false), lines: [] };
    expect(layoutPlans([sheet(1, 'LIGHTING', [40, 10], [40, 120], true, 50), other]).loose).toEqual([4]);
  });
});
