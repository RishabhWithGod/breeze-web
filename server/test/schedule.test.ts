// Schedule clashes and the words used for schedule history (pure functions shared with the web app).
import { describe, expect, it } from 'vitest';
import { scheduleChanges, scheduleClashes } from '@shared/schedule';
import type { Job, Member, Task } from '@shared/types';

const task = (id: string, jobId: string, assigneeId: string | null, startDate: string, dueDate: string, title = id): Task =>
  ({ id, jobId, title, assigneeId, foremanId: null, startDate, dueDate, status: 'To do', description: '', plannedHours: 8, checklist: [], createdAt: '2026-11-01' }) as Task;
const job = (id: string, startDate: string, endDate: string, memberIds: string[] = [], status: Job['status'] = 'In Progress'): Job =>
  ({ id, number: id.toUpperCase(), name: `${id} site`, startDate, endDate, memberIds, status }) as unknown as Job;
const members: Member[] = [{ id: 'm1', name: 'Sam Rivera' }, { id: 'm2', name: 'Dee Patel' }] as Member[];

describe('schedule clashes', () => {
  it('finds one person on two jobs the same day, and leaves two tasks on one job alone', () => {
    const jobs = [job('j1', '2026-11-01', '2026-12-31', ['m1']), job('j2', '2026-11-01', '2026-12-31', ['m1'])];
    const tasks = [task('t1', 'j1', 'm1', '2026-11-23', '2026-11-25'), task('t2', 'j2', 'm1', '2026-11-24', '2026-11-26'), task('t3', 'j1', 'm1', '2026-11-21', '2026-11-22')];
    const c = scheduleClashes(tasks, jobs, members, '2026-11-20');
    expect(c.filter((x) => x.kind === 'double_booked')).toHaveLength(1);
    expect(c[0].text).toContain('Sam Rivera is on two jobs 2026-11-24 to 2026-11-25');
  });
  it('finds work outside the job dates, crew who are not on the job, and nothing assigned', () => {
    const jobs = [job('j1', '2026-11-01', '2026-11-30', ['m1'])];
    const c = scheduleClashes([task('t1', 'j1', 'm2', '2026-11-25', '2026-12-05'), task('t2', 'j1', null, '2026-11-25', '2026-11-26')], jobs, members, '2026-11-20');
    expect(c.map((x) => x.kind).sort()).toEqual(['not_on_crew', 'outside_job', 'unassigned']);
    expect(c.find((x) => x.kind === 'not_on_crew')!.text).toContain("isn't on j1 site's crew");
  });
  it('flags a live job with nothing scheduled, and skips finished work and completed jobs', () => {
    const jobs = [job('j1', '2026-11-01', '2026-12-31', ['m1']), job('j2', '2026-01-01', '2026-02-01', ['m1'], 'Completed')];
    const done = { ...task('t1', 'j1', 'm1', '2026-11-25', '2026-11-26'), status: 'Done' as Task['status'] };
    const c = scheduleClashes([done], jobs, members, '2026-11-20');
    expect(c.map((x) => `${x.kind}:${x.jobId}`)).toEqual(['job_unscheduled:j1']);
  });
  it('is quiet when the schedule is clean', () => {
    const jobs = [job('j1', '2026-11-01', '2026-12-31', ['m1'])];
    expect(scheduleClashes([task('t1', 'j1', 'm1', '2026-11-23', '2026-11-25')], jobs, members, '2026-11-20')).toEqual([]);
  });
});

describe('schedule history wording', () => {
  const base = { startDate: '2026-11-23', dueDate: '2026-11-25', assigneeId: 'm1', foremanId: null };
  it('names what moved', () => {
    expect(scheduleChanges(base, { ...base, dueDate: '2026-11-27' }, members)).toEqual(['due date moved from 2026-11-25 to 2026-11-27']);
    expect(scheduleChanges(base, { ...base, startDate: '2026-11-24' }, members)).toEqual(['start moved from 2026-11-23 to 2026-11-24']);
    expect(scheduleChanges(base, { ...base, startDate: '2026-11-24', dueDate: '2026-11-26' }, members)).toEqual(['moved from 2026-11-23–2026-11-25 to 2026-11-24–2026-11-26']);
  });
  it('names the new crew, and says nothing when nothing moved', () => {
    expect(scheduleChanges(base, { ...base, assigneeId: 'm2', foremanId: 'm1' }, members)).toEqual(['assigned to Dee Patel (was Sam Rivera)', 'foreman is now Sam Rivera']);
    expect(scheduleChanges(base, { ...base }, members)).toEqual([]);
  });
});
