import { describe, expect, it } from 'vitest';
import { toAiResult, type ApiExtraction } from '../src/ai/customApi';
import { toDetections } from '../src/ai/jobs';
import { marksFrom } from '../src/services/takeoffs';

const sample: ApiExtraction = {
  document: { total_pages: 3 },
  components: [
    { component_id: 'c1', name: 'Duplex Receptacle', category: 'devices', quantity: { value: 3, unit: 'each' }, confidence: 0.9, source: { page: 2 },
      placement: [
        { page: 2, sheet_number: 'E-201', bounding_box: { x: 0.1, y: 0.2, width: 0.02, height: 0.03 }, position_confidence: 0.95, evidence: 'legend_glyph_match' },
        { page: 2, coordinates: { x: 0.5, y: 0.5 }, evidence: 'vision_unverified' },
        { page: 3, coordinates: { x: null, y: null } },
      ] },
    { component_id: 'c2', name: 'Panel LP-1', category: 'equipment', quantity: { value: null }, placement: [] },
  ],
  cables_and_wires: [{ cable_id: 'w1', name: '#12 THHN', length: { value: 120.4, unit: 'ft' }, route: [{ page: 2, x: 0.1, y: 0.1 }, { page: 2, x: 0.4, y: 0.1 }] }],
};

describe('Custom AI API result -> review lines and PDF marks', () => {
  const result = toAiResult(sample);
  const dets = toDetections(result);
  const { marks, runs, sheets } = marksFrom(dets, [{ sheets: result.sheets as never, items: result.items as never, runs: result.runs as never }]);

  it('makes one review line per component and cable', () => {
    expect(dets.map((d) => [d.name, d.aiQty, d.unit])).toEqual([['Duplex Receptacle', 3, 'EA'], ['Panel LP-1', 0, 'EA'], ['#12 THHN', 121, 'FT']]);
  });

  it('turns every placed symbol into a mark on its line, as fractions of a normalized page', () => {
    expect(marks).toHaveLength(2);
    expect(marks.every((m) => m.detId === dets[0].id && m.page === 2)).toBe(true);
    [0.1, 0.2, 0.12, 0.23].forEach((v, i) => expect(marks[0].box[i]).toBeCloseTo(v, 6));
    expect(marks[0].method).toBe('legend_match');
    expect(marks[0].confidence).toBe(0.95);
    expect(marks[1].method).toBe('plan_look');
    expect(sheets.every((s) => s.normalized === true)).toBe(true);
    expect(sheets.find((s) => s.page === 2)?.sheetNumber).toBe('E-201');
  });

  it('draws a cable route on the line of its wire', () => {
    expect(runs).toHaveLength(1);
    expect(runs[0].detId).toBe(dets[2].id);
    expect(runs[0].path).toEqual([[0.1, 0.1], [0.4, 0.1]]);
  });

  it('survives an empty answer', () => {
    expect(toDetections(toAiResult({}))).toEqual([]);
  });
});

describe('saveRawResponse', () => {
  it('writes the raw answer to the folder and never throws', async () => {
    const { mkdtemp, readdir, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { config } = await import('../src/config');
    const { saveRawResponse } = await import('../src/ai/customApi');
    const dir = await mkdtemp(`${tmpdir()}/resp-`);
    const old = config.ai.responseDir;
    const log = { warn: () => {} } as never;
    try {
      config.ai.responseDir = dir;
      const file = await saveRawResponse({ job_id: 'x', components: [] }, { takeoffId: 't1', apiJobId: 'j1' }, log);
      expect(file).toContain('t1_j1.json');
      expect(JSON.parse(await readFile(file!, 'utf8'))).toEqual({ job_id: 'x', components: [] });
      expect(await readdir(dir)).toHaveLength(1);
      config.ai.responseDir = 'off';
      expect(await saveRawResponse({}, { takeoffId: 't', apiJobId: 'j' }, log)).toBeNull();
    } finally { config.ai.responseDir = old; await rm(dir, { recursive: true, force: true }); }
  });
});
