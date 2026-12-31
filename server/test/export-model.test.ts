/* eslint-disable @typescript-eslint/no-explicit-any */
// Exporting the 3D model (src/pages/takeoffs/building/exportModel.ts): OBJ read back with three.js's own OBJ reader,
// DXF checked for well-formed pairs and the right entities, CSV with one row per run.
import { describe, expect, it } from 'vitest';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { Box3, type Mesh } from 'three';
const { toObj, toDxf, toRunsCsv }: any = await import(/* @vite-ignore */ String('@/pages/takeoffs/building/exportModel'));
const { analyze }: any = await import(/* @vite-ignore */ String('@shared/electrical'));

const floor = (lvl: number, elev: number) => ({ lvl, name: `Level ${lvl}`, elev, ceiling: 9, w: 40, h: 20, ppf: 10, page: lvl, pages: [lvl], scaleGuess: false, rooms: [], walls: [{ a: [0, 0], b: [40, 0], exterior: true }], doors: [] });
const scene = {
  source: 'sample', floors: [floor(1, 0), floor(2, 12)],
  items: [
    { id: 'p', detId: null, kind: 'panel', layer: 'devices', floor: 1, x: 2, y: 10, z: 5, page: 1, n: 1, label: 'Panel LP-1' },
    { id: 'r1', detId: null, kind: 'receptacle', layer: 'devices', floor: 1, x: 20, y: 10, z: 1.5, page: 1, n: 1 },
    { id: 'f1', detId: null, kind: 'troffer', layer: 'devices', floor: 2, x: 30, y: 10, z: 9, page: 2, n: 1 },
  ],
  runs: [{ id: 'run1', detId: null, kind: 'conduit', layer: 'wires', floor: 1, pts: [[2, 2, 10], [30, 2, 10]], length: 28, page: 1 }],
};
const { routes } = analyze(scene, null);
const input = { scene, routes, name: 'Test model' };

describe('exporting the 3D model', () => {
  it('writes an OBJ that three.js reads back, with every part in its group and in the right place', () => {
    const text: string = toObj(input);
    const obj = new OBJLoader().parse(text);
    const names = obj.children.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['Level_1_floor', 'Level_2_walls', 'devices_panel', 'devices_troffer', 'drawn_runs', 'runs_homerun']));
    // Every face points at a vertex that exists.
    const nv = text.split('\n').filter((l) => l.startsWith('v ')).length;
    for (const l of text.split('\n').filter((x) => x.startsWith('f '))) for (const k of l.slice(2).split(' ').map(Number)) expect(k >= 1 && k <= nv).toBe(true);
    // Y is up: the troffer on level 2 sits at 12 + 9 = 21 ft.
    const tro = obj.children.find((c) => c.name === 'devices_troffer') as Mesh;
    const b = new Box3().setFromObject(tro);
    expect((b.min.y + b.max.y) / 2).toBeCloseTo(21, 3);
    expect((b.min.x + b.max.x) / 2).toBeCloseTo(30, 3);
    expect((b.min.z + b.max.z) / 2).toBeCloseTo(10, 3);
  });
  it('writes a DXF of code/value pairs with 3D lines for every run piece and a point per device', () => {
    const lines: string[] = toDxf(input).trimEnd().split('\n');
    expect(lines.length % 2).toBe(0);
    for (let i = 0; i < lines.length; i += 2) expect(Number.isInteger(Number(lines[i]))).toBe(true);
    const ents = (name: string) => lines.filter((l, i) => i % 2 === 1 && lines[i - 1] === '0' && l === name).length;
    expect(ents('POINT')).toBe(3);
    const pieces = routes.reduce((a: number, r: { pts: unknown[] }) => a + r.pts.length - 1, 0) + 1;
    expect(ents('LINE')).toBe(pieces);
    expect(ents('3DFACE')).toBe(4); // two floors and one wall on each
    expect(lines.at(-1)).toBe('EOF');
  });
  it('lists every run in the CSV with its length', () => {
    const rows: string[] = toRunsCsv(input).trimEnd().split('\n');
    expect(rows.length).toBe(1 + routes.length + 1);
    const hr = routes.find((r: { kind: string }) => r.kind === 'homerun');
    expect(rows.some((r) => r.startsWith(`${hr.id},homerun,`) && r.includes(`,${hr.lengthFt},`))).toBe(true);
  });
});
