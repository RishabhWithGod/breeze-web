// Failures and what they touched: one place for the office to see every change that didn't go through (a phone change
// the server refused, a drawing the reader couldn't process, a record an accounting sync couldn't send) and the records
// each one involved, so someone can check those records by hand. The rules here are shared by the browser and the server.

export type FailureSource = 'phone' | 'drawing' | 'sync';
export type RecordType = 'job' | 'task' | 'time' | 'member' | 'daily' | 'tm' | 'permit' | 'plan' | 'takeoff' | 'invoice' | 'payapp' | 'payment' | 'bill' | 'clockin' | 'service';
export interface FailureRecord { type: RecordType; id: string; label?: string }
export interface Failure {
  id: string;
  source: FailureSource;
  /** What was being done, in the words the person saw (e.g. "Checked in at Riverside Clinic"). */
  title: string;
  error: string;
  at: string;
  /** Who it happened to (the phone's user), or the system. */
  by: string;
  records: FailureRecord[];
  resolvedAt?: string | null;
  resolvedBy?: string | null;
}
/** Failures with the same cause, and every record they touched between them. */
export interface FailureGroup { key: string; source: FailureSource; error: string; count: number; first: string; last: string; failures: Failure[]; records: FailureRecord[] }

export class FailureRuleError extends Error {}

export const SOURCE_LABEL: Record<FailureSource, string> = { phone: 'Phone change refused', drawing: 'Drawing reading failed', sync: 'Accounting sync failed' };
export const RECORD_LABEL: Record<RecordType, string> = {
  job: 'Job', task: 'Task', time: 'Time entry', member: 'Person', daily: 'Daily report', tm: 'T&M ticket', permit: 'Permit', plan: 'Drawing',
  takeoff: 'Takeoff', invoice: 'Invoice', payapp: 'Pay application', payment: 'Payment', bill: 'Bill', clockin: 'Check-in', service: 'Service call',
};

const str = (v: unknown) => (typeof v === 'string' && v && !v.startsWith('local-') ? v : null);

/** The records one waiting phone change was about, read from what the phone would have sent. Unknown kinds touch nothing
 * we can name, and say so through an empty list rather than a guess. */
export function recordsOfOp(kind: string, payload: unknown): FailureRecord[] {
  const p = (payload ?? {}) as Record<string, any>;
  const d = (p.data ?? {}) as Record<string, any>;
  const out: FailureRecord[] = [];
  const add = (type: RecordType, id: unknown) => { const x = str(id); if (x && !out.some((r) => r.type === type && r.id === x)) out.push({ type, id: x }); };
  switch (kind) {
    case 'jobs.update': add('job', p.id); break;
    case 'tasks.update': add('task', p.id); break;
    case 'time.create': add('job', d.jobId); add('task', d.taskId); add('member', d.memberId); break;
    case 'dailyReports.create': add('job', d.jobId); add('member', d.authorId); break;
    case 'tmTickets.create': add('job', d.jobId); break;
    case 'tmTickets.sign': add('tm', p.id); break;
    case 'clockIns.start': add('member', p.memberId); add('job', p.jobId); add('task', p.taskId); break;
    case 'clockIns.end': add('member', p.memberId); add('job', p.nextJobId); break;
    case 'permits.updateInspection': add('permit', p.id); break;
    case 'plans.review': case 'plans.note': add('plan', p.id); break;
    case 'serviceCalls.update': add('service', p.id); break;
    default: break;
  }
  return out;
}

export interface PhoneFailureIn { kind: string; label: string; error: string; at: string; records: FailureRecord[] }
/** Checks what a phone reports about changes the server refused. At most 50 per report; each needs a reason. */
export function cleanPhoneReport(raw: unknown): PhoneFailureIn[] {
  const list = (raw as { failures?: unknown })?.failures;
  if (!Array.isArray(list) || !list.length) throw new FailureRuleError('Send the failed changes as a list');
  if (list.length > 50) throw new FailureRuleError('Send at most 50 failed changes at a time');
  return list.map((x, i) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const kind = typeof r.kind === 'string' ? r.kind.slice(0, 60) : '';
    const error = typeof r.error === 'string' ? r.error.trim().slice(0, 500) : '';
    if (!kind || !error) throw new FailureRuleError(`Failed change ${i + 1} needs what it was and why it failed`);
    const at = typeof r.at === 'string' && !Number.isNaN(Date.parse(r.at)) ? new Date(r.at).toISOString() : new Date().toISOString();
    return { kind, label: (typeof r.label === 'string' ? r.label : kind).slice(0, 200), error, at, records: recordsOfOp(kind, r.payload) };
  });
}

/** Groups failures by cause (source and the error with ids and numbers taken out), newest first, and lists every record
 * the group touched once. */
export function groupFailures(list: Failure[]): FailureGroup[] {
  const norm = (e: string) => e.toLowerCase().replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const groups = new Map<string, FailureGroup>();
  for (const f of [...list].sort((a, b) => b.at.localeCompare(a.at))) {
    const key = `${f.source}|${norm(f.error)}`;
    const g = groups.get(key) ?? { key, source: f.source, error: f.error, count: 0, first: f.at, last: f.at, failures: [], records: [] };
    g.count++;
    g.failures.push(f);
    if (f.at < g.first) g.first = f.at;
    if (f.at > g.last) g.last = f.at;
    for (const r of f.records) if (!g.records.some((x) => x.type === r.type && x.id === r.id)) g.records.push(r);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.last.localeCompare(a.last));
}

/** Where a record opens in the office app, when it has a page. */
export function recordPath(r: FailureRecord): string | null {
  switch (r.type) {
    case 'job': return `/jobs/${r.id}`;
    case 'takeoff': return `/takeoffs/${r.id}`;
    case 'invoice': return `/billing/${r.id}`;
    case 'payapp': return `/billing/payapps/${r.id}`;
    case 'tm': return `/tm/${r.id}`;
    case 'time': return `/time/${r.id}`;
    case 'service': return `/service/${r.id}`;
    case 'task': return '/tasks';
    case 'member': return '/team';
    default: return null;
  }
}
