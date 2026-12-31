// Time rules shared by the web app, the browser-only build and the API: an entry must make sense on its own and must
// not overlap the same person's other time; who approves it (the job's foreman, else the office); change requests on
// time that is already submitted or approved; and the payroll export (regular and overtime hours per person per week).
import type { Job, Member, TimeEntry } from './types';

export class TimeRuleError extends Error {}
const bad = (m: string): never => { throw new TimeRuleError(m); };

const toMin = (hhmm: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm ?? '');
  if (!m || +m[1] > 23 || +m[2] > 59) bad(`"${hhmm}" isn't a time (use HH:MM)`);
  return +m![1] * 60 + +m![2];
};
/** Start and end in minutes from the entry's midnight; an end before the start runs past midnight. */
export function span(e: Pick<TimeEntry, 'start' | 'end'>): [number, number] {
  const a = toMin(e.start);
  let b = toMin(e.end);
  if (b <= a) b += 24 * 60;
  return [a, b];
}
/** Paid minutes: the span less the break. */
export const paidMinutes = (e: Pick<TimeEntry, 'start' | 'end' | 'breakMin'>) => { const [a, b] = span(e); return Math.max(0, b - a - (e.breakMin ?? 0)); };

/** An entry has to make sense on its own: a real date, a span of at most 16 hours, and a break shorter than the shift. */
export function checkEntry(e: Pick<TimeEntry, 'date' | 'start' | 'end' | 'breakMin'>) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date ?? '')) bad('Pick the date');
  if (e.start === e.end) bad('Start and end are the same time');
  const [a, b] = span(e);
  if (b - a > 16 * 60) bad('One entry can be at most 16 hours. Split longer days into two entries.');
  if ((e.breakMin ?? 0) < 0 || (e.breakMin ?? 0) >= b - a) bad('The break is longer than the shift');
}

const dayMs = 86400000;
const abs = (e: Pick<TimeEntry, 'date' | 'start' | 'end'>): [number, number] => { const d = Date.parse(`${e.date}T00:00:00Z`) / 60000; const [a, b] = span(e); return [d + a, d + b]; };
/**
 * The same person's other time that overlaps this entry (rejected time doesn't count). Overnight shifts are compared
 * with the next day's entries too.
 */
export function overlapping<T extends Pick<TimeEntry, 'id' | 'memberId' | 'date' | 'start' | 'end' | 'status'>>(all: T[], e: Pick<TimeEntry, 'memberId' | 'date' | 'start' | 'end'> & { id?: string }): T[] {
  const [a, b] = abs(e);
  const d0 = Date.parse(`${e.date}T00:00:00Z`);
  return all.filter((x) => x.id !== e.id && x.memberId === e.memberId && x.status !== 'Rejected'
    && Math.abs(Date.parse(`${x.date}T00:00:00Z`) - d0) <= dayMs && (() => { const [c, d] = abs(x); return a < d && c < b; })());
}
export function assertNoOverlap(all: Pick<TimeEntry, 'id' | 'memberId' | 'date' | 'start' | 'end' | 'status' | 'number'>[], e: Pick<TimeEntry, 'memberId' | 'date' | 'start' | 'end'> & { id?: string }) {
  const o = overlapping(all, e);
  if (o.length) bad(`This overlaps time entry #${o[0].number} (${o[0].date} ${o[0].start}–${o[0].end}). Change the times, or fix that entry first.`);
}

const OFFICE: Member['role'][] = ['Owner', 'Admin', 'Project Manager'];
/** Who approves a person's time on a job: the job's foremen; if the job has none, the office (owner, admins, PMs). */
export function approversFor(job: Pick<Job, 'memberIds' | 'teamId'>, members: Member[], submitterId?: string): { members: Member[]; office: boolean } {
  const active = members.filter((m) => m.status === 'Active' && m.id !== submitterId);
  const foremen = active.filter((m) => m.role === 'Foreman' && (job.memberIds.includes(m.id) || (!!job.teamId && m.teamId === job.teamId)));
  if (foremen.length) return { members: foremen, office: false };
  return { members: active.filter((m) => OFFICE.includes(m.role)), office: true };
}

