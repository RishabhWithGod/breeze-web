// Field questions (RFIs) shared by the web app, the phone apps and the API: what a question needs before it leaves
// the field, what an answer needs, when a question can be closed, and how questions are sorted and searched.
import type { FieldQuestion, QuestionStatus } from './types';

export class QuestionRuleError extends Error {}
const bad = (m: string): never => { throw new QuestionRuleError(m); };
const str = (v: unknown, max = 4000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export const QUESTION_STATUSES: QuestionStatus[] = ['Open', 'Answered', 'Closed'];

/** A question needs the job it's about and the question itself; the drawing, page, task and need-by date are optional. */
export function cleanQuestion(raw: unknown): Pick<FieldQuestion, 'jobId' | 'taskId' | 'documentId' | 'documentName' | 'page' | 'question' | 'blocking' | 'needBy'> {
  if (!raw || typeof raw !== 'object') bad('Bad question');
  const x = raw as Record<string, unknown>;
  const jobId = str(x.jobId, 100), question = str(x.question, 4000);
  if (!jobId) bad('Pick the job');
  if (!question) bad('Type your question');
  if (question.length < 10) bad('Give a bit more detail so the office can answer it');
  const needBy = str(x.needBy, 10);
  if (needBy && !/^\d{4}-\d{2}-\d{2}$/.test(needBy)) bad('The need-by date looks wrong');
  const page = x.page === null || x.page === undefined || x.page === '' ? null : Math.round(Number(x.page));
  if (page !== null && (!Number.isFinite(page) || page < 1 || page > 2000)) bad('Page must be a number on the drawing');
  return {
    jobId, taskId: str(x.taskId, 100) || null, documentId: str(x.documentId, 100) || null, documentName: str(x.documentName, 300),
    page, question, blocking: x.blocking === true, needBy: needBy || null,
  };
}

/** An answer has to say something, and a question can only be answered once it's open. */
export function cleanAnswer(raw: unknown): string {
  const answer = str((raw as Record<string, unknown>)?.answer ?? raw, 4000);
  if (!answer) bad('Type the answer');
  if (answer.length < 3) bad('Give the crew a real answer');
  return answer;
}
export function assertCanAnswer(q: Pick<FieldQuestion, 'status'>) {
  if (q.status === 'Closed') bad('This question is closed. Reopen it to change the answer.');
}
export function assertCanClose(q: Pick<FieldQuestion, 'status' | 'answer'>) {
  if (q.status === 'Closed') bad('This question is already closed');
  if (!q.answer.trim()) bad('Answer the question before closing it');
}

/** Blocking questions first, then the earliest need-by, then oldest first. Closed questions go last. */
export function sortQuestions<Q extends Pick<FieldQuestion, 'status' | 'blocking' | 'needBy' | 'createdAt'>>(qs: Q[]): Q[] {
  const rank = (q: Q) => (q.status === 'Closed' ? 2 : q.status === 'Answered' ? 1 : 0);
  return [...qs].sort((a, b) => rank(a) - rank(b) || Number(b.blocking) - Number(a.blocking)
    || (a.needBy ?? '9999').localeCompare(b.needBy ?? '9999') || a.createdAt.localeCompare(b.createdAt));
}

/** How many days a question has been waiting, and whether its need-by date has passed. */
export const waitingDays = (q: Pick<FieldQuestion, 'createdAt' | 'answeredAt'>, now = new Date().toISOString()) =>
  Math.max(0, Math.round((Date.parse(q.answeredAt ?? now) - Date.parse(q.createdAt)) / 86_400_000));
export const isLate = (q: Pick<FieldQuestion, 'status' | 'needBy'>, today: string) => q.status === 'Open' && !!q.needBy && q.needBy < today;

/** Search by number, job, who asked, the drawing, the question or the answer. */
export function searchQuestions<Q extends Pick<FieldQuestion, 'number' | 'jobId' | 'askedById' | 'documentName' | 'question' | 'answer'>>(
  qs: Q[], jobs: { id: string; name: string; number: string }[], members: { id: string; name: string }[], q: string,
): Q[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return qs;
  return qs.filter((x) => {
    const job = jobs.find((j) => j.id === x.jobId);
    const hay = [x.number, x.question, x.answer, x.documentName, job?.name, job?.number, members.find((m) => m.id === x.askedById)?.name]
      .filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
