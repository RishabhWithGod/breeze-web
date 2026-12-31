// Failures and what they touched: the shared rules (src/api/failures.ts).
import { describe, expect, it } from 'vitest';
import { cleanPhoneReport, groupFailures, recordPath, recordsOfOp, type Failure } from '@shared/failures';

const f = (id: string, over: Partial<Failure> = {}): Failure => ({ id, source: 'phone', title: 't', error: 'Task not found', at: '2026-11-20T10:00:00Z', by: 'Ray', records: [], ...over });

describe('failures and the records they touched', () => {
  it('reads the records out of each kind of phone change, skipping ids made offline', () => {
    expect(recordsOfOp('time.create', { data: { jobId: 'j1', taskId: 't1', memberId: 'm1' } })).toEqual([{ type: 'job', id: 'j1' }, { type: 'task', id: 't1' }, { type: 'member', id: 'm1' }]);
    expect(recordsOfOp('tmTickets.sign', { id: 'local-tm-abc' })).toEqual([]);
    expect(recordsOfOp('clockIns.start', { memberId: 'm1', jobId: 'j1', taskId: null })).toEqual([{ type: 'member', id: 'm1' }, { type: 'job', id: 'j1' }]);
    expect(recordsOfOp('plans.note', { id: 'p1' })).toEqual([{ type: 'plan', id: 'p1' }]);
    expect(recordsOfOp('something.new', { id: 'x' })).toEqual([]);
  });
  it('checks a phone report', () => {
    expect(() => cleanPhoneReport({})).toThrow(/list/);
    expect(() => cleanPhoneReport({ failures: Array(51).fill({ kind: 'a', error: 'b' }) })).toThrow(/50/);
    expect(() => cleanPhoneReport({ failures: [{ kind: 'tasks.update', error: ' ' }] })).toThrow(/why/);
    const [r] = cleanPhoneReport({ failures: [{ kind: 'tasks.update', error: 'Gone', at: 'nope', payload: { id: 't1' } }] });
    expect(r).toMatchObject({ label: 'tasks.update', records: [{ type: 'task', id: 't1' }] });
    expect(Number.isNaN(Date.parse(r.at))).toBe(false);
  });
  it('groups the same cause together (ids and numbers aside) and lists each record once', () => {
    const groups = groupFailures([
      f('a', { error: 'Task 12 not found', records: [{ type: 'task', id: 't1' }, { type: 'job', id: 'j1' }], at: '2026-11-20T10:00:00Z' }),
      f('b', { error: 'Task 99 not found', records: [{ type: 'task', id: 't2' }, { type: 'job', id: 'j1' }], at: '2026-11-21T10:00:00Z' }),
      f('c', { source: 'drawing', error: 'Task 12 not found', at: '2026-11-19T10:00:00Z' }),
    ]);
    expect(groups.map((g) => [g.source, g.count])).toEqual([['phone', 2], ['drawing', 1]]);
    expect(groups[0].records.map((r) => r.id)).toEqual(['t2', 'j1', 't1']);
    expect([groups[0].first, groups[0].last]).toEqual(['2026-11-20T10:00:00Z', '2026-11-21T10:00:00Z']);
  });
  it('links records that have an office page', () => {
    expect(recordPath({ type: 'takeoff', id: 'x' })).toBe('/takeoffs/x');
    expect(recordPath({ type: 'plan', id: 'x' })).toBeNull();
  });
});