/** A worker's request to change time that is already submitted or approved. The office decides; the original stays in history. */
export interface TimeChangeRequest { start: string; end: string; breakMin: number; jobId: string; reason: string; by: string; at: string }
export function cleanChangeRequest(raw: unknown, cur: TimeEntry, by: string): TimeChangeRequest {
  if (!raw || typeof raw !== 'object') bad('Bad change request');
  const x = raw as Record<string, unknown>;
  const reason = typeof x.reason === 'string' ? x.reason.trim().slice(0, 500) : '';
  if (reason.length < 3) bad('Say why the time should change');
  const req: TimeChangeRequest = {
    start: typeof x.start === 'string' ? x.start : cur.start, end: typeof x.end === 'string' ? x.end : cur.end,
    breakMin: typeof x.breakMin === 'number' && Number.isFinite(x.breakMin) ? Math.round(x.breakMin) : cur.breakMin,
    jobId: typeof x.jobId === 'string' && x.jobId ? x.jobId : cur.jobId, reason, by, at: new Date().toISOString(),
  };
  checkEntry({ date: cur.date, ...req });
  if (req.start === cur.start && req.end === cur.end && req.breakMin === cur.breakMin && req.jobId === cur.jobId) bad('Nothing would change');
  return req;
}

/* ------------------------------------------------------------------ payroll */

export interface PayrollRow { memberId: string; name: string; weekOf: string; regular: number; overtime: number; total: number; byJob: Record<string, number>; entries: number;
  /** Drive time between two job sites on the same day, in hours. Shown on its own and not added to the total. */
  travel: number; trips: number }
/** Monday of an ISO date's week. */
export const weekOf = (date: string) => { const d = new Date(`${date}T00:00:00Z`); const k = (d.getUTCDay() + 6) % 7; return new Date(d.getTime() - k * dayMs).toISOString().slice(0, 10); };
const h2 = (m: number) => Math.round((m / 60) * 100) / 100;
/** Longest gap between two jobs in one day that still reads as a drive; a longer one is a break or time off. */
export const TRAVEL_MAX_MIN = 90;
/**
 * Drives between job sites: for each person and day, the gap between leaving one job and starting the next one at a
 * different job, when it is under TRAVEL_MAX_MIN. Worked out from the clocked times, so it is only as good as they are.
 */
export function travelBetweenJobs(entries: Pick<TimeEntry, 'memberId' | 'date' | 'start' | 'end' | 'jobId'>[], maxMin = TRAVEL_MAX_MIN) {
  const by = new Map<string, typeof entries>();
  for (const e of entries) { const k = `${e.memberId}|${e.date}`; by.set(k, [...(by.get(k) ?? []), e]); }
  const out: { memberId: string; date: string; fromJob: string; toJob: string; minutes: number }[] = [];
  for (const list of by.values()) {
    const day = [...list].sort((a, b) => span(a)[0] - span(b)[0]);
    for (let i = 1; i < day.length; i++) {
      const a = day[i - 1], b = day[i];
      const gap = span(b)[0] - span(a)[1];
      if (a.jobId !== b.jobId && gap > 0 && gap <= maxMin) out.push({ memberId: b.memberId, date: b.date, fromJob: a.jobId, toJob: b.jobId, minutes: gap });
    }
  }
  return out;
}

/**
 * Approved time from `from` to `to` (inclusive) per person per week: regular hours up to `otAfter` (40) a week, the
 * rest overtime, and the hours on each job. Only approved time counts; anything else is listed as not ready.
 */
