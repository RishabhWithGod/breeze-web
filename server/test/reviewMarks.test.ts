// Hand marks from the takeoff review: the shared rules (src/api/reviewMarks.ts) the server and the offline build use.
import { describe, expect, it } from 'vitest';
import type { Detection, Takeoff } from '@shared/types';
import { absorbHandMarks, applyReviewMarks, carryHandMarks, cleanReviewMarks, reviewMeasureId } from '@shared/reviewMarks';

const line = (p: Partial<Detection>): Detection => ({ id: 'd1', name: 'Duplex receptacle', category: 'Devices', qty: 10, aiQty: 10, unit: 'EA', confidence: 0.9, pages: [1], status: 'pending', commodityId: null, color: '#111', ...p });
const takeoff = (dets: Detection[]): Takeoff => ({ id: 't1', projectId: 'p1', fileName: 'E.pdf', fileSizeMb: 1, pages: 3, status: 'Ready for review', progress: 100, detections: dets, uploadedAt: '2026-11-24T00:00:00Z', measures: [] } as Takeoff);
let n = 0;
const id = () => `id${++n}`;
const AT = '2026-11-24T10:00:00Z';

describe('review hand marks', () => {
  it('checks what the screen sends', () => {
    expect(() => cleanReviewMarks({ op: 'zap' })).toThrow(/Unknown/);
    expect(() => cleanReviewMarks({ op: 'add', page: 0, points: [[1, 1]], detId: 'd1' })).toThrow(/sheet/);
    expect(() => cleanReviewMarks({ op: 'add', page: 1, points: [], detId: 'd1' })).toThrow(/Click/);
    expect(() => cleanReviewMarks({ op: 'add', page: 1, points: [[1, NaN]], detId: 'd1' })).toThrow(/Click/);
    expect(() => cleanReviewMarks({ op: 'add', page: 1, points: [[1, 1]], line: { name: ' ' } })).toThrow(/name/);
    expect(() => cleanReviewMarks({ op: 'remove', detId: 'd1' })).toThrow(/mark/);
    expect(cleanReviewMarks({ op: 'add', page: 2, points: [[1.234, 5.678]], line: { name: ' Exit sign ', category: 'Devices' } }))
      .toEqual({ op: 'add', page: 2, points: [[1.2, 5.7]], adds: true, line: { name: 'Exit sign', category: 'Devices', unit: 'EA', commodityId: null } });
  });

  it('adds a missed device to the count, and taking it off puts the count back', () => {
    const t = takeoff([line({})]);
    const r = applyReviewMarks(t, cleanReviewMarks({ op: 'add', detId: 'd1', page: 2, points: [[100, 200]] }), 'Pat', AT, id);
    expect(r).toMatchObject({ detId: 'd1', qtyChanged: true });
    expect(t.detections[0]).toMatchObject({ qty: 11, aiQty: 10, pages: [1, 2] });
    const m = t.measures!.find((x) => x.id === reviewMeasureId('d1'))!;
    expect(m).toMatchObject({ review: true, kind: 'count', detectionId: 'd1' });
    expect(m.marks[0]).toMatchObject({ page: 2, points: [[100, 200]], adds: true, by: 'Pat' });
    applyReviewMarks(t, { op: 'remove', detId: 'd1', markId: m.marks[0].id }, 'Pat', AT, id);
    expect(t.detections[0].qty).toBe(10);
    expect(t.measures!.length).toBe(0);
  });

  it('places a line without changing its quantity, and a length line never counts', () => {
    const t = takeoff([line({}), line({ id: 'g', name: 'Gripple hanger', unit: 'FT', qty: 0, aiQty: 0, pages: [] })]);
    const a = applyReviewMarks(t, cleanReviewMarks({ op: 'add', detId: 'd1', page: 1, points: [[5, 5]], adds: false }), 'Pat', AT, id);
    expect(a.qtyChanged).toBe(false);
    const b = applyReviewMarks(t, cleanReviewMarks({ op: 'add', detId: 'g', page: 3, points: [[5, 5]] }), 'Pat', AT, id);
    expect(b.qtyChanged).toBe(false);
    expect(t.detections.map((d) => d.qty)).toEqual([10, 0]);
    expect(t.detections[1].pages).toEqual([3]);
  });

  it('makes a new line from the sheet, approved and counted from its first mark', () => {
    const t = takeoff([line({})]);
    const r = applyReviewMarks(t, cleanReviewMarks({ op: 'add', page: 1, points: [[9, 9]], line: { name: 'Panel LP-2', category: 'Equipment' } }), 'Pat', AT, id);
    const d = t.detections.find((x) => x.id === r.detId)!;
    expect(d).toMatchObject({ name: 'Panel LP-2', qty: 1, aiQty: 0, unit: 'EA', status: 'approved', category: 'Equipment', pages: [1] });
    expect(r.text).toMatch(/Added Panel LP-2 from the sheet/);
  });

  it('refuses changes once signed off', () => {
    const t = { ...takeoff([line({})]), status: 'Approved' } as Takeoff;
    expect(() => applyReviewMarks(t, { op: 'add', detId: 'd1', page: 1, points: [[1, 1]], adds: true }, 'Pat', AT, id)).toThrow(/signed off/);
  });

  it('stops counting a hand mark once the AI finds that copy itself', () => {
    const t = takeoff([line({})]);
    applyReviewMarks(t, cleanReviewMarks({ op: 'add', detId: 'd1', page: 2, points: [[100, 200], [500, 500]] }), 'Pat', AT, id);
    expect(t.detections[0].qty).toBe(12);
    // the AI now boxes the first one (on page 2), and something else on page 1 at the second one's spot
    expect(absorbHandMarks(t, 'd1', [{ page: 2, box: [95, 195, 110, 210] }, { page: 1, box: [495, 495, 505, 505] }])).toBe(1);
    expect(t.detections[0].qty).toBe(11);
    expect(t.measures![0].marks.map((k) => k.adds)).toEqual([false, true]);
  });

  it('moves hand marks to the new line after the AI reads the drawing again, so nothing is lost', () => {
    const t = takeoff([line({})]);
    applyReviewMarks(t, cleanReviewMarks({ op: 'add', detId: 'd1', page: 2, points: [[1, 1]] }), 'Pat', AT, id);
    const gone = takeoff([line({ id: 'x', name: 'Exit sign' })]);
    applyReviewMarks(gone, cleanReviewMarks({ op: 'add', detId: 'x', page: 1, points: [[1, 1]], adds: false }), 'Pat', AT, id);
    const prev = [...t.detections, ...gone.detections];
    // the new run finds 12 receptacles under a new id, and no exit signs at all
    const next = { ...t, detections: [line({ id: 'd2', qty: 12, aiQty: 12 })], measures: [...t.measures!, ...gone.measures!] } as Takeoff;
    carryHandMarks(next, prev, id);
    expect(next.detections[0]).toMatchObject({ id: 'd2', qty: 13, pages: [1, 2] });
    expect(next.measures![0]).toMatchObject({ detectionId: 'd2', id: reviewMeasureId('d2') });
    const exit = next.detections.find((d) => d.name === 'Exit sign')!;
    expect(exit).toMatchObject({ qty: 0, aiQty: 0, status: 'approved' });
    expect(next.measures![1].detectionId).toBe(exit.id);
  });
});
