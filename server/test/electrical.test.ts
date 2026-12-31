// The electrical chain math (src/api/electrical.ts): panels and circuits from schedules, suggested circuits, runs,
// material with its trace, connecting drawn runs to devices (the floating-wire fix) and the model health check.
import { describe, expect, it } from 'vitest';
import { analyze, computeRoutes, connectRuns, distributionFromSchedules, inferChain, materialsFrom, checkModel, splitHV, panelNameFrom, blocking, OPEN, type Net, type PanelScheduleIn } from '@shared/electrical';
// The demo building lives with the web app's 3D view; loaded by a computed path so the server's type check stays out of browser code.
const demoPath = '@/pages/takeoffs/building/demo';
const { demoScene, demoPanelSchedules } = (await import(/* @vite-ignore */ demoPath)) as { demoScene: () => { floors: Net['floors']; items: Net['items']; runs: Net['runs'] }; demoPanelSchedules: () => PanelScheduleIn[] };

const floor = (lvl: number, elev = 0) => ({ lvl, name: `Level ${lvl}`, elev, ceiling: 9, w: 100, h: 60 });
/** One room, one panel, four receptacles in a row 10 ft apart, two fixtures. */
function tiny(): Net {
  return {
    floors: [floor(1)],
    items: [
      { id: 'p1', detId: 'dp', kind: 'panel', floor: 1, x: 0, y: 0, z: 5, page: 1, label: 'Panel LP-1' },
      ...[0, 1, 2, 3].map((k) => ({ id: `r${k}`, detId: 'dr', kind: 'receptacle', floor: 1, x: 20 + 10 * k, y: 10, z: 1.5, page: 1, room: 'Office 101' })),
      ...[0, 1].map((k) => ({ id: `f${k}`, detId: 'df', kind: 'troffer', floor: 1, x: 20 + 10 * k, y: 20, z: 9, page: 1, room: 'Office 101' })),
    ],
    runs: [],
  };
}

