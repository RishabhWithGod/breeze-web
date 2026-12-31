import { describe, expect, it } from 'vitest';
import { SEED_COMMODITIES, canaanDetections } from '@shared/seed';
import { bestCommodity, matchToPriceList, type MatchedDetection } from '../src/ai/match';

const list = SEED_COMMODITIES;
const line = (name: string, extra: Partial<MatchedDetection> = {}): MatchedDetection => ({
  id: name, name, category: 'Devices', qty: 1, aiQty: 1, unit: 'EA', confidence: 0.9, pages: [1], status: 'pending', commodityId: null, color: '#000', ...extra,
});

describe('price list matching', () => {
  it('sends a GFCI line to the GFCI receptacle, never the duplex or the breaker', () => {
    expect(bestCommodity({ name: 'GFCI Receptacle', kind: 'gfci', unit: 'EA' }, list)?.id).toBe('c-gfci20');
  });
  it('sends a plain receptacle to the duplex', () => {
    expect(bestCommodity({ name: 'Duplex Receptacle', kind: 'receptacle', unit: 'EA' }, list)?.id).toBe('c-rcp20');
  });
  it('matches a 2x4 troffer to the 2x4 fixture and leaves a 2x2 troffer unmatched', () => {
    expect(bestCommodity({ name: '2x4 LED Troffer', kind: 'troffer', unit: 'EA' }, list)?.id).toBe('c-led24');
    expect(bestCommodity({ name: '2x2 LED Troffer', kind: 'troffer', unit: 'EA' }, list)).toBeNull();
  });
  it('uses the AI hint', () => {
    expect(bestCommodity({ name: 'Symbol A', kind: 'exit', hint: 'exit sign battery backup', unit: 'EA' }, list)?.id).toBe('c-exit');
  });
  it('leaves vague or ambiguous lines unmatched', () => {
    expect(bestCommodity({ name: 'Device', unit: 'EA' }, list)).toBeNull();
    expect(bestCommodity({ name: '20A', unit: 'EA' }, list)).toBeNull();
  });
  it("keeps the estimator's pick (or deliberate blank) on a re-run, and refreshes automatic ones", () => {
    const prev = [
      line('GFCI Receptacle', { kind: 'gfci', commodityId: 'c-rcp20', matchedBy: 'manual' }),
      line('Duplex Receptacle', { kind: 'receptacle', commodityId: null, matchedBy: 'manual' }),
      line('2x4 LED Troffer', { kind: 'troffer', commodityId: 'c-rcp20', matchedBy: 'auto' }),
    ];
    const next = matchToPriceList([line('GFCI Receptacle', { kind: 'gfci' }), line('Duplex Receptacle', { kind: 'receptacle' }), line('2x4 LED Troffer', { kind: 'troffer' })], list, prev);
    expect(next.map((d) => [d.commodityId, d.matchedBy])).toEqual([['c-rcp20', 'manual'], [null, 'manual'], ['c-led24', 'auto']]);
  });
  it('matches every line of the sample takeoff to the item it should', () => {
    const misses = canaanDetections().filter((d) => bestCommodity({ name: d.name, unit: d.unit }, list)?.id !== d.commodityId).map((d) => d.name);
    expect(misses).toEqual([]);
  });
});
