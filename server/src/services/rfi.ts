// Field questions (RFIs): the crew asks, the office answers, and the answer stays with the job. Same rules as the
// browser mock in src/api/index.ts, from src/api/rfi.ts. Field roles see the questions on their own jobs and can
// ask and close their own; the office answers.
import type { FieldQuestion, Job, Member, Task } from '@shared/types';
import { assertCanAnswer, assertCanClose, cleanAnswer, cleanQuestion, QuestionRuleError } from '@shared/rfi';
import * as repo from '../db/repo';
import { bad, forbidden, notFound } from '../lib/errors';
import { type Ctx, hist, log, next, requireOffice } from './ctx';
import { presentList, presentOne } from './present';
import { storePhotos, type StoredPhoto } from './files';
import { cleanPrefs, isOn } from '@shared/notifications';
import { config } from '../config';
import { htmlEmail, sendMail } from '../lib/mail';
import { pushToMembers } from './push';

const rule = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e) { if (e instanceof QuestionRuleError) throw bad(e.message); throw e; }
};
const out = (ctx: Ctx, q: FieldQuestion) => presentOne(ctx, 'fieldQuestions', q);

/** A field role sees the questions on the jobs they're on, plus anything they asked themselves. */
export async function myJobIds(ctx: Ctx) {
  const jobs = await repo.list<Job>(ctx.c, 'jobs');
  const mine = new Set<string>((await ctx.c.query(
    `select job_id from tasks where assignee_id = $1 or foreman_id = $1 union select job_id from time_entries where member_id = $1`, [ctx.member.id],
  )).rows.map((r) => r.job_id as string));
  return new Set(jobs.filter((j) => j.memberIds.includes(ctx.member.id) || (j.teamId && j.teamId === ctx.member.teamId) || mine.has(j.id)).map((j) => j.id));
}
async function visible(ctx: Ctx, qs: FieldQuestion[]) {
  if (!ctx.field) return qs;
  const ids = await myJobIds(ctx);
  return qs.filter((q) => ids.has(q.jobId) || q.askedById === ctx.member.id);
}

/** Tell the office a question is waiting, or the crew that theirs was answered. */
async function notify(ctx: Ctx, q: FieldQuestion, kind: 'asked' | 'answered') {
  const members = await repo.list<Member>(ctx.c, 'members');
  const job = await repo.find<Job>(ctx.c, 'jobs', q.jobId);
  const where = job ? `${job.number} ${job.name}` : 'a job';
  const to = kind === 'asked'
    ? members.filter((m) => ['Owner', 'Admin', 'Project Manager'].includes(m.role) && m.id !== ctx.member.id)
    : members.filter((m) => m.id === q.askedById && m.id !== ctx.member.id);
  for (const m of to) {
    if (!m.email) continue;
    const prefs = (await ctx.c.query('select prefs from notification_state where member_id = $1', [m.id])).rows[0]?.prefs;
    if (!isOn(cleanPrefs(prefs ?? {}), 'field')) continue;
    const first = m.name.split(' ')[0] || m.name;
    const text = kind === 'asked'
      ? `Hi ${first},\n\n${ctx.actor} asked a question on ${where}${q.blocking ? ' and the crew is held up' : ''}:\n\n${q.question}${q.needBy ? `\n\nNeeded by ${q.needBy}.` : ''}`
      : `Hi ${first},\n\n${ctx.actor} answered your question ${q.number} on ${where}:\n\n${q.answer}`;
    try {
      await sendMail({ to: m.email, subject: kind === 'asked' ? `Question from the field: ${q.number}` : `Your question ${q.number} was answered`, text, html: htmlEmail(text, { label: 'Open the question', url: `${config.appUrl}/questions?q=${q.id}` }) }, ctx.log);
    } catch (e) {
      ctx.log.warn({ err: e }, 'field question email failed');
    }
  }
}

