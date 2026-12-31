// The wiring behind the 3D view: every device connected back to its panel, what is missing suggested and never priced
// until it is accepted, and the table and the 3D compared.
import { describe, expect, it } from 'vitest';
import { analyze, cleanElectrical, pathToPanel, spotId, type Net } from '@shared/electrical';
import { acceptedRoutes, buildNeeds, decide } from '@shared/needs';
import { findCircuitTags, findPanelSpots, namedPanels, printedScale } from '@shared/circuitTags';
import type { Detection, ElectricalData } from '@shared/types';
import { cleanBuilding } from '../src/services/takeoffs.js';

const item = (id: string, kind: string, x: number, y: number, detId = kind, floor = 1) => ({ id, detId, kind, floor, x, y, z: kind === 'troffer' ? 9 : 4, page: 1, room: 'Classroom 174' });
const floor = { lvl: 1, name: 'Level 1', elev: 0, ceiling: 9, w: 200, h: 100 };
const net = (over: Partial<Net> = {}): Net => ({
  floors: [floor], runs: [], tags: [{ panel: 'H1BA', ckts: [13], floor: 1, x: 24, y: 20, page: 1 }],
  items: [{ ...item('p1', 'panel', 80, 10), detId: null, label: 'Panel H1BA' }, item('a', 'troffer', 10, 20), item('b', 'troffer', 20, 20), item('s', 'switch', 12, 30)], ...over,
});
const det = (id: string, name: string, qty: number, category = 'Lighting') => ({ id, name, qty, unit: 'EA', category, status: 'pending' }) as unknown as Detection;
const dets = [det('troffer', '2x4 troffer light', 2), det('switch', 'Single pole switch', 1, 'Devices')];
const run = (n: Net, saved?: ElectricalData | null) => analyze(n, saved, [], dets);

describe('reading the sheets', () => {
  const w = (str: string, x: number, y = 100) => ({ str, x, y, size: 6, w: str.length * 4 });
  it('reads a homerun tag in one piece or three, and where the panel stands', () => {
    const words = [w('H1BA', 10), w('-', 28), w('13', 33), w('L1BA-4,6', 200), w('H1BA', 400), w('RTU-1', 500)];
    const tags = findCircuitTags(words);
    expect(tags.map((t) => [t.panel, t.ckts])).toEqual([['H1BA', [13]], ['L1BA', [4, 6]]]);
    expect(findPanelSpots(words, new Set(['H1BA']), tags)).toEqual([{ panel: 'H1BA', x: 400, y: 100 }]);
    expect([...namedPanels([{ str: "PANEL 'LP1'" }])]).toEqual(['LP1']);
  });
  it('uses the printed scale only when the sheet has one and is full size', () => {
    const full = { w: 3024, h: 2160 };
    expect(printedScale([{ str: '1/8" = 1\'-0"' }], full)).toBe(9);
    expect(printedScale([{ str: '1/8" = 1\'-0"' }, { str: '1/4" = 1\'-0"' }], full)).toBeNull();
    expect(printedScale([{ str: '1/8" = 1\'-0"' }], { w: 792, h: 612 })).toBeNull();
  });
});

describe('every device is connected', () => {
  const a = run(net());
  it('has a way back to the panel from each light and switch', () => {
    for (const id of ['a', 'b', 's']) {
      const path = pathToPanel(a.routes, id);
      expect(path.length, id).toBeGreaterThan(0);
      expect(path.some((r) => r.kind === 'homerun'), id).toBe(true);
    }
    expect(a.data.circuits.find((c) => c.ckt === 13)?.source).toBe('documented');
  });
  it('carries one more wire to the switch than to the lights', () => {
    const leg = (id: string) => a.routes.find((r) => r.id === `dr-${id}`)!.conductors;
    expect([a.routes.find((r) => r.kind === 'homerun')!.conductors, leg('s')]).toEqual([3, 4]);
  });
  it('drops a removed line out of the wiring', () => {
    const b = analyze(net(), null, [], dets.map((d) => (d.id === 'switch' ? { ...d, status: 'rejected' as const } : d)));
    expect(b.net.items.some((i) => i.kind === 'switch')).toBe(false);
    expect(b.routes.some((r) => r.from === 's' || r.to === 's')).toBe(false);
  });
  it('goes straight down to a panel on the floor below, wherever the sheet prints that floor', () => {
    const up = { ...floor, lvl: 2, name: 'Level 2', elev: 12 };
    const items = net().items.map((i) => (i.kind === 'panel' ? i : { ...i, floor: 2, y: i.y + 110 }));
    const tags = [{ panel: 'H1BA', ckts: [13], floor: 2, x: 24, y: 130, page: 1 }];
    const len = (dy: number) => run(net({ floors: [floor, { ...up, dy }], items, tags })).routes.find((r) => r.kind === 'homerun')!;
    const r = len(-110);
    expect(r.pts[r.pts.length - 1].slice(0, 2)).toEqual([80, 120]); // the panel at (80, 10), in the upper floor's own feet
    expect(r.horizFt).toBeLessThan(len(0).horizFt);
  });
});

