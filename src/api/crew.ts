// Where the field crew is during the day, including people who work part of the day at one job and then move to
// another. Pure functions shared by the web app, the server, the Admin app and the Field App.
import type { ClockIn, CrewAlert, CrewAlertKind, Database, Job, Member } from './types';
import { isFieldRole, STALE_CLOCK_IN_HOURS } from './calc';
import { today } from '@/lib/format';

/** Reasons offered when someone leaves one job for another. "Other" asks for a note. */
export const SWITCH_REASONS = ['Called to another job', 'Finished my part here', 'Waiting on other trades', 'Material run', 'Inspection at another site', 'Other'] as const;
/** What an automatic check-out records as the reason. */
export const AUTO_LEFT_REASON = 'Left the job site';
/** After this long "heading to" another job with no check-in there, the person just shows as checked out. */
export const HEADING_HOURS = 3;

/** Where each person stands right now. */
export type CrewStatus = 'On site' | 'Outside fence' | 'No location' | 'Forgot to check out' | 'Heading to job' | 'Checked out' | 'Not checked in' | 'Off today';
export const CREW_TONE: Record<CrewStatus, 'ok' | 'warn' | 'info' | 'danger' | 'gray'> = {
  'On site': 'ok', 'Outside fence': 'warn', 'No location': 'info', 'Forgot to check out': 'danger', 'Heading to job': 'info', 'Checked out': 'gray', 'Not checked in': 'danger', 'Off today': 'gray',
};
const ORDER: CrewStatus[] = ['Forgot to check out', 'Outside fence', 'Not checked in', 'Heading to job', 'No location', 'On site', 'Checked out', 'Off today'];

/** One stretch of the day at one job. */
export interface Segment { clockIn: ClockIn; job: Job | undefined; minutes: number; open: boolean }

export interface CrewRow {
  member: Member;
  status: CrewStatus;
  open: ClockIn | null;
  /** The job they're checked in at, or heading to, or (if neither) the last one today or the one they're expected on. */
  job: Job | undefined;
  since: string | null;
  minutesToday: number;
  /** Today's check-ins in order, one per stretch at a job. */
  segments: Segment[];
  /** Minutes today per job, largest first. */
  byJob: { job: Job | undefined; jobId: string; minutes: number }[];
  /** Set while they're between jobs: the job they said they were going to. */
  heading: Job | undefined;
  /** The job they just left, while heading somewhere else. */
  leftJob: Job | undefined;
  waiting: string[];
}

const startOfDay = (now: number) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
const minutesBetween = (from: number, to: number) => Math.max(0, Math.round((to - from) / 60_000));

/** Today's stretches for one person, oldest first. Time before midnight is left out. */
export function daySegments(db: Pick<Database, 'jobs' | 'clockIns'>, memberId: string, now = Date.now()): Segment[] {
  const dayStart = startOfDay(now);
  return (db.clockIns ?? [])
    .filter((c) => c.memberId === memberId && Date.parse(c.endedAt ?? new Date(now).toISOString()) > dayStart)
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((c) => ({
      clockIn: c, open: !c.endedAt, job: db.jobs.find((j) => j.id === c.jobId),
      minutes: minutesBetween(Math.max(Date.parse(c.at), dayStart), c.endedAt ? Date.parse(c.endedAt) : now),
    }));
}

/** Is this person meant to be on this job today: on its crew while it runs, or with an open task there? */
export function scheduledOn(db: Pick<Database, 'jobs' | 'tasks'>, memberId: string, jobId: string, day = today()) {
  const job = db.jobs.find((j) => j.id === jobId);
  if (!job) return false;
  if (db.tasks.some((t) => t.jobId === jobId && t.assigneeId === memberId && t.status !== 'Done' && t.startDate <= day && t.dueDate >= day)) return true;
  return job.memberIds.includes(memberId) && job.status === 'In Progress' && job.startDate <= day && (!job.endDate || job.endDate >= day);
}

