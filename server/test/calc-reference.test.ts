// Electrical calculations checked against results worked out by hand, independently of the code (the arithmetic is in
// the comments). Three reference scenarios: simple (one circuit, one floor), medium (two floors, lights and a circuit
// fed from the floor below) and complex (feeders up and down between three levels). Defaults: ceiling 9 ft, runs 1 ft
// above it (10 ft), panel top 6.5 ft, receptacle boxes at 1.5 ft, 10 ft sticks, 5% conduit and 10% wire waste,
// 1 ft makeup per box, 5 ft at the panel, 6 ft fixture whips. These are documented assumptions in DEFAULT_SETTINGS,
// not client rules; the settings screen changes them.
import { describe, expect, it } from 'vitest';
import { computeRoutes, linesFromCalc, materialsFrom, type Net } from '@shared/electrical';
import type { ElectricalData } from '@shared/types';

const fl = (lvl: number, elev: number) => ({ lvl, name: `Level ${lvl}`, elev, ceiling: 9, w: 100, h: 100 });
const dev = (id: string, kind: string, floor: number, x: number, y: number, z: number) => ({ id, detId: kind, kind, floor, x, y, z, page: 1 });
const node = (id: string, name: string, itemId: string, fedFrom: string | null = null) => ({ id, name, type: 'panel' as const, itemId, fedFrom, source: 'documented' as const });
const ckt = (id: string, nodeId: string, n: number) => ({ id, nodeId, ckt: n, desc: `C${n}`, poles: 1, source: 'documented' as const });
const link = (circuitId: string) => ({ circuitId, source: 'documented' as const });
const line = (lines: ReturnType<typeof materialsFrom>, key: string) => lines.find((l) => l.key === key);
const route = (rs: ReturnType<typeof computeRoutes>, id: string) => rs.find((r) => r.id === id)!;

describe('simple: four receptacles on one circuit, panel on the same floor', () => {
  const net: Net = { floors: [fl(1, 0)], runs: [], items: [dev('p1', 'panel', 1, 0, 0, 5), ...[0, 1, 2, 3].map((k) => dev(`r${k}`, 'receptacle', 1, 20 + 10 * k, 10, 1.5))] };
  const data: ElectricalData = { nodes: [node('n1', 'LP-1', 'p1')], circuits: [ckt('c1', 'n1', 1)], links: Object.fromEntries([0, 1, 2, 3].map((k) => [`r${k}`, link('c1')])) };
  const routes = computeRoutes(net, data);
  const m = materialsFrom(routes, data);
  it('runs: 3 branches of 10 ft, 4 drops of 8.5 ft, a 33.5 ft homerun', () => {
    // branches r0-r1, r1-r2, r2-r3: 10 ft each, square to the building
    expect(routes.filter((r) => r.id.startsWith('br-')).map((r) => r.lengthFt)).toEqual([10, 10, 10]);
    // drops: 10 ft run height - 1.5 ft box = 8.5 ft
    expect(routes.filter((r) => r.id.startsWith('dr-')).map((r) => r.lengthFt)).toEqual([8.5, 8.5, 8.5, 8.5]);
    // homerun from r0 (20,10) to the panel (0,0): 20 + 10 = 30 ft across, 10 - 6.5 = 3.5 ft down
    expect(route(routes, 'hr-c1-1')).toMatchObject({ horizFt: 30, vertFt: 3.5, lengthFt: 33.5 });
  });
  it('conduit, wire and fittings', () => {
    // 30 + 34 + 33.5 = 97.5 ft; with 5% waste 102.375 -> 103
    expect(line(m, 'conduit|EMT|3/4"')).toMatchObject({ baseQty: 97.5, qty: 103, horizFt: 60, vertFt: 37.5 });
    // 3 conductors. Makeup only where wire terminates: each receptacle box once (on its drop), the panel once.
    // branches 3 x 3 x 10 = 90; drops 4 x 3 x (8.5 + 1) = 114; homerun 3 x (33.5 + 5) = 115.5
    // = 319.5 ft; with 10% waste 351.45 -> 352
    expect(line(m, 'wire|#12 THHN')).toMatchObject({ baseQty: 319.5, qty: 352 });
    // 3/4" EMT is field-bent: no elbow fittings
    expect(line(m, 'elbow|EMT|3/4"')).toBeUndefined();
    // couplings: 10 ft and 8.5 ft runs are one stick (0); 33.5 ft is 4 sticks (3)
    expect(line(m, 'coupling|EMT|3/4"')?.qty).toBe(3);
    // connectors: 2 per branch (6), 1 per drop (4), 2 on the homerun = 12
    expect(line(m, 'connector|EMT|3/4"')?.qty).toBe(12);
    // straps: ends + one per 10 ft: branches 3 x 3 = 9, drops 4 x 1 = 4, homerun 2 + 3 = 5 -> 18
    expect(line(m, 'strap|EMT|3/4"')?.qty).toBe(18);
  });
  it('the estimate gets exactly the calculated quantities', () => {
    let n = 0;
    const est = linesFromCalc(m, [], () => `l${n++}`);
    expect(est.map((e) => [e.description, e.qty, e.unit])).toEqual(m.map((l) => [l.name, l.qty, l.unit]));
    expect(est.every((e) => e.trace?.source === 'calc')).toBe(true);
  });
});