describe('what needs attention', () => {
  const a = run(net());
  const needs = (n: Net, d = dets, data = a.data, routes = a.routes) => buildNeeds(n, data, routes, d);
  it('suggests wires in plain words, and prices them only once accepted', () => {
    const w = needs(a.net).find((n) => n.kind === 'wiring')!;
    expect(w.title).toContain('2 lights and 1 switch');
    expect(w.text).toContain('3 wires');
    expect(acceptedRoutes(a.routes, a.data)).toEqual([]);
    const yes = run(net(), decide(a.data, [w.circuitId!], 'accepted', 'Sam', '2026-12-20'));
    expect(acceptedRoutes(yes.routes, yes.data).length).toBeGreaterThan(0);
    expect(buildNeeds(yes.net, yes.data, yes.routes, dets).some((n) => n.kind === 'wiring')).toBe(false);
    const no = run(net(), decide(a.data, [w.circuitId!], 'ignored', 'Sam', '2026-12-20'));
    expect(acceptedRoutes(no.routes, no.data)).toEqual([]);
  });
  it('says what is still to place or too many when the table changes', () => {
    expect(needs(a.net).filter((n) => n.kind === 'place' || n.kind === 'extra')).toEqual([]);
    expect(needs(a.net, [{ ...dets[0], qty: 4 }, dets[1]]).find((n) => n.kind === 'place')).toMatchObject({ n: 2, detId: 'troffer' });
    expect(needs(a.net, [{ ...dets[0], qty: 1 }, dets[1]]).find((n) => n.kind === 'extra')).toMatchObject({ n: 1, detId: 'troffer' });
  });
  it('asks where the panel is instead of guessing', () => {
    const b = run(net({ items: net().items.filter((i) => i.kind !== 'panel') }));
    const q = buildNeeds(b.net, b.data, b.routes, dets).find((n) => n.kind === 'panel')!;
    expect(q).toMatchObject({ choose: true, title: 'Where is panel H1BA?' });
    const placed = run(b.net, { ...b.data, nodes: b.data.nodes.map((n) => (n.id === q.nodeId ? { ...n, source: 'manual' as const, itemId: spotId(n.id), floor: 1, spot: { floor: 1, x: 80, y: 10 } } : n)) });
    expect(placed.data.nodes.find((n) => n.name === 'H1BA')?.spot).toEqual({ floor: 1, x: 80, y: 10 });
  });
  it('mentions wires drawn on a plan of their own', () => {
    const feeder = { ...det('f', 'RTU-1 feeder', 231), unit: 'FT' } as Detection;
    const n = buildNeeds(a.net, a.data, a.routes, [...dets, feeder], { offRuns: [{ id: 'r1', detId: 'f', page: 53, length: 231 }], sheetName: () => 'E201' }).find((x) => x.kind === 'note')!;
    expect(n.text).toContain('E201');
    expect(n.text).toContain('231 ft');
  });
});

describe('what is saved', () => {
  it('keeps decisions, wire changes, joins and panel spots, and refuses bad ones', () => {
    const a = run(net());
    const c = a.data.circuits[0];
    const saved = cleanElectrical({ ...a.data, circuits: [{ ...c, wires: 5, wire: '#10 THHN', decision: { status: 'accepted', by: 'Sam', at: '2026-12-20' } }], joins: { 'r1:a': { to: 'a', by: 'Sam', at: '2026-12-20' } } });
    expect(saved.circuits[0]).toMatchObject({ wires: 5, wire: '#10 THHN', decision: { status: 'accepted' } });
    expect(saved.joins).toMatchObject({ 'r1:a': { to: 'a' } });
    expect(() => cleanElectrical({ ...a.data, circuits: [{ ...c, wires: -1 }] })).toThrow();
  });
  it('keeps items taken out of the 3D', async () => {
    const ctx = {} as Parameters<typeof cleanBuilding>[0];
    expect((await cleanBuilding(ctx, { takenOut: ['a', 'a', 'b'] })).takenOut).toEqual(['a', 'b']);
    expect((await cleanBuilding(ctx, {})).takenOut).toBeUndefined();
    await expect(cleanBuilding(ctx, { takenOut: [1] })).rejects.toThrow();
  });
});