describe('electrical chain', () => {
  it('reads panel names off plan labels', () => {
    expect(panelNameFrom('Panel LP-1, 208Y/120V')).toBe('LP-1');
    expect(panelNameFrom('PANEL L1BA3')).toBe('L1BA3');
    expect(panelNameFrom('Duplex receptacle')).toBeNull();
  });

  it('builds panels, circuits and feeders from panel schedules, marked as documented', () => {
    const d = distributionFromSchedules([
      { panel: 'MDP', voltage: '480Y/277V', circuits: [{ ckt: 1, desc: 'Panel LP-1', amps: 100, poles: 3 }] },
      { panel: 'LP-1', voltage: '208Y/120V', circuits: [{ ckt: 1, desc: 'RECEPT OFFICE 101', amps: 20 }, { ckt: 3, desc: 'LIGHTING 101', amps: 20 }] },
    ]);
    expect(d.nodes.map((n: { name: string }) => n.name)).toEqual(['MDP', 'LP-1']);
    expect(d.nodes.every((n) => n.source === 'documented')).toBe(true);
    const lp = d.nodes.find((n) => n.name === 'LP-1')!;
    expect(lp.fedFrom).toBe(d.nodes[0].id);
    expect(d.circuits.find((c) => c.desc === 'LIGHTING 101')!.system).toBe('lighting');
    expect(d.circuits.find((c) => c.desc.startsWith('RECEPT'))!.system).toBe('power');
  });

  it('suggests circuits by room and load, never more than the limit, and marks them inferred', () => {
    const net = tiny();
    // 12 receptacles: 12 x 180 VA = 2160 VA, over one 1440 VA circuit.
    net.items.push(...Array.from({ length: 8 }, (_, k) => ({ id: `x${k}`, detId: 'dr', kind: 'receptacle', floor: 1, x: 60 + k, y: 30, z: 1.5, page: 1, room: 'Office 101' })));
    const d = inferChain(net, { nodes: [], circuits: [], links: {} });
    expect(d.nodes).toHaveLength(1);
    expect(d.nodes[0].name).toBe('LP-1');
    const power = d.circuits.filter((c) => c.system === 'power');
    expect(power.length).toBe(2);
    expect(power.every((c) => (c.va ?? 0) <= 1440 && c.source === 'inferred')).toBe(true);
    expect(Object.values(d.links).every((l) => l.source === 'inferred')).toBe(true);
    // Every device ends up on exactly one circuit.
    expect(Object.keys(d.links).sort()).toEqual(net.items.filter((i) => i.kind !== 'panel').map((i) => i.id).sort());
  });

  it('puts devices on the matching documented circuit before suggesting new ones', () => {
    const net = tiny();
    const doc = distributionFromSchedules([{ panel: 'LP-1', circuits: [{ ckt: 7, desc: 'RECEPTACLES OFFICE 101', amps: 20 }] }]);
    const d = inferChain(net, { links: {}, ...doc });
    expect(d.links.r0.circuitId).toBe('pnl-lp1-7');
    expect(d.links.r3.circuitId).toBe('pnl-lp1-7');
  });

  it('works out branch, drop, whip and homerun lengths with horizontal and vertical apart', () => {
    const net = tiny();
    const d = inferChain(net, { nodes: [], circuits: [], links: {} });
    const routes = computeRoutes(net, d);
    const power = d.circuits.find((c) => c.system === 'power')!;
    const mine = routes.filter((r) => r.circuitId === power.id);
    // Branch tree: three 10 ft hops between four receptacles in a line.
    const branch = mine.filter((r) => r.kind === 'branch' && r.from !== r.to);
    expect(branch.reduce((a, r) => a + r.horizFt, 0)).toBe(30);
    // Drops: ceiling 9 + 1 ft plenum = 10 ft, down to 1.5 ft = 8.5 ft each.
    const drops = mine.filter((r) => r.kind === 'branch' && r.from === r.to);
    expect(drops).toHaveLength(4);
    expect(drops.every((r) => r.vertFt === 8.5 && r.horizFt === 0)).toBe(true);
    // Homerun from the receptacle nearest the panel (20,10) to the panel (0,0): 30 ft across, 10 - 6.5 = 3.5 ft down.
    const hr = mine.find((r) => r.kind === 'homerun')!;
    expect(hr.horizFt).toBe(30);
    expect(hr.vertFt).toBe(3.5);
    expect(hr.lengthFt).toBe(33.5);
    expect(hr.basis).toBe('calculated');
    // Fixtures get a 6 ft whip each.
    expect(routes.filter((r) => r.kind === 'whip')).toHaveLength(2);
  });

  it('turns runs into traced material lines with waste added once', () => {
    const net = tiny();
    const d = inferChain(net, { nodes: [], circuits: [], links: {} });
    const routes = computeRoutes(net, d);
    const lines = materialsFrom(routes, d);
    const emt = lines.find((l) => l.key === 'conduit|EMT|3/4"')!;
    const conduitFt = routes.filter((r) => r.conduit === 'EMT').reduce((a, r) => a + r.lengthFt, 0);
    expect(emt.baseQty).toBeCloseTo(conduitFt, 1);
    expect(emt.qty).toBe(Math.ceil(emt.baseQty * 1.05));
    expect(emt.horizFt + emt.vertFt).toBeCloseTo(conduitFt, 1);
    expect(emt.routeIds.length).toBe(routes.filter((r) => r.conduit === 'EMT').length);
    const whip = lines.find((l) => l.key.startsWith('whip|'))!;
    expect(whip.qty).toBe(12);
    expect(lines.find((l) => l.key === 'box|fixture')!.qty).toBe(2);
    const wire = lines.find((l) => l.key === 'wire|#12 THHN')!;
    expect(wire.formula).toMatch(/Conductors/);
    expect(wire.baseQty).toBeGreaterThan(conduitFt * 3);
  });

  it('uses a hand edit in place of the calculated length, and leaves out runs marked open', () => {
    const net = tiny();
    const d = inferChain(net, { nodes: [], circuits: [], links: {} });
    const power = d.circuits.find((c) => c.system === 'power')!;
    const hr = computeRoutes(net, d).find((r) => r.kind === 'homerun' && r.circuitId === power.id)!;
    const edited = computeRoutes(net, { ...d, edits: [{ routeId: hr.id, lengthFt: 50, reason: 'Measured on site', at: '2026-11-22T00:00:00Z' }] }).find((r) => r.id === hr.id)!;
    expect(edited.lengthFt).toBe(50);
    expect(edited.calcFt).toBe(33.5);
    expect(edited.basis).toBe('edited');
    const open = { ...d, edits: [{ routeId: hr.id, status: 'open' as const, reason: 'Future tenant', at: '2026-11-22T00:00:00Z' }] };
    const before = materialsFrom(computeRoutes(net, d), d).find((l) => l.key.startsWith('conduit'))!.baseQty;
    const after = materialsFrom(computeRoutes(net, open), open).find((l) => l.key.startsWith('conduit'))!.baseQty;
    expect(before - after).toBeCloseTo(33.5, 1);
  });

  it('lands a drawn run on the device it reaches, so it no longer floats', () => {
    const items = tiny().items;
    const run = { id: 'w1', detId: null, kind: 'wire', floor: 1, pts: [[20, 10, 9.7], [0, 10, 9.7], [0, 0.5, 9.7]] as [number, number, number][], length: 29.5, page: 1 };
    const [fixed] = connectRuns([run], items);
    expect(fixed.pts[0]).toEqual([20, 10, 1.5]);
    expect(fixed.pts[fixed.pts.length - 1]).toEqual([0, 0, 5]);
    // 29.5 plan feet + 8.2 ft drop at the receptacle + the hop down to the panel.
    expect(fixed.length).toBeGreaterThan(29.5 + 8);
    expect(splitHV(fixed.pts).v).toBeCloseTo(8.2 + 4.7, 1);
  });

  it('flags floating runs, devices on no circuit and doubled-up devices', () => {
    const net = tiny();
    net.runs.push({ id: 'lost', detId: null, kind: 'conduit', floor: 1, pts: [[80, 50, 9.8], [90, 50, 9.8]], length: 10, page: 1, label: 'Conduit run' });
    net.items.push({ id: 'r0b', detId: 'dr', kind: 'receptacle', floor: 1, x: 20.1, y: 10.1, z: 1.5, page: 1, room: 'Office 101' });
    const data = { nodes: [], circuits: [], links: {} };
    const issues = checkModel(net, data, []);
    expect(issues.find((i) => i.kind === 'floating_run')?.refs).toEqual(['lost']);
    expect(issues.filter((i) => i.kind === 'fixture_unconnected')).toHaveLength(2);
    expect(issues.some((i) => i.kind === 'duplicate')).toBe(true);
    expect(blocking(issues).length).toBeGreaterThanOrEqual(3);
    // Accepting an issue with a reason clears it from the blockers; marking the run open turns it into a note.
    const key = issues.find((i) => i.kind === 'floating_run')!.key;
    const after = checkModel(net, { ...data, links: { lost: { circuitId: OPEN, source: 'manual' } } }, []);
    expect(after.find((i) => i.refs.includes('lost'))?.kind).toBe('open_route');
    expect(blocking(issues, { ...data, issues: { [key]: { status: 'accepted', note: 'Spare' } } }).some((i) => i.key === key)).toBe(false);
  });

  it('finds the plan counts that differ from the takeoff, and unused schedule circuits', () => {
    const net = tiny();
    const schedules = [{ panel: 'LP-1', circuits: [{ ckt: 9, desc: 'RECEPT CORRIDOR 100', amps: 20 }] }];
    const doc = distributionFromSchedules(schedules);
    const res = analyze(net, { links: {}, ...doc }, schedules, [{ id: 'dr', name: 'Duplex receptacle', qty: 5, unit: 'EA', status: 'approved' }]);
    expect(res.issues.find((i) => i.kind === 'count_2d_3d')?.detail).toMatch(/5 on the takeoff, 4 placed/);
    expect(res.issues.some((i) => i.kind === 'schedule_unused')).toBe(true);
    expect(res.issues.some((i) => i.kind === 'not_on_schedule')).toBe(true);
  });

  it('runs end to end on the two-story demo building with every device on a circuit and a feeder riser', () => {
    const scene = demoScene();
    const net: Net = { floors: scene.floors, items: scene.items, runs: [] };
    const res = analyze(net, null);
    expect(res.data.nodes.map((n) => n.name).sort()).toEqual(['LP-1', 'LP-2']);
    expect(res.summary.linked).toBe(res.summary.devices);
    const feeder = res.routes.find((r) => r.kind === 'feeder')!;
    expect(feeder).toBeTruthy();
    expect(feeder.vertFt).toBe(13); // 9 ft ceiling + 4 ft plenum between floors
    expect(res.issues.filter((i) => i.level === 'critical')).toHaveLength(0);
    expect(res.lines.some((l) => l.group === 'Fittings')).toBe(true);
    // Every calculated run's length is its horizontal plus vertical parts.
    for (const r of res.routes) expect(r.calcFt).toBeCloseTo(r.horizFt + r.vertFt, 0);
  });

  it('checks the demo building with its drawn runs and panel schedules: the riser feeder reaches both panels', () => {
    const scene = demoScene();
    const net: Net = { floors: scene.floors, items: scene.items, runs: scene.runs };
    const res = analyze(net, null, demoPanelSchedules());
    expect(res.issues.filter((i) => i.kind === 'floating_run')).toHaveLength(0);
    expect(res.issues.filter((i) => i.level === 'critical')).toHaveLength(0);
    expect(res.data.nodes.find((n) => n.name === 'LP-2')?.fedFrom).toBe(res.data.nodes.find((n) => n.name === 'LP-1')?.id);
    // Library 209's receptacles were left off the schedule on purpose, so Breeze suggests a circuit and flags it.
    expect(res.issues.some((i) => i.kind === 'not_on_schedule' && /Library 209/i.test(i.detail))).toBe(true);
  });

  it('checks runs and devices against the building: outside walls, the slab above, doorways and panel space', () => {
    const net: Net = {
      floors: [
        { lvl: 1, name: 'Level 1', elev: 0, ceiling: 9, w: 40, h: 20, walls: [{ a: [30, 0], b: [30, 20], exterior: true }], doors: [{ x: 10, y: 0, w: 3, dir: 'h' }] },
        { lvl: 2, name: 'Level 2', elev: 10, ceiling: 9, w: 40, h: 20 },
      ],
      items: [
        { id: 'p', detId: null, kind: 'panel', floor: 1, x: 2, y: 10, z: 5, page: null, label: 'Panel LP-1' },
        { id: 'r1', detId: null, kind: 'receptacle', floor: 1, x: 3, y: 11, z: 1.5, page: null },
        { id: 'r2', detId: null, kind: 'receptacle', floor: 1, x: 10.5, y: 0.2, z: 1.5, page: null },
        { id: 'f1', detId: null, kind: 'troffer', floor: 1, x: 35, y: 10, z: 9, page: null },
      ],
      runs: [],
    };
    const res = analyze(net, null);
    const kinds = new Set(res.issues.map((i) => i.kind));
    expect(kinds.has('panel_clearance')).toBe(true); // r1 is 1.4 ft from the panel
    expect(kinds.has('blocked_door')).toBe(true); // r2 sits in the door opening
    expect(kinds.has('wall_penetration')).toBe(true); // the fixture is past the outside wall from the panel
    // 9 ft ceiling + 1 ft above it would reach the 10 ft floor above, so runs are lowered to 9.5 ft instead of clashing.
    expect(kinds.has('slab_clash')).toBe(false);
    const hr = res.routes.find((r) => r.kind === 'homerun')!;
    expect(Math.max(...hr.pts.map((p) => p[2]))).toBe(9.5);
    expect(hr.how).toMatch(/under the floor above/);
    // With no room above the ceiling at all, it stays where it is and is flagged for a person.
    const tight = analyze({ ...net, floors: [{ ...net.floors[0], ceiling: 9.6 }, net.floors[1]] }, null);
    expect(tight.issues.some((i) => i.kind === 'slab_clash')).toBe(true);
  });

  it('routes around an outside wall when there is a way past its end, and says so', () => {
    // An outside wall from (20,0) to (20,12) on a 40 x 20 floor: the panel and the fixture are on either side.
    const wall = { a: [20, 0] as [number, number], b: [20, 12] as [number, number], exterior: true };
    const net: Net = {
      floors: [{ lvl: 1, name: 'Level 1', elev: 0, ceiling: 9, w: 40, h: 20, walls: [wall] }],
      items: [
        { id: 'p', detId: null, kind: 'panel', floor: 1, x: 5, y: 5, z: 5, page: null, label: 'Panel LP-1' },
        { id: 'f1', detId: null, kind: 'troffer', floor: 1, x: 35, y: 5, z: 9, page: null },
      ],
      runs: [],
    };
    const res = analyze(net, null);
    const hr = res.routes.find((r) => r.kind === 'homerun')!;
    expect(hr.how).toMatch(/around an outside wall/);
    // Up past the wall's end (12 + 1.5 ft), across, and back: 30 across + 2 x 8.5 = 47 ft.
    expect(hr.horizFt).toBeCloseTo(47, 5);
    expect(res.issues.some((i) => i.kind === 'wall_penetration')).toBe(false);
    // A wall the whole depth of the floor can't be gone around inside it, so the run goes through and is flagged.
    const full = analyze({ ...net, floors: [{ ...net.floors[0], walls: [{ ...wall, b: [20, 20] }] }] }, null);
    expect(full.routes.find((r) => r.kind === 'homerun')!.horizFt).toBe(30);
    expect(full.issues.some((i) => i.kind === 'wall_penetration')).toBe(true);
    // A guessed scale puts walls in the wrong place: no detour.
    const guess = analyze({ ...net, floors: [{ ...net.floors[0], scaleGuess: true }] }, null);
    expect(guess.routes.find((r) => r.kind === 'homerun')!.horizFt).toBe(30);
  });
});
