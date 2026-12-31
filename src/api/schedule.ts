// Schedule rules shared by the web app, the phone apps and the API: finding clashes before they reach the field
// (one person on two jobs the same day, work outside the job's dates, someone scheduled who isn't on the crew,
// nobody assigned, a job with nothing scheduled) and the words used when a task's dates or crew change.
import type { Job, Member, Task } from './types';

export type ClashKind = 'double_booked' | 'outside_job' | 'not_on_crew' | 'unassigned' | 'job_unscheduled';
export interface Clash { kind: ClashKind; text: string; taskIds: string[]; memberId: string | null; jobId: string | null; from: string }

type T = Pick<Task, 'id' | 'jobId' | 'title' | 'assigneeId' | 'startDate' | 'dueDate' | 'status'>;
type J = Pick<Job, 'id' | 'name' | 'number' | 'startDate' | 'endDate' | 'status' | 'memberIds'>;
type M = Pick<Member, 'id' | 'name'>;

const overlap = (a: T, b: T) => a.startDate <= b.dueDate && b.startDate <= a.dueDate;
const days = (a: T, b: T) => {
  const from = a.startDate > b.startDate ? a.startDate : b.startDate;
  const to = a.dueDate < b.dueDate ? a.dueDate : b.dueDate;
  return from === to ? from : `${from} to ${to}`;
};

/**
 * Every clash in the live schedule, worst first. Done and cancelled work is left alone, and so is anything
 * that finished before `from` (by default everything is checked).
 */
export function scheduleClashes(tasks: T[], jobs: J[], members: M[], from = ''): Clash[] {
  const live = tasks.filter((t) => t.status !== 'Done' && t.dueDate >= from);
  const job = (id: string) => jobs.find((j) => j.id === id);
  const name = (id: string | null) => members.find((m) => m.id === id)?.name ?? 'Someone';
  const out: Clash[] = [];

  // One person on two overlapping tasks. Two tasks on the same job the same day is normal, so only different jobs count.
  const byMember = new Map<string, T[]>();
  for (const t of live) if (t.assigneeId) byMember.set(t.assigneeId, [...(byMember.get(t.assigneeId) ?? []), t]);
  for (const [memberId, list] of byMember) {
    const sorted = [...list].sort((a, b) => a.startDate.localeCompare(b.startDate));
    for (let i = 0; i < sorted.length; i++) for (let k = i + 1; k < sorted.length; k++) {
      const a = sorted[i], b = sorted[k];
      if (a.jobId === b.jobId || !overlap(a, b)) continue;
      out.push({
        kind: 'double_booked', memberId, jobId: a.jobId, taskIds: [a.id, b.id], from: days(a, b),
        text: `${name(memberId)} is on two jobs ${days(a, b).includes('to') ? days(a, b) : `on ${days(a, b)}`}: “${a.title}” (${job(a.jobId)?.name ?? 'a job'}) and “${b.title}” (${job(b.jobId)?.name ?? 'a job'}).`,
      });
    }
  }

  for (const t of live) {
    const j = job(t.jobId);
    if (j && j.startDate && j.endDate && (t.startDate < j.startDate || t.dueDate > j.endDate))
      out.push({ kind: 'outside_job', memberId: t.assigneeId, jobId: j.id, taskIds: [t.id], from: t.startDate, text: `“${t.title}” runs ${t.startDate} to ${t.dueDate}, outside ${j.name} (${j.startDate} to ${j.endDate}).` });
    if (j && t.assigneeId && j.memberIds.length && !j.memberIds.includes(t.assigneeId))
      out.push({ kind: 'not_on_crew', memberId: t.assigneeId, jobId: j.id, taskIds: [t.id], from: t.startDate, text: `${name(t.assigneeId)} is scheduled on “${t.title}” but isn't on ${j.name}'s crew.` });
    if (!t.assigneeId)
      out.push({ kind: 'unassigned', memberId: null, jobId: t.jobId, taskIds: [t.id], from: t.startDate, text: `“${t.title}” (${j?.name ?? 'a job'}) starts ${t.startDate} with nobody assigned.` });
  }

  for (const j of jobs) {
    if (j.status === 'Completed' || (j.endDate && j.endDate < from)) continue;
    if (!live.some((t) => t.jobId === j.id))
      out.push({ kind: 'job_unscheduled', memberId: null, jobId: j.id, taskIds: [], from: j.startDate, text: `${j.number} ${j.name} has no work scheduled.` });
  }

  const order: ClashKind[] = ['double_booked', 'not_on_crew', 'outside_job', 'unassigned', 'job_unscheduled'];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.from.localeCompare(b.from));
}

/** What changed on a task, in the words the schedule history and the crew's notification use. Empty when nothing moved. */
export function scheduleChanges(before: Pick<Task, 'startDate' | 'dueDate' | 'assigneeId' | 'foremanId'>, after: Pick<Task, 'startDate' | 'dueDate' | 'assigneeId' | 'foremanId'>, members: M[]): string[] {
  const name = (id: string | null) => (id ? members.find((m) => m.id === id)?.name ?? 'someone' : 'nobody');
  const out: string[] = [];
  if (before.startDate !== after.startDate || before.dueDate !== after.dueDate) {
    out.push(before.startDate === after.startDate
      ? `due date moved from ${before.dueDate} to ${after.dueDate}`
      : before.dueDate === after.dueDate ? `start moved from ${before.startDate} to ${after.startDate}`
        : `moved from ${before.startDate}–${before.dueDate} to ${after.startDate}–${after.dueDate}`);
  }
  if (before.assigneeId !== after.assigneeId) out.push(`assigned to ${name(after.assigneeId)} (was ${name(before.assigneeId)})`);
  if (before.foremanId !== after.foremanId) out.push(`foreman is now ${name(after.foremanId)}`);
  return out;
}
