import { describe, expect, it } from 'vitest';
import { STANDARD_CATALOG, findWire, missingFromCatalog, parseWire, splitRun } from '@shared/catalog';
import { SEED_COMMODITIES, STARTER_COMMODITIES, linesFromDetections } from '@shared/seed';
import type { Detection } from '@shared/types';
import { findScales, resolveSheet } from '../../src/pages/takeoffs/pdf/sheetText';

const det = (name: string, qty: number, unit: string, commodityId: string | null): Detection =>
  ({ id: name, name, category: 'Conduit & Fittings', qty, aiQty: qty, unit, confidence: 1, pages: [1], status: 'approved', commodityId, color: '#000' });

describe('standard catalog', () => {
  it('has every wire size solid and stranded where both exist, and EMT, rigid and PVC in every size', () => {
    const names = STANDARD_CATALOG.map((c) => c.name);
    for (const n of ['#12 THHN Stranded', '#12 THHN Solid', '#14 THHN Stranded', '#10 THHN Stranded', '2" EMT Conduit', '2" Rigid Conduit (RMC)', '4" PVC Conduit, Sch 40', '100A/3P Circuit Breaker']) expect(names).toContain(n);
  });
  it('prices #12 THHN Stranded the way the client does', () => {
    const w = STANDARD_CATALOG.find((c) => c.name === '#12 THHN Stranded')!;
    expect(w.unitCost).toBe(0.18);
    expect(w.laborHours).toBe(0.005);
  });
  it('a new workspace has no duplicate names, and adding the catalog skips what is already there', () => {
    const names = STARTER_COMMODITIES.map((c) => c.name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    expect(missingFromCatalog(STARTER_COMMODITIES)).toHaveLength(0);
    expect(missingFromCatalog(SEED_COMMODITIES).length).toBeGreaterThan(100);
  });
});

describe('wire names', () => {
  it('reads size, type and stranding', () => {
    expect(parseWire('#12 THHN Solid')).toEqual({ size: '#12', type: 'THHN', strand: 'Solid' });
    expect(parseWire('250 kcmil THHN Stranded')).toEqual({ size: '250 kcmil', type: 'THHN', strand: 'Stranded' });
    expect(parseWire('#12/2C MC Solid')).toBeNull();
  });
  it('finds a size, preferring the stranding already chosen', () => {
    expect(findWire(STARTER_COMMODITIES, '#12', { size: '#12', type: 'THHN', strand: 'Solid' })?.name).toBe('#12 THHN Solid');
    expect(findWire(STARTER_COMMODITIES, '#2/0')?.name).toBe('#2/0 THHN Stranded');
  });
});

describe('runs priced as conduit and wire', () => {
  it('splits a home run into conduit and conductors', () => {
    expect(splitRun('Home run, 3#12 THHN in 3/4" EMT')).toEqual({ conduit: { name: '3/4" EMT Conduit' }, wire: { size: '#12', count: 3, countGiven: true } });
    expect(splitRun('FEEDER (4) #2/0 THHN IN 2" EMT')?.conduit?.name).toBe('2" EMT Conduit');
    expect(splitRun('#12 THHN Solid')).toBeNull();
    expect(splitRun('3/4" EMT Conduit')).toBeNull();
  });
  it('builds separate estimate lines with their own prices and labor', () => {
    const lines = linesFromDetections([det('Home Run — #12 THHN', 100, 'FT', 'c-w12'), det('FEEDER (4) #2/0 THHN IN 2" EMT', 50, 'FT', null)], STARTER_COMMODITIES);
    expect(lines.map((l) => [l.section, l.description, l.qty])).toEqual([
      ['Conduit & Fittings', '3/4" EMT Conduit', 100],
      ['Wire', '#12 THHN Solid (3 conductors, check count)', 300],
      ['Conduit & Fittings', '2" EMT Conduit', 50],
      ['Wire', '#2/0 THHN Stranded (4 conductors)', 200],
    ]);
    expect(lines.every((l) => l.unitCost > 0 && l.laborHours > 0)).toBe(true);
  });
});

describe('reading the drawing', () => {
  it('finds the plan scale before detail scales', () => {
    expect(findScales('FIRST FLOOR POWER PLAN SCALE: 1/8" = 1\'-0" DETAIL 1/4"=1\'-0"')[0]).toEqual({ label: '1/8" = 1\'-0"', ptsPerFt: 9 });
    expect(findScales('SITE PLAN 1" = 20\'')[0].ptsPerFt).toBeCloseTo(3.6);
    expect(findScales('NOT TO SCALE')).toEqual([]);
  });
  it('jumps by page number or sheet number', () => {
    const names = new Map<number, string | null>([[88, 'E100'], [89, 'E101'], [90, 'EP103']]);
    expect(resolveSheet('90', 113, names)).toBe(90);
    expect(resolveSheet('e-101', 113, names)).toBe(89);
    expect(resolveSheet('EP103', 113, names)).toBe(90);
    expect(resolveSheet('E999', 113, names)).toBeNull();
  });
});
