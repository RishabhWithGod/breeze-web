// Drawings issued to the field: the shared rules (src/api/plans.ts) the web, phones and API all use.
import { describe, expect, it } from 'vitest';
import { addReview, cleanIssue, cleanNote, supersedes, toReview } from '@shared/plans';
import type { FieldPlan } from '@shared/types';

const plan = (id: string, over: Partial<FieldPlan> = {}): FieldPlan => ({
  id, jobId: 'j1', source: 'document', documentId: 'd1', documentVersion: 1, takeoffId: null, title: 'E-101 Power Plan', revision: 'A', note: '', fileName: 'e101.pdf',
  status: 'Current', issuedBy: 'Pat', issuedAt: '2026-11-20T10:00:00Z', supersededBy: null, reviews: [], notes: [], history: [], ...over,
});

describe('issuing drawings to the field', () => {
  it('needs the job, exactly one drawing and a title', () => {
    expect(() => cleanIssue({ jobId: 'j1', title: 'E-101' })).toThrow(/one drawing/);
    expect(() => cleanIssue({ jobId: 'j1', documentId: 'd', takeoffId: 't', title: 'E-101' })).toThrow(/one drawing/);
    expect(() => cleanIssue({ jobId: 'j1', documentId: 'd', title: ' ' })).toThrow(/title/);
    expect(cleanIssue({ jobId: 'j1', takeoffId: 't', documentVersion: 3, title: 'E-101', revision: 'B' })).toMatchObject({ takeoffId: 't', documentVersion: null, revision: 'B' });
  });
  it('replaces the current issue of the same drawing on the same job only', () => {
    const plans = [plan('a'), plan('b', { documentId: 'd2', title: 'E-102' }), plan('c', { jobId: 'j2' }), plan('d', { status: 'Superseded' }), plan('e', { documentId: null, title: 'e-101 power plan' })];
    expect(supersedes(plans, { jobId: 'j1', documentId: 'd1', takeoffId: null, title: 'E-101 Power Plan' }).map((p) => p.id)).toEqual(['a', 'e']);
    expect(supersedes(plans, { jobId: 'j1', documentId: 'd9', takeoffId: null, title: 'New sheet' })).toEqual([]);
  });
  it('counts a person once, refuses replaced drawings, and lists what each person still has to check', () => {
    const r = { memberId: 'm1', name: 'Ray', at: '2026-11-21T08:00:00Z' };
    const once = addReview(plan('a'), r);
    expect(addReview({ ...plan('a'), reviews: once }, r)).toHaveLength(1);
    expect(() => addReview(plan('a', { status: 'Superseded' }), r)).toThrow(/replaced/);
    const plans = [plan('a', { reviews: once }), plan('b'), plan('c', { jobId: 'j2' }), plan('d', { status: 'Withdrawn' })];
    expect(toReview(plans, 'm1', new Set(['j1'])).map((p) => p.id)).toEqual(['b']);
  });
  it('needs a real note and a sensible page', () => {
    expect(() => cleanNote({ text: 'ok' })).toThrow(/note/);
    expect(() => cleanNote({ text: 'Wrong wall', page: 0 })).toThrow(/Page/);
    expect(cleanNote({ text: ' Wrong wall ', page: '2' })).toEqual({ page: 2, text: 'Wrong wall' });
  });
});
