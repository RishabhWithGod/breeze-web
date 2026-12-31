import { describe, expect, it } from 'vitest';
import { quickApprovable } from '@shared/calc';
import type { TimeEntry } from '@shared/types';

describe('Breezy quick approve', () => {
  it('skips a timecard whose change request is still waiting, and anything not submitted', () => {
    const t = (id: string, status: string, changeRequest: unknown = null) => ({ id, status, changeRequest }) as unknown as TimeEntry;
    const list = [t('a', 'Submitted'), t('b', 'Submitted', { start: '07:00', end: '15:00', breakMin: 30, jobId: 'j', reason: 'left late', by: 'm', at: '' }), t('c', 'Draft'), t('d', 'Approved')];
    expect(quickApprovable(list).map((x) => x.id)).toEqual(['a']);
  });
});