describe('medium: two floors, fixtures with whips, a circuit fed from the floor below', () => {
  const net: Net = {
    floors: [fl(1, 0), fl(2, 12)], runs: [],
    items: [dev('p1', 'panel', 1, 0, 0, 5), dev('f0', 'troffer', 1, 20, 20, 9), dev('f1', 'troffer', 1, 30, 20, 9), dev('q0', 'receptacle', 2, 10, 0, 1.5)],
  };
  const data: ElectricalData = { nodes: [node('n1', 'LP-1', 'p1')], circuits: [ckt('c2', 'n1', 2), ckt('c3', 'n1', 3)], links: { f0: link('c2'), f1: link('c2'), q0: link('c3') } };
  const routes = computeRoutes(net, data);
  const m = materialsFrom(routes, data);
  it('whips are 6 ft each: 1 ft down from the run to the fixture at 9 ft, 5 ft across', () => {
    expect(route(routes, 'wh-f0')).toMatchObject({ horizFt: 5, vertFt: 1, lengthFt: 6 });
    expect(line(m, 'whip|MC 12/2 fixture whip')).toMatchObject({ baseQty: 12, qty: 12 });
    expect(line(m, 'box|fixture')?.qty).toBe(2);
  });
  it('lighting homerun from f0 (20,20): 40 ft across, 3.5 ft down', () => {
    expect(route(routes, 'hr-c2-1')).toMatchObject({ horizFt: 40, vertFt: 3.5, lengthFt: 43.5 });
  });
  it('the level 2 homerun drops to the panel top on level 1: (12 + 10) - (0 + 6.5) = 15.5 ft', () => {
    // across 10 ft to the riser above the panel, then from 22 ft (level 2 run height) to 6.5 ft (panel top)
    expect(route(routes, 'hr-c3-2')).toMatchObject({ horizFt: 10, vertFt: 15.5, lengthFt: 25.5 });
  });
  it('conduit total: branch 10 + homerun 43.5 + drop 8.5 + homerun 25.5 = 87.5 ft -> 92 with waste', () => {
    expect(line(m, 'conduit|EMT|3/4"')).toMatchObject({ baseQty: 87.5, qty: 92 });
  });
});

