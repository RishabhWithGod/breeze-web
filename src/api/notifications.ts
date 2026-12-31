// The notification center: each person's view of the company activity feed, with what they've read and which kinds
// of updates they want. Pure functions, shared by the browser mock (index.ts) and the Node API (server/), so both
// count unread the same way.
import type { Activity, ISODateTime } from './types';

export type NotificationCategory = 'takeoffs' | 'estimates' | 'jobs' | 'changeOrders' | 'time' | 'billing' | 'purchasing' | 'field' | 'other';

/** The kinds of update a person can turn on or off, in the order the preferences list shows them. */
export const NOTIFICATION_CATEGORIES: { key: NotificationCategory; label: string; hint: string; office?: boolean }[] = [
  { key: 'takeoffs', label: 'Takeoffs', hint: 'Drawings uploaded, analyzed and signed off', office: true },
  { key: 'estimates', label: 'Estimates', hint: 'Estimates created, sent, won or lost', office: true },
  { key: 'jobs', label: 'Jobs and tasks', hint: 'New jobs, status changes and task updates' },
  { key: 'changeOrders', label: 'Change orders', hint: 'Change orders submitted, approved or rejected', office: true },
  { key: 'time', label: 'Time', hint: 'Time entries submitted, approved or rejected' },
  { key: 'billing', label: 'Billing', hint: 'Invoices and pay applications sent and paid', office: true },
  { key: 'purchasing', label: 'Purchasing', hint: 'Purchase orders, deliveries and supplier bills', office: true },
  { key: 'field', label: 'Field reports', hint: 'Daily reports, T&M tickets, field questions, permits and inspections' },
  { key: 'other', label: 'Everything else', hint: 'Company, team and account changes', office: true },
];

type EntityType = NonNullable<Activity['entity']>['type'];
const BY_ENTITY: Record<EntityType, NotificationCategory> = {
  takeoff: 'takeoffs', estimate: 'estimates', job: 'jobs', task: 'jobs', co: 'changeOrders', time: 'time',
  invoice: 'billing', payapp: 'billing', po: 'purchasing', daily: 'field', tm: 'field', permit: 'field', service: 'field', rfi: 'field',
};
export const categoryOf = (a: Pick<Activity, 'entity'>): NotificationCategory => (a.entity ? BY_ENTITY[a.entity.type] ?? 'other' : 'other');

/** true = show it. A category missing from the saved preferences is on. */
export type NotificationPrefs = Partial<Record<NotificationCategory, boolean>>;
export const isOn = (prefs: NotificationPrefs, c: NotificationCategory) => prefs[c] !== false;

/** What is saved per person. Everything at or before `readThrough` is read, plus the ids in `readIds`. */
export interface NotificationState {
  readThrough: ISODateTime | null;
  readIds: string[];
  prefs: NotificationPrefs;
}
export const emptyNotificationState = (): NotificationState => ({ readThrough: null, readIds: [], prefs: {} });

export interface NotificationItem extends Activity {
  category: NotificationCategory;
  read: boolean;
}
export interface NotificationFeed {
  items: NotificationItem[];
  unread: number;
  prefs: NotificationPrefs;
}

/** Where a notification opens in the web app, or null when it has no page of its own. */
export function notificationLink(a: Pick<Activity, 'entity'>): string | null {
  const e = a.entity;
  if (!e) return null;
  switch (e.type) {
    case 'job': return `/jobs/${e.id}`;
    case 'estimate': return `/estimates/${e.id}`;
    case 'takeoff': return `/takeoffs/${e.id}`;
    case 'co': return `/change-orders/${e.id}`;
    case 'time': return `/time/${e.id}`;
    case 'invoice': return `/billing/${e.id}`;
    case 'payapp': return `/billing/payapps/${e.id}`;
    case 'po': return `/purchasing/${e.id}`;
    case 'tm': return `/tm/${e.id}`;
    case 'service': return `/service/${e.id}`;
    case 'rfi': return `/questions?q=${e.id}`;
    case 'task': return '/tasks';
    case 'daily': case 'permit': return '/field';
    default: return null;
  }
}

export const NOTIFICATION_LIMIT = 50;

/**
 * Builds one person's feed from the activity they're allowed to see: their own actions are left out (they know),
 * categories they turned off are left out, and the rest is marked read or unread.
 */
export function buildFeed(activity: Activity[], state: NotificationState, me: string, limit = NOTIFICATION_LIMIT): NotificationFeed {
  const readIds = new Set(state.readIds);
  const all = activity
    .filter((a) => a.by !== me && isOn(state.prefs, categoryOf(a)))
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((a): NotificationItem => ({ ...a, category: categoryOf(a), read: readIds.has(a.id) || (!!state.readThrough && a.at <= state.readThrough) }));
  return { items: all.slice(0, limit), unread: all.filter((a) => !a.read).length, prefs: state.prefs };
}

/** Marks some notifications read. Ids already covered by `readThrough` aren't kept, so the list stays short. */
export function markRead(state: NotificationState, activity: Activity[], ids: string[]): NotificationState {
  const at = new Map(activity.map((a) => [a.id, a.at]));
  const covered = (id: string) => !!state.readThrough && (at.get(id) ?? '') <= state.readThrough && at.has(id);
  const readIds = [...new Set([...state.readIds, ...ids])].filter((id) => at.has(id) && !covered(id));
  return { ...state, readIds };
}

/** Marks everything up to `now` read (or up to the newest activity, if a clock runs a little ahead). */
export function markAllRead(state: NotificationState, activity: Activity[], now: ISODateTime): NotificationState {
  const newest = activity.reduce((m, a) => (a.at > m ? a.at : m), now);
  return { ...state, readThrough: newest, readIds: [] };
}

/** Keeps only known categories with true/false values. */
export function cleanPrefs(input: unknown): NotificationPrefs {
  const out: NotificationPrefs = {};
  if (!input || typeof input !== 'object') return out;
  for (const c of NOTIFICATION_CATEGORIES) {
    const v = (input as Record<string, unknown>)[c.key];
    if (typeof v === 'boolean') out[c.key] = v;
  }
  return out;
}
