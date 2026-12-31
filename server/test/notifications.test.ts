// The notification center's rules (src/api/notifications.ts), shared by the browser and the API.
import { describe, expect, it } from 'vitest';
import { buildFeed, categoryOf, cleanPrefs, emptyNotificationState, markAllRead, markRead, notificationLink } from '@shared/notifications';
import type { Activity } from '@shared/types';

const act = (id: string, at: string, by = 'Sam', type?: NonNullable<Activity['entity']>['type']): Activity =>
  ({ id, at, by, text: `${id} happened`, ...(type ? { entity: { type, id: `e-${id}` } } : {}) });
const feed = [act('a', '2026-11-17T10:00:00.000Z', 'Sam', 'job'), act('b', '2026-11-17T11:00:00.000Z', 'Me', 'estimate'),
  act('c', '2026-11-17T12:00:00.000Z', 'Lee', 'invoice'), act('d', '2026-11-17T13:00:00.000Z', 'Lee')];

describe('notification feed', () => {
  it('leaves out my own actions, newest first, all unread to start', () => {
    const f = buildFeed(feed, emptyNotificationState(), 'Me');
    expect(f.items.map((x) => x.id)).toEqual(['d', 'c', 'a']);
    expect(f.unread).toBe(3);
    expect(f.items.map((x) => x.category)).toEqual(['other', 'billing', 'jobs']);
  });

  it('marks one read, then everything read', () => {
    let s = markRead(emptyNotificationState(), feed, ['c', 'unknown']);
    expect(s.readIds).toEqual(['c']);
    expect(buildFeed(feed, s, 'Me').unread).toBe(2);
    s = markAllRead(s, feed, '2026-11-17T12:30:00.000Z');
    expect(s.readIds).toEqual([]);
    // "d" is newer than the time given, so marking all read reaches it too.
    expect(s.readThrough).toBe('2026-11-17T13:00:00.000Z');
    expect(buildFeed(feed, s, 'Me').unread).toBe(0);
    const later = [...feed, act('e', '2026-11-17T14:00:00.000Z', 'Lee', 'tm')];
    expect(buildFeed(later, s, 'Me').items.filter((x) => !x.read).map((x) => x.id)).toEqual(['e']);
  });

  it('hides categories that are turned off, from the list and the count', () => {
    const s = { ...emptyNotificationState(), prefs: cleanPrefs({ billing: false, bogus: true, jobs: 'no' }) };
    expect(s.prefs).toEqual({ billing: false });
    const f = buildFeed(feed, s, 'Me');
    expect(f.items.map((x) => x.id)).toEqual(['d', 'a']);
    expect(f.unread).toBe(2);
  });

  it('links each kind of update to its page', () => {
    expect(notificationLink(act('x', '', '', 'payapp'))).toBe('/billing/payapps/e-x');
    expect(notificationLink(act('x', '', '', 'co'))).toBe('/change-orders/e-x');
    expect(notificationLink(act('x', ''))).toBeNull();
    expect(categoryOf(act('x', '', '', 'daily'))).toBe('field');
  });
});