describe('complex: feeders up one floor and down to a basement', () => {
  const net: Net = {
    floors: [fl(0, -12), fl(1, 0), fl(2, 12)], runs: [],
    items: [dev('pm', 'panel', 1, 0, 0, 5), dev('p2', 'panel', 2, 30, 40, 5), dev('p0', 'panel', 0, 0, 10, 5)],
  };
  const data: ElectricalData = { nodes: [node('mdp', 'MDP', 'pm'), node('lp2', 'LP-2', 'p2', 'mdp'), node('lp0', 'LP-0', 'p0', 'mdp')], circuits: [], links: {} };
  const routes = computeRoutes(net, data);
  const m = materialsFrom(routes, data);
  it('up a floor: 70 ft across; 3.5 ft up to the run, then 10 -> 18.5 ft = 8.5 ft up: 12 ft', () => {
    expect(route(routes, 'fd-lp2')).toMatchObject({ horizFt: 70, vertFt: 12, lengthFt: 82 });
  });
  it('down to the basement: 10 ft across; 3.5 ft up, then 10 -> -5.5 ft = 15.5 ft down: 19 ft', () => {
    expect(route(routes, 'fd-lp0')).toMatchObject({ horizFt: 10, vertFt: 19, lengthFt: 29 });
  });
  it('feeder material: 111 ft of 2" EMT; 4 x #3/0 with 5 ft makeup in the panel at each end', () => {
    expect(line(m, 'conduit|EMT|2"')).toMatchObject({ baseQty: 111, qty: 117 }); // 111 x 1.05 = 116.55
    // 4 x (82 + 10) + 4 x (29 + 10) = 368 + 156 = 524; x 1.1 = 576.4 -> 577
    expect(line(m, 'wire|#3/0 THHN')).toMatchObject({ baseQty: 524, qty: 577 });
    // 2" takes factory elbows: up, across, along, up = 3 turns to LP-2; up, along, down = 2 turns to LP-0
    expect(line(m, 'elbow|EMT|2"')?.qty).toBe(5);
    // 82 ft = 9 sticks (8 couplings); 29 ft = 3 sticks (2)
    expect(line(m, 'coupling|EMT|2"')?.qty).toBe(10);
  });
});

describe('feeder conductors as written on the drawings', async () => {
  const { parseConductors } = await import('@shared/electrical');
  it('reads the phase group, parallel sets and the ground', () => {
    expect(parseConductors('4#3/0, 1#4G in 2" EMT')).toEqual({ wire: '#3/0 THHN', count: 4, ground: { wire: '#4 THHN', count: 1 } });
    expect(parseConductors('(3) SETS OF 4#350 KCMIL, 1#1/0 GND')).toEqual({ wire: '#350 kcmil THHN', count: 12, ground: { wire: '#1/0 THHN', count: 3 } });
    expect(parseConductors('3#500 + 1#2G')).toEqual({ wire: '#500 THHN', count: 3, ground: { wire: '#2 THHN', count: 1 } });
    expect(parseConductors('4#12')).toEqual({ wire: '#12 THHN', count: 4, ground: null });
    expect(parseConductors('see riser')).toBeNull();
  });
  it('uses a feeder length given on the drawings, and prices the ground', () => {
    const net: Net = { floors: [fl(1, 0)], runs: [], items: [dev('pm', 'panel', 1, 0, 0, 5), dev('pa', 'panel', 1, 40, 0, 5)] };
    const data: ElectricalData = { circuits: [], links: {}, nodes: [node('mdp', 'MDP', 'pm'), { ...node('lpa', 'LP-A', 'pa', 'mdp'), feeder: { conductors: '4#1/0, 1#6G', conduit: '1-1/2" EMT', lengthFt: 60 } }] };
    const routes = computeRoutes(net, data);
    const fd = route(routes, 'fd-lpa');
    // calculated 40 + 7 = 47 ft, replaced by the 60 ft on the drawings, kept in the same proportion
    expect(fd).toMatchObject({ lengthFt: 60, basis: 'measured', size: '1-1/2"', conductors: 4 });
    expect(fd.horizFt + fd.vertFt).toBeCloseTo(60, 6);
    const m = materialsFrom(routes, data);
    // 4 x (60 + 10) = 280; ground 1 x 70 = 70
    expect(line(m, 'wire|#1/0 THHN')?.baseQty).toBe(280);
    expect(line(m, 'wire|#6 THHN')?.baseQty).toBe(70);
  });
});

