// Handing model checks to a person (src/api/electrical.ts reviewIssue / assignedTo), and the check every save goes through.
import { describe, expect, it } from 'vitest';
import { assignedTo, cleanElectrical, electricalChangeNotes, reviewIssue, type Issue } from '@shared/electrical';
import type { ElectricalData } from '@shared/types';

const base: ElectricalData = { nodes: [], circuits: [], links: {} } as unknown as ElectricalData;
const issue = (key: string) => ({ key, kind: 'unlinked', level: 'critical', title: key, detail: '', refs: [] }) as unknown as Issue;

describe('assigning model checks', () => {
  it('keeps the person through status changes and drops them only when taken back', () => {
    let m = reviewIssue(undefined, 'a', { assignee: 'm1' }, 'Pat', '2026-11-23T10:00:00Z');
    expect(m.a).toMatchObject({ status: 'open', assignee: 'm1', by: 'Pat' });
    m = reviewIssue(m, 'a', { status: 'accepted', note: 'Spare circuit' }, 'Pat', '2026-11-23T11:00:00Z');
    expect(m.a).toMatchObject({ status: 'accepted', note: 'Spare circuit', assignee: 'm1' });
    m = reviewIssue(m, 'a', { status: 'open' }, 'Pat', '2026-11-23T12:00:00Z');
    expect(m.a.note).toBeUndefined();
    m = reviewIssue(m, 'a', { assignee: '' }, 'Pat', '2026-11-23T13:00:00Z');
    expect(m.a.assignee).toBeUndefined();
  });
  it('lists only the open checks handed to that person', () => {
    const data = { ...base, issues: { a: { status: 'open', assignee: 'm1' }, b: { status: 'resolved', assignee: 'm1' }, c: { status: 'open', assignee: 'm2' } } } as ElectricalData;
    expect(assignedTo([issue('a'), issue('b'), issue('c'), issue('d')], data, 'm1').map((i) => i.key)).toEqual(['a']);
  });
  it('survives the save check and shows in the history', () => {
    const next = cleanElectrical({ ...base, issues: { a: { status: 'open', assignee: 'm1', by: 'Pat' } } });
    expect(next.issues?.a.assignee).toBe('m1');
    expect(electricalChangeNotes(base, next)?.text).toMatch(/1 check assigned/);
  });
});