export const fieldQuestions = {
  list: async (ctx: Ctx) => presentList(ctx, 'fieldQuestions', await visible(ctx, await repo.list<FieldQuestion>(ctx.c, 'fieldQuestions'))),
  async get(ctx: Ctx, id: string) {
    const q = await repo.get<FieldQuestion>(ctx.c, 'fieldQuestions', id);
    if (!(await visible(ctx, [q])).length) throw notFound('Question');
    return out(ctx, q);
  },
  /** Anyone on the job can ask, from the web or the phone. */
  async create(ctx: Ctx, data: unknown) {
    const d = await rule(() => cleanQuestion(data));
    const job = await repo.get<Job>(ctx.c, 'jobs', d.jobId);
    if (ctx.field && !(await myJobIds(ctx)).has(job.id)) throw forbidden("You can only ask about jobs you're on");
    if (d.taskId) await repo.get<Task>(ctx.c, 'tasks', d.taskId);
    const photos = await storePhotos(ctx, (data as { photos?: StoredPhoto[] }).photos, [], 'photos');
    const n = await next(ctx, 'rfi');
    const q = await repo.insert(ctx.c, 'fieldQuestions', {
      ...d, number: `RFI-${String(n).padStart(4, '0')}`, askedById: ctx.member.id, photos, status: 'Open', answer: '', answeredBy: '', answeredAt: null,
      history: [hist(ctx, 'Asked')],
    } as unknown as FieldQuestion);
    await log(ctx, `Asked question ${q.number} on ${job.number} ${job.name}${q.blocking ? ' (crew held up)' : ''}`, { type: 'rfi', id: q.id });
    await notify(ctx, q, 'asked');
    return out(ctx, q);
  },
  /** The question itself, the drawing it points at and the need-by date can be corrected by the office or whoever asked. */
  async update(ctx: Ctx, id: string, patch: unknown) {
    const q = await repo.get<FieldQuestion>(ctx.c, 'fieldQuestions', id, { lock: true });
    if (ctx.field && q.askedById !== ctx.member.id) throw forbidden('Only the office or the person who asked can change a question');
    if (q.status === 'Closed') throw bad('This question is closed');
    const d = await rule(() => cleanQuestion({ ...q, ...(patch as object), jobId: q.jobId }));
    Object.assign(q, d);
    q.history = [...q.history, hist(ctx, 'Question edited')];
    return out(ctx, await repo.save(ctx.c, 'fieldQuestions', q));
  },
  /** The office answers. Answering again replaces the answer and is recorded. */
  async answer(ctx: Ctx, id: string, raw: unknown) {
    requireOffice(ctx);
    const q = await repo.get<FieldQuestion>(ctx.c, 'fieldQuestions', id, { lock: true });
    await rule(() => assertCanAnswer(q));
    const answer = await rule(() => cleanAnswer(raw));
    const again = !!q.answer.trim();
    Object.assign(q, { answer, answeredBy: ctx.actor, answeredAt: new Date().toISOString(), status: 'Answered' });
    q.history = [...q.history, hist(ctx, again ? 'Answer changed' : 'Answered')];
    const saved = await repo.save(ctx.c, 'fieldQuestions', q);
    const job = await repo.find<Job>(ctx.c, 'jobs', q.jobId);
    await log(ctx, `${again ? 'Changed the answer to' : 'Answered'} ${q.number}${job ? ` on ${job.number}` : ''}`, { type: 'rfi', id }, ctx.actor, q.askedById);
    await notify(ctx, saved, 'answered');
    if (q.askedById !== ctx.member.id) {
      await pushToMembers(ctx, [q.askedById], `${q.number} answered`, saved.answer, { url: '/questions', questionId: q.id, jobId: q.jobId });
    }
    return out(ctx, saved);
  },
  /** Closed once the crew has what they need. Whoever asked, or the office, closes it. */
  async close(ctx: Ctx, id: string, reopen = false) {
    const q = await repo.get<FieldQuestion>(ctx.c, 'fieldQuestions', id, { lock: true });
    if (ctx.field && q.askedById !== ctx.member.id) throw forbidden('Only the office or the person who asked can close a question');
    if (reopen) {
      if (q.status !== 'Closed') throw bad('This question is already open');
      q.status = q.answer.trim() ? 'Answered' : 'Open';
      q.history = [...q.history, hist(ctx, 'Reopened')];
    } else {
      await rule(() => assertCanClose(q));
      q.status = 'Closed';
      q.history = [...q.history, hist(ctx, 'Closed')];
    }
    const saved = await repo.save(ctx.c, 'fieldQuestions', q);
    await log(ctx, `${reopen ? 'Reopened' : 'Closed'} question ${q.number}`, { type: 'rfi', id });
    return out(ctx, saved);
  },
  async remove(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const q = await repo.get<FieldQuestion>(ctx.c, 'fieldQuestions', id, { lock: true });
    if (q.answer.trim()) throw bad('An answered question is part of the job record and cannot be deleted');
    await repo.remove(ctx.c, 'fieldQuestions', id);
    await log(ctx, `Deleted question ${q.number}`);
    return true;
  },
};