export function payroll(entries: TimeEntry[], members: Pick<Member, 'id' | 'name'>[], from: string, to: string, otAfter = 40) {
  const inRange = entries.filter((e) => e.date >= from && e.date <= to);
  const approved = inRange.filter((e) => e.status === 'Approved').sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  const rows = new Map<string, PayrollRow & { mins: number }>();
  for (const e of approved) {
    const wk = weekOf(e.date);
    const k = `${e.memberId}|${wk}`;
    if (!rows.has(k)) rows.set(k, { memberId: e.memberId, name: members.find((m) => m.id === e.memberId)?.name ?? 'Unknown', weekOf: wk, regular: 0, overtime: 0, total: 0, byJob: {}, entries: 0, mins: 0, travel: 0, trips: 0 });
    const r = rows.get(k)!;
    const m = paidMinutes(e);
    const before = r.mins;
    r.mins += m;
    const reg = Math.max(0, Math.min(m, otAfter * 60 - before));
    r.regular += reg; r.overtime += m - reg;
    r.byJob[e.jobId] = (r.byJob[e.jobId] ?? 0) + m;
    r.entries++;
  }
  for (const d of travelBetweenJobs(approved)) {
    const r = rows.get(`${d.memberId}|${weekOf(d.date)}`);
    if (r) { r.travel += d.minutes; r.trips++; }
  }
  const out: PayrollRow[] = [...rows.values()].map(({ mins, ...r }) => ({ ...r, regular: h2(r.regular), overtime: h2(r.overtime), total: h2(mins), travel: h2(r.travel), byJob: Object.fromEntries(Object.entries(r.byJob).map(([j, m]) => [j, h2(m)])) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.weekOf.localeCompare(b.weekOf));
  const notReady = inRange.filter((e) => e.status === 'Draft' || e.status === 'Submitted');
  return { rows: out, notReady, overlaps: approved.filter((e) => overlapping(approved, e).length > 0) };
}

const csvCell = (v: string | number) => { const s = String(v); return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : s; };
/** The payroll export as CSV: one line per person, week and job, with regular and overtime hours split by share. */
export function payrollCsv(rows: PayrollRow[], jobs: Pick<Job, 'id' | 'number' | 'name'>[]) {
  const head = ['Employee', 'Week of', 'Job number', 'Job', 'Hours', 'Regular hours', 'Overtime hours', 'Travel between jobs (week, not in hours)'];
  const lines = [head.join(',')];
  for (const r of rows) {
    for (const [n, [jid, hrs]] of Object.entries(r.byJob).entries()) {
      const j = jobs.find((x) => x.id === jid);
      const share = r.total ? hrs / r.total : 0;
      lines.push([r.name, r.weekOf, j?.number ?? '', j?.name ?? '', hrs, Math.round(r.regular * share * 100) / 100, Math.round(r.overtime * share * 100) / 100, n === 0 ? r.travel : ''].map(csvCell).join(','));
    }
  }
  return lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ time from a check-in */

/** What the Field App records as the reason when someone signs out while still checked in. It sends no hours with it. */
export const SIGNED_OUT_REASON = 'Signed out of the Field App';
const MAX_ENTRY_MIN = 16 * 60;
/** A moment as a calendar day and clock time in a time zone (the device's own when none is given). */
export function localClock(iso: string | number, tz?: string): { date: string; time: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
/**
 * The hours of a check-in, dated the day it began (the same rule as the Field App's shiftEntry). Over 16 hours almost
 * always means a missed check-out, so it is kept as a draft ending 16 hours in. Null when there is no time to record.
 */
export function checkInHours(at: string, endedAt: string, tz?: string): { date: string; start: string; end: string; draft: boolean; note: string } | null {
  const a = Date.parse(at);
  const worked = Math.round((Date.parse(endedAt) - a) / 60_000);
  const draft = worked > MAX_ENTRY_MIN;
  const from = localClock(a, tz), to = localClock(draft ? a + MAX_ENTRY_MIN * 60_000 : endedAt, tz);
  if (!(worked > 0) || from.time === to.time) return null;
  return { date: from.date, start: from.time, end: to.time, draft, note: draft ? `Check-out came ${Math.round(worked / 60)} h after check-in: fix the end time and submit` : '' };
}
/** Adds minutes to an HH:MM clock time, wrapping past midnight. */
export const addMinutes = (hhmm: string, min: number) => {
  const t = (((toMin(hhmm) + min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
};