describe('guards', async () => {
  const { bendsIn, sizeIn } = await import('@shared/electrical');
  it('reads trade sizes and counts turns', () => {
    expect([sizeIn('3/4"'), sizeIn('1"'), sizeIn('1-1/4"'), sizeIn('2"'), sizeIn(null)]).toEqual([0.75, 1, 1.25, 2, 0]);
    expect(bendsIn([[0, 0, 0], [10, 0, 0], [10, 5, 0], [10, 5, 0], [20, 5, 0]])).toBe(2);
    expect(bendsIn([[0, 0, 0], [10, 0, 0], [20, 0, 0]])).toBe(0);
  });
  it('a zero stick or strap spacing does not make infinite fittings', () => {
    const net: Net = { floors: [fl(1, 0)], runs: [], items: [dev('p1', 'panel', 1, 0, 0, 5), dev('r0', 'receptacle', 1, 20, 10, 1.5)] };
    const data: ElectricalData = { nodes: [node('n1', 'LP-1', 'p1')], circuits: [ckt('c1', 'n1', 1)], links: { r0: link('c1') }, settings: { couplingEveryFt: 0, strapEveryFt: 0 } };
    const m = materialsFrom(computeRoutes(net, data), data);
    expect(m.every((l) => Number.isFinite(l.qty))).toBe(true);
  });
});

describe('placing panels from the schedules on the plan', async () => {
  const { placeNodes } = await import('@shared/electrical');
  const net: Net = { floors: [fl(1, 0), fl(2, 12)], runs: [], items: [dev('a', 'panel', 1, 0, 0, 5), { ...dev('b', 'panel', 2, 5, 5, 5), label: 'Panel LP-2' }, dev('c', 'panel', 2, 9, 9, 5)] };
  it('by label first, then by floor; never onto a panel on some other floor', () => {
    const data: ElectricalData = { circuits: [], links: {}, nodes: [{ ...node('n2', 'LP-2', ''), itemId: null }, { ...node('n1', 'LP-1', ''), itemId: null }, { ...node('n3', 'LP-3', ''), itemId: null, floor: 2 }] };
    const at = placeNodes(net, data);
    expect(at.get('n2')?.id).toBe('b');   // label "Panel LP-2"
    expect(at.get('n3')?.id).toBe('c');   // known floor 2
    expect(at.get('n1')?.id).toBe('a');   // the one node and one panel left
  });
  it('leaves a node unplaced when more than one panel could be it', () => {
    const data: ElectricalData = { circuits: [], links: {}, nodes: [{ ...node('x', 'LP-X', ''), itemId: null }, { ...node('y', 'LP-Y', ''), itemId: null }] };
    const at = placeNodes({ ...net, items: net.items.map((i) => ({ ...i, label: undefined })) }, data);
    expect(at.size).toBe(0);
  });
});

describe('sign-off checks around the calculated runs', async () => {
  const { takeoffExceptions } = await import('@shared/electrical');
  const det = (id: string, over: Record<string, unknown>) => ({ id, name: id, category: 'Wire', qty: 100, aiQty: 0, unit: 'FT', confidence: 1, pages: [], status: 'approved', commodityId: 'c', color: '#000', ...over });
  const approved = { at: '2026-11-23T10:00:00Z', by: 'x', lines: [], routes: 3, replaceAiLengths: true, openCritical: 0, unlinked: 0 };
  it('warns when hand-measured wire goes in beside the calculated runs', () => {
    const t = {
      detections: [det('hand wire', {}), det('ai wire', { aiQty: 90 }), det('recepts', { category: 'Devices', unit: 'EA', qty: 4, kind: 'receptacle' })],
      electrical: { nodes: [], circuits: [{ id: 'c1', nodeId: 'n', ckt: 1, desc: '', poles: 1, source: 'manual' as const }], links: {}, approved },
      measures: [{ id: 'm', name: 'GFCI', kind: 'count' as const, color: '#000', commodityId: null, wastePct: 0, space: '3d' as const, marks: [{ id: 'k', page: 1, points: [[1, 1], [2, 2]] as [number, number][] }] }],
    };
    const keys = takeoffExceptions(t as never, []).map((x) => x.key);
    expect(keys).toContain('hand-lengths');
    expect(keys).not.toContain('counted-3d'); // hand counts in 3D now get circuits like any device
    expect(keys).not.toContain('wire-twice'); // the AI length is replaced by the runs
  });
});
