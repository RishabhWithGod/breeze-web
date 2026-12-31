// Drawing revision compare and estimate rules (pure functions shared with the web app).
import { describe, expect, it } from 'vitest';
import { compareTakeoffs } from '@shared/revisions';
import { applyLineOverrides, cleanAdjustments, compareVersions } from '@shared/estimating';
import { estimateTotals, sovFromEstimates } from '@shared/calc';
import type { Commodity, Detection, Estimate, EstimateLine } from '@shared/types';

const com = (id: string, unitCost: number, laborHours: number) => ({ id, name: id, unitCost, laborHours, unit: 'EA', category: 'Devices' }) as unknown as Commodity;
const det = (id: string, name: string, qty: number, commodityId: string | null, status: Detection['status'] = 'approved') =>
  ({ id, name, qty, aiQty: qty, unit: 'EA', category: 'Devices', status, commodityId, confidence: 0.9, pages: [1], color: '#000' }) as unknown as Detection;

describe('drawing revision compare', () => {
  const C = [com('rec', 10, 0.5), com('sw', 5, 0.25), com('fix', 100, 1)];
  const base = { detections: [det('a1', 'Duplex receptacle', 20, 'rec'), det('a2', 'Switch', 10, 'sw'), det('a3', 'Old fixture', 4, 'fix')] };
  const rev = { detections: [det('b1', 'Duplex receptacle', 24, 'rec'), det('b2', 'Switch', 10, 'sw'), det('b3', 'Exit sign', 2, null), det('b4', 'Old fixture', 9, 'fix', 'rejected')] };

  it('finds added, removed and changed items and prices the difference', () => {
    const r = compareTakeoffs(base, rev, C, 80);
    expect(r.added).toBe(1); // exit sign
    expect(r.removed).toBe(1); // the fixture was rejected on the revision, so it no longer counts
    expect(r.changed).toBe(1); // receptacles 20 → 24
    // +4 receptacles ($40, 2 hrs) and −4 fixtures (−$400, −4 hrs); the exit sign has no price.
    expect(r.material).toBeCloseTo(40 - 400, 2);
    expect(r.laborHrs).toBeCloseTo(2 - 4, 2);
    expect(r.cost).toBeCloseTo(-360 + -2 * 80, 2);
  });

  it('points at the estimate lines a change touches', () => {
    const est = { lines: [{ id: 'l1', description: 'Duplex receptacle', commodityId: 'rec', qty: 20, unit: 'EA', unitCost: 10, laborHours: 0.5, section: 'Devices', trace: { source: 'ai', detail: '', detId: 'a1' } }] as EstimateLine[] };
    expect(compareTakeoffs(base, rev, C, 80, est).affectedLines.map((x) => x.line.id)).toEqual(['l1']);
  });
});

describe('estimate rules', () => {
  const line = (id: string, qty: number, trace = true): EstimateLine => ({ id, section: 'Devices', description: `Line ${id}`, commodityId: null, qty, unit: 'EA', unitCost: 10, laborHours: 1, ...(trace ? { trace: { source: 'ai', detail: 'x' } } : {}) });

  it('needs a reason to change a takeoff quantity, and keeps the takeoff number', () => {
    expect(() => applyLineOverrides([line('a', 10)], [line('a', 12)], 'Pat')).toThrow(/Say why/);
    const r = applyLineOverrides([line('a', 10)], [{ ...line('a', 12), override: { from: 1, reason: 'RFI 3', by: 'x', at: 'x' } }], 'Pat');
    expect(r.lines[0].override).toMatchObject({ from: 10, reason: 'RFI 3', by: 'Pat' });
    // Back to the drawing's number clears it.
    expect(applyLineOverrides(r.lines, [{ ...r.lines[0], qty: 10 }], 'Pat').lines[0].override).toBeUndefined();
    // Hand lines change freely; made-up traces are dropped.
    expect(applyLineOverrides([line('h', 1, false)], [line('h', 5, false)], 'Pat').lines[0].qty).toBe(5);
    expect(applyLineOverrides([], [line('n', 5)], 'Pat').lines[0].trace).toBeUndefined();
  });

  it('adds burden, overhead, general conditions and allowances, and the SOV still adds up to the total', () => {
    const e = { lines: [line('a', 10, false)], laborRate: 50, markupPct: 10, taxPct: 0 } as unknown as Estimate;
    const plain = estimateTotals(e);
    expect(plain.cost).toBe(100 + 500);
    const adj = { ...e, adjustments: cleanAdjustments({ burdenPct: 20, overheadPct: 10, generalConditions: 300, allowances: [{ description: 'FA', amount: 200 }] }) };
    const t = estimateTotals(adj);
    expect(t.burden).toBe(100);
    expect(t.direct).toBe(700);
    expect(t.overhead).toBeCloseTo(70, 6);
    expect(t.cost).toBeCloseTo(700 + 70 + 300 + 200, 6);
    expect(t.total).toBeCloseTo(t.cost * 1.1, 6);
    const sov = sovFromEstimates([adj]);
    expect(sov.reduce((s, r) => s + r.scheduledValue, 0)).toBeCloseTo(t.total, 1);
    expect(() => cleanAdjustments({ overheadPct: 500 })).toThrow();
    expect(() => cleanAdjustments({ allowances: [{ amount: 5 }] })).toThrow(/description/);
  });

  it('compares versions line by line', () => {
    const a = { lines: [line('a', 10, false), line('b', 1, false)], laborRate: 50, markupPct: 0, taxPct: 0 };
    const b = { lines: [line('a', 12, false), line('c', 1, false)], laborRate: 50, markupPct: 0, taxPct: 0 };
    const d = compareVersions(a, b);
    expect(d.lines.map((x) => x.kind).sort()).toEqual(['added', 'changed', 'removed']);
    expect(d.delta).toBeCloseTo(2 * 60, 6);
  });
});