/** Turns the snapshot into one row per field member. */
export function crewRows(db: Pick<Database, 'members' | 'jobs' | 'tasks' | 'timeEntries' | 'clockIns'>, now = Date.now()): CrewRow[] {
  const day = today();
  const crew = db.members.filter((m) => isFieldRole(m.role));
  const activeJobs = db.jobs.filter((j) => (j.status === 'In Progress' || j.status === 'Scheduled') && j.startDate <= day && (!j.endDate || j.endDate >= day));
  return crew.map((member) => {
    const open = (db.clockIns ?? []).find((c) => c.memberId === member.id && !c.endedAt) ?? null;
    const segments = daySegments(db, member.id, now);
    const minutesToday = segments.reduce((a, s) => a + s.minutes, 0);
    const byJobMap = new Map<string, number>();
    for (const s of segments) byJobMap.set(s.clockIn.jobId, (byJobMap.get(s.clockIn.jobId) ?? 0) + s.minutes);
    const byJob = [...byJobMap].map(([jobId, minutes]) => ({ jobId, minutes, job: db.jobs.find((j) => j.id === jobId) })).sort((a, b) => b.minutes - a.minutes);
    // Expected today: a task of theirs runs today, or they're on the crew of a job that's running.
    const task = db.tasks.find((t) => t.assigneeId === member.id && t.status !== 'Done' && t.startDate <= day && t.dueDate >= day);
    const expectedJob = (task && db.jobs.find((j) => j.id === task.jobId)) ?? activeJobs.find((j) => j.memberIds.includes(member.id));
    const last = segments[segments.length - 1]?.clockIn ?? null;
    const heading = !open && last?.nextJobId && last.endedAt && now - Date.parse(last.endedAt) < HEADING_HOURS * 3_600_000
      ? db.jobs.find((j) => j.id === last.nextJobId) : undefined;
    let status: CrewStatus;
    if (open && now - Date.parse(open.at) > STALE_CLOCK_IN_HOURS * 3_600_000) status = 'Forgot to check out';
    else if (open) status = !open.location ? 'No location' : open.location.inside ? 'On site' : 'Outside fence';
    else if (heading) status = 'Heading to job';
    else if (segments.length) status = 'Checked out';
    else if (expectedJob && member.status === 'Active') status = 'Not checked in';
    else status = 'Off today';
    return {
      member, status, open, minutesToday, segments, byJob, heading,
      leftJob: heading ? db.jobs.find((j) => j.id === last?.jobId) : undefined,
      job: heading ?? db.jobs.find((j) => j.id === (open?.jobId ?? last?.jobId)) ?? expectedJob,
      since: open ? open.at : last?.endedAt ?? null,
      waiting: db.timeEntries.filter((t) => t.memberId === member.id && t.status === 'Submitted').map((t) => t.id),
    };
  }).sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.member.name.localeCompare(b.member.name));
}

/* ------------------------------------------------------------------ alerts for managers */

/** What changes about the crew when a check-in opens or closes, worded for a manager. Used by the server and the sample data. */
export interface AlertDraft { kind: CrewAlertKind; jobId: string; fromJobId: string | null; text: string; reason: string | null }

const jobName = (db: Pick<Database, 'jobs'>, id: string | null | undefined) => db.jobs.find((j) => j.id === id)?.name ?? 'another job';

/** A check-in was closed. A switch, or a check-out the phone made on its own, is worth telling the office about. */
export function alertOnEnd(db: Pick<Database, 'jobs'>, member: Pick<Member, 'name'>, c: Pick<ClockIn, 'jobId' | 'endSource' | 'endReason' | 'nextJobId'>): AlertDraft | null {
  const from = jobName(db, c.jobId);
  const why = c.endReason && c.endReason !== AUTO_LEFT_REASON ? c.endReason : null;
  if (c.nextJobId && c.nextJobId !== c.jobId) {
    return { kind: 'Switched job', jobId: c.nextJobId, fromJobId: c.jobId, reason: why, text: `${member.name} left ${from} for ${jobName(db, c.nextJobId)}${why ? `: ${why}` : ''}${c.endSource === 'Auto' ? ' (automatic)' : ''}` };
  }
  if (c.endSource === 'Auto') return { kind: 'Left site', jobId: c.jobId, fromJobId: null, reason: why, text: `${member.name} left ${from} and was checked out automatically` };
  return null;
}

/**
 * A check-in was opened. Worth an alert when it's off the schedule, or when they already worked somewhere else today
 * (so the office sees them arrive at the second job).
 */
export function alertOnStart(
  db: Pick<Database, 'jobs' | 'tasks'>, member: Pick<Member, 'id' | 'name'>, c: Pick<ClockIn, 'jobId' | 'source' | 'reason'>,
  earlierJobToday: string | null, day = today(),
): AlertDraft | null {
  const to = jobName(db, c.jobId);
  const auto = c.source === 'Auto' ? ' (automatic check-in)' : '';
  if (!scheduledOn(db, member.id, c.jobId, day)) {
    return { kind: 'Unscheduled', jobId: c.jobId, fromJobId: earlierJobToday, reason: c.reason ?? null, text: `${member.name} checked in at ${to}, which isn't on their schedule today${c.reason ? `: ${c.reason}` : ''}${auto}` };
  }
  if (earlierJobToday && earlierJobToday !== c.jobId) {
    return { kind: 'Arrived', jobId: c.jobId, fromJobId: earlierJobToday, reason: c.reason ?? null, text: `${member.name} arrived at ${to} from ${jobName(db, earlierJobToday)}${c.reason ? `: ${c.reason}` : ''}${auto}` };
  }
  return null;
}

/** Alerts from today, newest first. */
export const todaysAlerts = (alerts: CrewAlert[] | undefined, now = Date.now()) =>
  (alerts ?? []).filter((a) => Date.parse(a.at) >= startOfDay(now)).sort((a, b) => b.at.localeCompare(a.at));

/** Alerts newer than the last one this person has seen. */
export const unseenAlerts = (alerts: CrewAlert[] | undefined, seenAt: string | null) =>
  (alerts ?? []).filter((a) => !seenAt || a.at > seenAt).sort((a, b) => b.at.localeCompare(a.at));
