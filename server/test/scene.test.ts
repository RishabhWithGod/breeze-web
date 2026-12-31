// Which floor a sheet goes on in the 3D building (src/pages/takeoffs/building/scene.ts).
import { describe, expect, it } from 'vitest';
const scenePath = '@/pages/takeoffs/building/scene';
const { floorFromTitle, pageFloor } = (await import(/* @vite-ignore */ scenePath)) as {
  floorFromTitle: (s?: { title?: string; sheetNumber?: string }) => number | null;
  pageFloor: (page: number, d: { sheets: Map<number, { title?: string; sheetNumber?: string }> }, b?: { floors?: Record<number, number> }) => number;
};

describe('floors from sheet titles', () => {
  it('reads levels, ordinals and basements', () => {
    expect(floorFromTitle({ title: 'LEVEL 2 POWER PLAN' })).toBe(2);
    expect(floorFromTitle({ title: 'THIRD FLOOR LIGHTING PLAN' })).toBe(3);
    expect(floorFromTitle({ title: '4th floor power' })).toBe(4);
    expect(floorFromTitle({ title: 'BASEMENT POWER PLAN' })).toBe(0);
    expect(floorFromTitle({ title: 'ROOF PLAN' })).toBeNull();
  });
  it('puts the roof above the top floor, never on Level 1, and lets a hand setting win', () => {
    const d = { sheets: new Map([[1, { title: 'FIRST FLOOR POWER PLAN' }], [2, { title: 'SECOND FLOOR POWER PLAN' }], [3, { title: 'ROOF ELECTRICAL PLAN' }], [4, { title: 'PARTIAL PLAN' }]]) };
    expect(pageFloor(3, d)).toBe(3);
    expect(pageFloor(4, d)).toBe(1); // names no floor: Level 1 until moved in the Floors panel
    expect(pageFloor(3, d, { floors: { 3: 5 } })).toBe(5);
    expect(pageFloor(3, d, { floors: { 2: 4 } })).toBe(5); // above the hand-set top floor
  });
});

describe('devices counted by hand in the Building view', async () => {
  const { withCounted } = (await import(/* @vite-ignore */ scenePath)) as { withCounted: (s: unknown, m: unknown) => { items: { id: string; kind: string; floor: number; x: number; y: number; z: number }[] } };
  const { analyze } = await import('@shared/electrical');
  const floor = { lvl: 1, name: 'Level 1', elev: 0, ceiling: 9, w: 100, h: 60, ppf: 10, page: 1, pages: [1], scaleGuess: false, rooms: [], walls: [], doors: [] };
  const panel = { id: 'p', detId: null, kind: 'panel', layer: 'power', floor: 1, x: 5, y: 5, z: 4, page: 1, n: 1, label: 'Panel LP-1' };
  const scene = { source: 'pdf', floors: [floor], items: [panel], runs: [] };
  const measures = [{ id: 'm', name: 'Duplex receptacle (counted in Building view)', kind: 'count', color: '#000', commodityId: null, wastePct: 0, space: '3d',
    marks: [{ id: 'k1', page: 1, points: [[400, 300]], z: [1.5], floor: 1 }, { id: 'k2', page: 1, points: [[600, 300]], z: [1.5], floor: 1 }] }];
  it('stand in the model at their spot, in feet, at their height', () => {
    const s = withCounted(scene, measures);
    const added = s.items.filter((i) => i.id.startsWith('k'));
    expect(added.map((i) => [i.kind, i.x, i.y, i.z])).toEqual([['receptacle', 40, 30, 1.5], ['receptacle', 60, 30, 1.5]]);
    expect(withCounted(scene, [])).toBe(scene); // nothing counted: the same scene
  });
  it('get a circuit and wire like any other device', () => {
    const res = analyze(withCounted(scene, measures) as never, null);
    expect(res.data.links.k1?.circuitId).toBeTruthy();
    expect(res.data.links.k2?.circuitId).toBeTruthy();
    expect(res.routes.some((r) => r.to === 'k1' || r.from === 'k1')).toBe(true);
  });
});
