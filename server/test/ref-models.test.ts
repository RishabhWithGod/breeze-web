/* eslint-disable @typescript-eslint/no-explicit-any */
// Models from other trades (src/pages/takeoffs/building/refModels.ts): a real IFC file read with web-ifc, OBJ read back
// from Breeze's own export, placing in the building's feet, trades from IFC types, and runs that hit imported objects.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { IfcAPI } from 'web-ifc';
const R: any = await import(/* @vite-ignore */ String('@/pages/takeoffs/building/refModels'));
const { toObj }: any = await import(/* @vite-ignore */ String('@/pages/takeoffs/building/exportModel'));
const { analyze }: any = await import(/* @vite-ignore */ String('@shared/electrical'));

const ifc = new Uint8Array(readFileSync(new URL('./fixtures/beam-duct.ifc', import.meta.url)));
const model = (over = {}) => ({ id: 'm1', trade: 'other', units: 'm', offset: [0, 0, 0], rotateDeg: 0, format: 'ifc', ...over });

describe('models from other trades', () => {
  it('reads an IFC file: each object with its type, trade and place in the building (feet, y down the sheet, z up)', async () => {
    const api = new IfcAPI();
    await api.Init();
    const raw = R.readIfc(api, ifc);
    expect(raw.map((r: { type: string; trade: string }) => [r.type, r.trade]).sort()).toEqual([['IfcBeam', 'structural'], ['IfcDuctSegment', 'mechanical']]);
    const [beam] = R.place(model(), raw.filter((r: { type: string }) => r.type === 'IfcBeam'));
    // The beam is 6 m long along x, 200 mm wide at 3 m north (y = 9.84 ft down the sheet), 400 mm deep centred at 2.7 m up.
    expect(beam.min.map((v: number) => +v.toFixed(2))).toEqual([0, 9.51, 8.2]);
    expect(beam.max.map((v: number) => +v.toFixed(2))).toEqual([19.69, 10.17, 9.51]);
    expect(beam.trade).toBe('structural');
  });
  it('gives IFC objects a trade by type, and anything unclear goes to Other', () => {
    expect(R.tradeOfIfc('IfcColumn')).toBe('structural');
    expect(R.tradeOfIfc('IfcPipeSegment')).toBe('plumbing');
    expect(R.tradeOfIfc('IfcAirTerminal')).toBe('mechanical');
    expect(R.tradeOfIfc('IfcWallStandardCase')).toBe('architectural');
    expect(R.tradeOfIfc('IfcCableCarrierSegment')).toBe('other');
    expect(R.formatOf('Level 2.IFC')).toBe('ifc');
    expect(R.formatOf('model.dwg')).toBeNull();
  });
  it('reads OBJ groups (Breeze reads back its own export) and places them by units, turn and offset', () => {
    const floor = { lvl: 1, name: 'Level 1', elev: 0, ceiling: 9, w: 40, h: 20, ppf: 10, page: 1, pages: [1], scaleGuess: false, rooms: [], walls: [], doors: [] };
    const scene = { source: 'sample', floors: [floor], items: [{ id: 'p', detId: null, kind: 'panel', layer: 'devices', floor: 1, x: 10, y: 5, z: 5, page: 1, n: 1 }], runs: [] };
    const raw = R.readObj(toObj({ scene, routes: [], name: 'x' }));
    expect(raw.map((r: { name: string }) => r.name)).toEqual(['Level_1_floor', 'devices_panel']);
    const [, panel] = R.place(model({ format: 'obj', trade: 'architectural', units: 'ft' }), raw);
    expect(panel.trade).toBe('architectural');
    expect([(panel.min[0] + panel.max[0]) / 2, (panel.min[1] + panel.max[1]) / 2, (panel.min[2] + panel.max[2]) / 2].map((v) => +v.toFixed(3))).toEqual([10, 5, 5]);
    // Turned 90° and moved 100 ft across: (10, 5) → (-5, 10) → (95, 10).
    const [, turned] = R.place(model({ format: 'obj', units: 'ft', rotateDeg: 90, offset: [100, 0, 0] }), raw);
    expect([(turned.min[0] + turned.max[0]) / 2, (turned.min[1] + turned.max[1]) / 2].map((v) => +v.toFixed(3))).toEqual([95, 10]);
  });
  it('finds runs that pass through a beam or duct, not through architectural objects', async () => {
    const api = new IfcAPI();
    await api.Init();
    const placed = R.place(model(), R.readIfc(api, ifc));
    // A panel and a fixture on either side of the beam: the homerun crosses y = 9.5 to 10.2 ft at the ceiling space.
    const floor = { lvl: 1, name: 'Level 1', elev: 0, ceiling: 8, w: 40, h: 30, walls: [] };
    const net = { floors: [floor], runs: [], items: [
      { id: 'p', detId: null, kind: 'panel', floor: 1, x: 15, y: 2, z: 5, page: null, label: 'Panel LP-1' },
      { id: 'f1', detId: null, kind: 'troffer', floor: 1, x: 15, y: 20, z: 8, page: null },
    ] };
    const { routes } = analyze(net, null);
    const hits = R.modelClashes(routes, () => 0, placed);
    expect(hits.some((h: { object: string; trade: string }) => h.object === 'Beam B1' && h.trade === 'structural')).toBe(true);
    const asArch = placed.map((m: object) => ({ ...m, trade: 'architectural' }));
    expect(R.modelClashes(routes, () => 0, asArch)).toEqual([]);
    expect(R.segmentHitsBox([0, 0, 0], [10, 0, 0], [4, -1, -1], [5, 1, 1])).toEqual([4, 0, 0]);
    expect(R.segmentHitsBox([0, 5, 0], [10, 5, 0], [4, -1, -1], [5, 1, 1])).toBeNull();
  });
});
