// The notification center: each member's view of the activity feed (only what their role may see), what they've
// read, and which kinds of updates they want. The rules live in src/api/notifications.ts, shared with the browser.
import {
  buildFeed, cleanPrefs, emptyNotificationState, markAllRead, markRead, type NotificationFeed, type NotificationState,
} from '@shared/notifications';
import { bad } from '../lib/errors';
import type { Ctx } from './ctx';
import { activityList } from './field';
import { presentList } from './present';

async function loadState(ctx: Ctx): Promise<NotificationState> {
  const r = (await ctx.c.query('select read_through, read_ids, prefs from notification_state where member_id = $1', [ctx.member.id])).rows[0];
  if (!r) return emptyNotificationState();
  return { readThrough: r.read_through ? new Date(r.read_through).toISOString() : null, readIds: r.read_ids ?? [], prefs: cleanPrefs(r.prefs) };
}
async function saveState(ctx: Ctx, s: NotificationState) {
  await ctx.c.query(
    `insert into notification_state (member_id, company_id, read_through, read_ids, prefs, updated_at) values ($1, my_company(), $2, $3, $4, now())
     on conflict (member_id) do update set read_through = excluded.read_through, read_ids = excluded.read_ids, prefs = excluded.prefs, updated_at = now()`,
    [ctx.member.id, s.readThrough, s.readIds, JSON.stringify(s.prefs)],
  );
}
/** The activity this member is allowed to see (field roles get the field-safe subset). */
const visible = async (ctx: Ctx) => presentList(ctx, 'activity', await activityList(ctx));

async function update(ctx: Ctx, change: (s: NotificationState, activity: Awaited<ReturnType<typeof visible>>) => NotificationState): Promise<NotificationFeed> {
  const activity = await visible(ctx);
  const state = change(await loadState(ctx), activity);
  await saveState(ctx, state);
  return buildFeed(activity, state, ctx.actor);
}

export const notifications = {
  async feed(ctx: Ctx): Promise<NotificationFeed> {
    return buildFeed(await visible(ctx), await loadState(ctx), ctx.actor);
  },
  markRead(ctx: Ctx, body: unknown) {
    const ids = (body as { ids?: unknown })?.ids;
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string') || ids.length > 200) throw bad('ids must be a list of notification ids', 'ids');
    return update(ctx, (s, activity) => markRead(s, activity, ids as string[]));
  },
  markAllRead(ctx: Ctx) {
    return update(ctx, (s, activity) => markAllRead(s, activity, new Date().toISOString()));
  },
  setPreferences(ctx: Ctx, body: unknown) {
    const prefs = (body as { prefs?: unknown })?.prefs;
    if (!prefs || typeof prefs !== 'object') throw bad('prefs is required', 'prefs');
    return update(ctx, (s) => ({ ...s, prefs: cleanPrefs(prefs) }));
  },
};
