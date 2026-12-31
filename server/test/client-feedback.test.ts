// Client asks: floor and area on hover (room labels read off the sheet text), and fixture maker and model number
// carried from the AI's fixture schedule through to the review line.
import { describe, expect, it } from 'vitest';
import { findRoomLabels, floorWords, nearestRoom, roomName } from '@shared/rooms';
import { toDetections } from '../src/ai/jobs';

describe('room names on a sheet', () => {
  it('reads room words, with or without a number, and skips title block and note text', () => {
    expect(roomName('OFFICE 302')).toBe('Office 302');
    expect(roomName('CONF. RM 214')).toBe('Conference Room 214');
    expect(roomName('OPEN OFFICE')).toBe('Open Office');
    expect(roomName('ELEC.')).toBe('Electrical');
    expect(roomName('FIRST FLOOR PLAN')).toBeNull();
    expect(roomName('PANEL SCHEDULE')).toBeNull();
    expect(roomName('PROVIDE GFCI IN KITCHEN')).toBeNull();
    expect(roomName('E-101')).toBeNull();
  });
  it('joins a room number printed under its name, and finds the nearest label within reach', () => {
    const labels = findRoomLabels([
      { str: 'OFFICE', x: 100, y: 100, size: 8 }, { str: '302', x: 102, y: 112, size: 8 },
      { str: 'CORRIDOR', x: 400, y: 100, size: 8 }, { str: 'GENERAL NOTES', x: 900, y: 50, size: 10 },
    ]);
    expect(labels.map((l) => l.name)).toEqual(['Office 302', 'Corridor']);
    expect(nearestRoom(labels, 120, 110, 200)).toBe('Office 302');
    expect(nearestRoom(labels, 390, 120, 200)).toBe('Corridor');
    expect(nearestRoom(labels, 2000, 2000, 200)).toBeUndefined();
  });
  it('says floors the way people do', () => {
    expect([floorWords(1), floorWords(2), floorWords(3), floorWords(11), floorWords(21), floorWords(0)]).toEqual(['1st floor', '2nd floor', '3rd floor', '11th floor', '21st floor', 'Basement']);
  });
});

describe('fixture model numbers', () => {
  it('keeps the schedule row on the review line, and leaves out what the drawings do not give', () => {
    const [a, b, c] = toDetections({ lines: [
      { symbolId: 'fix_A', name: 'Light fixture type A', kind: 'troffer', aiQty: 12, confidence: 0.95, fixture: { tag: 'A', description: '2X4 LED TROFFER', manufacturer: 'LITHONIA', model: '2BLT4-40L-ADP', page: 7 } },
      { symbolId: 'fix_C', name: 'Light fixture type C', kind: 'exit', aiQty: 3, confidence: 0.95, fixture: { tag: 'C', description: 'EXIT SIGN', manufacturer: null, model: '  ' } },
      { symbolId: 's1', name: 'Duplex receptacle', kind: 'receptacle', aiQty: 20, confidence: 0.95 },
    ] });
    expect(a.fixture).toEqual({ tag: 'A', description: '2X4 LED TROFFER', manufacturer: 'LITHONIA', model: '2BLT4-40L-ADP', page: 7 });
    expect(b.fixture).toEqual({ tag: 'C', description: 'EXIT SIGN', manufacturer: undefined, model: undefined, page: undefined });
    expect(c.fixture).toBeUndefined();
  });
});

describe('travel between job sites', async () => {
  const { travelBetweenJobs, payroll, payrollCsv } = await import('@shared/timeRules');
  const e = (id: string, jobId: string, start: string, end: string, date = '2026-12-14') =>
    ({ id, number: 1, memberId: 'm1', jobId, taskId: null, date, start, end, breakMin: 0, billable: true, description: '', status: 'Approved' as const, source: 'Web' as const, history: [] });
  it('counts the drive between two jobs the same day, not a long gap or the same job', () => {
    const list = [e('a', 'j1', '07:00', '11:00'), e('b', 'j2', '11:40', '15:00'), e('c', 'j2', '15:30', '16:00'), e('d', 'j3', '19:00', '20:00')];
    expect(travelBetweenJobs(list)).toEqual([{ memberId: 'm1', date: '2026-12-14', fromJob: 'j1', toJob: 'j2', minutes: 40 }]);
  });
  it('shows travel on payroll on its own, without adding it to the hours', () => {
    const r = payroll([e('a', 'j1', '07:00', '11:00'), e('b', 'j2', '11:30', '15:30')], [{ id: 'm1', name: 'Tia' }], '2026-12-14', '2026-12-20');
    expect(r.rows[0]).toMatchObject({ total: 8, travel: 0.5, trips: 1 });
    const csv = payrollCsv(r.rows, [{ id: 'j1', number: 'J-1', name: 'One' }, { id: 'j2', number: 'J-2', name: 'Two' }]).split('\n');
    expect(csv[1]).toBe('Tia,2026-12-14,J-1,One,4,4,0,0.5');
    expect(csv[2]).toBe('Tia,2026-12-14,J-2,Two,4,4,0,');
  });
});

describe('learning from signed-off takeoffs', async () => {
  const { aiRecord, answerKey, checkKinds } = await import('@shared/learning');
  const det = (kind: string, aiQty: number, qty: number, status: 'approved' | 'rejected' = 'approved', unit = 'EA') =>
    ({ id: kind + aiQty, name: kind, category: 'Devices' as const, qty, aiQty, unit, confidence: 0.9, pages: [1], status, commodityId: null, color: '#000', kind });
  const tk = (id: string, status: string, dets: ReturnType<typeof det>[]) => ({ id, fileName: `${id}.pdf`, status, detections: dets, approvedAt: '2026-11-20T10:00:00Z' }) as never;
  it('makes an answer key from checked counts, in the shape the accuracy harness reads', () => {
    const t = tk('a', 'Approved', [det('receptacle', 40, 42), det('troffer', 10, 0, 'rejected'), det('conduit', 300, 320, 'approved', 'FT')]);
    expect(answerKey(t)).toEqual({ name: 'a.pdf', note: 'signed off 2026-11-20', counts: { receptacle: 42, troffer: 0 } });
    expect(() => answerKey(tk('b', 'Ready for review', []))).toThrow(/Sign off/);
  });
  it('keeps a record of where the AI was off, and marks those kinds for a check', () => {
    const rec = aiRecord([
      tk('a', 'Approved', [det('receptacle', 40, 40), det('gfci', 4, 6)]),
      tk('b', 'Approved', [det('receptacle', 20, 20), det('gfci', 8, 8)]),
      tk('c', 'Ready for review', [det('receptacle', 1, 100)]),
      tk('d', 'Approved', [det('switch', 0, 5)]), // done by hand: says nothing about the AI
    ]);
    expect(rec).toEqual([
      { kind: 'gfci', takeoffs: 2, ai: 12, final: 14, meanError: 0.167 },
      { kind: 'receptacle', takeoffs: 2, ai: 60, final: 60, meanError: 0 },
    ]);
    expect([...checkKinds(rec).keys()]).toEqual(['gfci']);
  });
});
