// Days split across jobs: overtime over the whole day, and where each person stands on the Crew on Site page.
import { describe, expect, it } from 'vitest';
import { daySplits } from '@shared/calc';
import { crewRows } from '@shared/crew';
import type { ClockIn, Job, Member } from '@shared/types';

describe('daySplits', () => {
  it('counts overtime over the day, not entry by entry', () => {
    const e = (id: string, start: string, end: string, status = 'Submitted') => ({ id, memberId: 'm', date: '2026-11-05', start, end, breakMin: 0, status: status as never });
    const s = daySplits([e('b', '11:00', '17:00'), e('a', '07:00', '11:00'), e('x', '18:00', '19:00', 'Rejected')]);
    expect(s.get('a')).toEqual({ total: 240, regular: 240, overtime: 0 });
    expect(s.get('b')).toEqual({ total: 360, regular: 240, overtime: 120 });
    expect(s.get('x')!.overtime).toBe(0);
  });
});

describe('crewRows', () => {
  const now = new Date(); now.setHours(14, 0, 0, 0);
  const at = (h: number) => { const d = new Date(now); d.setHours(h, 0, 0, 0); return d.toISOString(); };
  const job = (id: string): Job => ({ id, name: id, status: 'In Progress', startDate: '2000-01-01', endDate: null, memberIds: ['m'], geofence: { lat: 0, lng: 0, radiusFt: 300 } } as unknown as Job);
  const member = { id: 'm', name: 'Sam', role: 'Foreman', status: 'Active' } as Member;
  const ci = (id: string, jobId: string, from: number, to: number | null, extra: Partial<ClockIn> = {}): ClockIn =>
    ({ id, memberId: 'm', jobId, taskId: null, at: at(from), endedAt: to === null ? null : at(to), location: null, ...extra });

  it('shows someone between jobs as heading to the next one, with time per job', () => {
    const db = { members: [member], jobs: [job('A'), job('B')], tasks: [], timeEntries: [], clockIns: [ci('1', 'A', 7, 12, { nextJobId: 'B', endReason: 'Material run' })] };
    const [r] = crewRows(db, now.getTime());
    expect(r.status).toBe('Heading to job');
    expect(r.heading?.id).toBe('B');
    expect(r.leftJob?.id).toBe('A');
    expect(r.minutesToday).toBe(300);
  });

  it('splits the day per job once they arrive', () => {
    const db = { members: [member], jobs: [job('A'), job('B')], tasks: [], timeEntries: [],
      clockIns: [ci('2', 'B', 12, null, { location: { lat: 0, lng: 0, accuracyFt: 5, distanceFt: 10, inside: true } }), ci('1', 'A', 7, 12, { nextJobId: 'B' })] };
    const [r] = crewRows(db, now.getTime());
    expect(r.status).toBe('On site');
    expect(r.segments.map((s) => s.clockIn.jobId)).toEqual(['A', 'B']);
    expect(r.byJob).toEqual([expect.objectContaining({ jobId: 'A', minutes: 300 }), expect.objectContaining({ jobId: 'B', minutes: 120 })]);
  });
});
