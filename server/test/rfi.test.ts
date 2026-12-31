// Field question (RFI) rules: what a question and an answer need, when one can close, and how they sort.
import { describe, expect, it } from 'vitest';
import { assertCanAnswer, assertCanClose, cleanAnswer, cleanQuestion, isLate, sortQuestions, waitingDays } from '@shared/rfi';
import type { FieldQuestion } from '@shared/types';

const q = (over: Partial<FieldQuestion> = {}): FieldQuestion => ({
  id: 'q', number: 'RFI-0001', jobId: 'j1', taskId: null, documentId: null, documentName: '', page: null, askedById: 'm1',
  question: 'Which feed do we run to LP-2?', blocking: false, needBy: null, photos: [], status: 'Open', answer: '', answeredBy: '',
  answeredAt: null, createdAt: '2026-11-20T08:00:00.000Z', history: [], ...over,
});

describe('asking', () => {
  it('needs a job and real detail, and keeps the drawing reference', () => {
    expect(() => cleanQuestion({ question: 'Which feed to LP-2, the 100A or the 125A?' })).toThrow(/Pick the job/);
    expect(() => cleanQuestion({ jobId: 'j1', question: 'huh?' })).toThrow(/a bit more detail/);
    expect(() => cleanQuestion({ jobId: 'j1' })).toThrow(/Type your question/);
    expect(cleanQuestion({ jobId: 'j1', question: 'Which feed to LP-2, the 100A or the 125A?', documentName: 'E-101', page: '3', blocking: true, needBy: '2026-12-01' }))
      .toEqual({ jobId: 'j1', taskId: null, documentId: null, documentName: 'E-101', page: 3, question: 'Which feed to LP-2, the 100A or the 125A?', blocking: true, needBy: '2026-12-01' });
  });
  it('refuses a bad page or need-by date', () => {
    expect(() => cleanQuestion({ jobId: 'j1', question: 'Which feed to LP-2, the 100A or the 125A?', page: 0 })).toThrow(/Page must be/);
    expect(() => cleanQuestion({ jobId: 'j1', question: 'Which feed to LP-2, the 100A or the 125A?', needBy: 'next week' })).toThrow(/need-by date/);
  });
});

describe('answering and closing', () => {
  it('needs an answer, and leaves a closed question alone', () => {
    expect(cleanAnswer({ answer: '  Run the 125A feed.  ' })).toBe('Run the 125A feed.');
    expect(() => cleanAnswer({ answer: '' })).toThrow(/Type the answer/);
    expect(() => cleanAnswer({ answer: 'ok' })).toThrow(/real answer/);
    expect(() => assertCanAnswer(q({ status: 'Closed' }))).toThrow(/closed/);
    expect(() => assertCanAnswer(q())).not.toThrow();
  });
  it('closes only once answered', () => {
    expect(() => assertCanClose(q())).toThrow(/Answer the question before closing/);
    expect(() => assertCanClose(q({ status: 'Closed', answer: 'Run 125A' }))).toThrow(/already closed/);
    expect(() => assertCanClose(q({ status: 'Answered', answer: 'Run 125A' }))).not.toThrow();
  });
});

describe('sorting and waiting', () => {
  it('puts held-up crews first, then the earliest need-by, with closed last', () => {
    const list = [
      q({ id: 'closed', status: 'Closed', answer: 'x' }),
      q({ id: 'later', needBy: '2026-12-10' }),
      q({ id: 'answered', status: 'Answered', answer: 'x' }),
      q({ id: 'blocking', blocking: true, needBy: '2026-12-20' }),
      q({ id: 'soon', needBy: '2026-11-25' }),
    ];
    expect(sortQuestions(list).map((x) => x.id)).toEqual(['blocking', 'soon', 'later', 'answered', 'closed']);
  });
  it('counts the days waiting and notices a missed need-by', () => {
    expect(waitingDays(q(), '2026-11-23T08:00:00.000Z')).toBe(3);
    expect(waitingDays(q({ answeredAt: '2026-11-21T08:00:00.000Z' }), '2026-11-30T08:00:00.000Z')).toBe(1);
    expect(isLate(q({ needBy: '2026-11-22' }), '2026-11-23')).toBe(true);
    expect(isLate(q({ needBy: '2026-11-30' }), '2026-11-23')).toBe(false);
    expect(isLate(q({ status: 'Answered', needBy: '2026-11-01' }), '2026-11-23')).toBe(false);
  });
});
