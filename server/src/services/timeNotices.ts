// Tells crew members when their time is approved or rejected: one notice per person per decision, however many of
// their entries were in the batch. It lands in their notification center, and by email unless they turned time
// updates off.
import type { Member, TimeEntry } from '@shared/types';
import { cleanPrefs, isOn } from '@shared/notifications';
import { config } from '../config';
import * as repo from '../db/repo';
import { htmlEmail, sendMail } from '../lib/mail';
import { type Ctx, log } from './ctx';

const plural = (n: number) => `${n} time entr${n === 1 ? 'y' : 'ies'}`;

export async function notifyTimeDecision(ctx: Ctx, entries: TimeEntry[], status: 'Approved' | 'Rejected', note: string) {
  const byMember = new Map<string, TimeEntry[]>();
  for (const e of entries) byMember.set(e.memberId, [...(byMember.get(e.memberId) ?? []), e]);
  const verb = status === 'Approved' ? 'approved' : 'rejected';
  for (const [memberId, list] of byMember) {
    const m = await repo.find<Member>(ctx.c, 'members', memberId);
    const name = m?.name ?? 'a crew member';
    const nums = list.map((e) => `#${e.number}`).join(', ');
    const what = list.length === 1 ? `time entry #${list[0].number}` : `${plural(list.length)} (${nums})`;
    await log(ctx, `${status} ${what} for ${name}${note ? `: ${note}` : ''}`, { type: 'time', id: list[0].id }, ctx.actor, memberId);
    if (!m?.email || memberId === ctx.member.id) continue;
    const prefs = (await ctx.c.query('select prefs from notification_state where member_id = $1', [memberId])).rows[0]?.prefs;
    if (!isOn(cleanPrefs(prefs ?? {}), 'time')) continue;
    const first = m.name.split(' ')[0] || m.name;
    const text = status === 'Approved'
      ? `Hi ${first},\n\n${ctx.actor} approved your ${what}.`
      : `Hi ${first},\n\n${ctx.actor} sent back your ${what}.${note ? `\n\nNote: ${note}` : ''}\n\nPlease fix it and submit it again.`;
    const url = list.length === 1 ? `${config.appUrl}/time/${list[0].id}` : `${config.appUrl}/time`;
    try {
      await sendMail({ to: m.email, subject: `Your time was ${verb}`, text, html: htmlEmail(text, { label: 'View your time', url }) }, ctx.log);
    } catch (e) {
      ctx.log.warn({ err: e }, 'time notice email failed');
    }
  }
}
