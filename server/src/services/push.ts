// Phone notifications for managers. Crew alerts (a switch between jobs, an automatic check-out, a check-in off the
// schedule) go to every office member who has the Admin app signed in. The React Native Admin app registers an Expo
// token (sent through Expo's push service); the Flutter Admin app registers a Firebase token (sent through Firebase
// Cloud Messaging, which also reaches iPhones through Apple's service). Firebase tokens are stored as "fcm:<token>".
import { createSign } from 'node:crypto';
import type { CrewAlert } from '@shared/types';
import { config } from '../config';
import { bad } from '../lib/errors';
import { withCompany } from '../db/pool';
import type { Ctx } from './ctx';

/** Office roles that hear about crew moves. Estimators don't run crews. */
const NOTIFY_ROLES = ['Owner', 'Admin', 'Project Manager'];

const EXPO_TOKEN = /^(Exponent|Expo)PushToken\[[\w-]+\]$/;
const FCM_TOKEN = /^[\w:.-]{20,4096}$/;

/** The token as stored, or null when it is not one we can send to. */
export function storedToken(token: string, platform: string): string | null {
  if (EXPO_TOKEN.test(token)) return token;
  if (platform.startsWith('fcm-') && FCM_TOKEN.test(token)) return `fcm:${token}`;
  return null;
}

export const pushTokens = {
  /** Any signed-in phone can register for its own notifications (crew alerts for the office, drawings and
   * answered questions for the field). pushCrewAlert only ever queries office roles, so a field member's token
   * being stored here never puts a crew alert on their phone. */
  async register(ctx: Ctx, data: unknown) {
    const d = (data ?? {}) as { token?: unknown; platform?: unknown };
    const platform = typeof d.platform === 'string' ? d.platform.slice(0, 20) : '';
    const token = storedToken(typeof d.token === 'string' ? d.token.trim() : '', platform);
    if (!token) throw bad('That is not a phone notification token', 'token');
    await ctx.c.query(
      `insert into push_tokens (company_id, token, member_id, platform) values (my_company(), $1, $2, $3)
       on conflict (company_id, token) do update set member_id = excluded.member_id, platform = excluded.platform, updated_at = now()`,
      [token, ctx.member.id, platform],
    );
    return true;
  },
};

type Alert = Pick<CrewAlert, 'id' | 'kind' | 'text' | 'jobId' | 'memberId'>;

export const alertTitle = (kind: CrewAlert['kind']) =>
  kind === 'Switched job' ? 'Crew switched jobs' : kind === 'Left site' ? 'Crew left a site' : kind === 'Arrived' ? 'Crew arrived' : 'Check-in off schedule';

/** One Firebase message (HTTP v1). Data values must be strings. */
export function fcmMessage(token: string, alert: Alert) {
  return {
    message: {
      token,
      notification: { title: alertTitle(alert.kind), body: alert.text },
      data: { url: '/crew', alertId: alert.id, jobId: alert.jobId },
      android: { priority: 'high', notification: { channel_id: 'crew', sound: 'default' } },
      apns: { payload: { aps: { sound: 'default' } } },
    },
  };
}

/** The Firebase service account from FCM_SERVICE_ACCOUNT (the JSON file's contents, or the same in base64). */
export function serviceAccount(raw = config.push.fcmServiceAccount): { project_id: string; client_email: string; private_key: string } | null {
  if (!raw) return null;
  try {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const j = JSON.parse(text);
    return j.project_id && j.client_email && j.private_key ? j : null;
  } catch {
    return null;
  }
}

let cached: { token: string; until: number } | null = null;

/** A short-lived Google access token for sending, from the service account's key. */
async function googleToken(sa: NonNullable<ReturnType<typeof serviceAccount>>): Promise<string> {
  if (cached && cached.until > Date.now() + 60_000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
  });
  if (!res.ok) throw new Error(`Google sign-in for push failed (${res.status})`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  cached = { token: j.access_token, until: Date.now() + j.expires_in * 1000 };
  return j.access_token;
}

/** Sends the alert to managers' phones. Runs after the request; a failure only gets logged. */
export async function pushCrewAlert(ctx: Ctx, alert: Alert) {
  if (!config.push.enabled) return;
  const r = await ctx.c.query(
    `select t.token from push_tokens t join members m on m.id = t.member_id
     where t.company_id = my_company() and m.role = any($1) and m.id <> $2`,
    [NOTIFY_ROLES, alert.memberId],
  );
  const tokens = r.rows.map((x) => x.token as string);
  const expo = tokens.filter((t) => !t.startsWith('fcm:'));
  const fcm = tokens.filter((t) => t.startsWith('fcm:')).map((t) => t.slice(4));
  if (!expo.length && !fcm.length) return;
  const log = ctx.log;
  setImmediate(async () => {
    if (expo.length) {
      try {
        const messages = expo.map((to) => ({ to, sound: 'default', title: alertTitle(alert.kind), body: alert.text, data: { url: '/crew', alertId: alert.id, jobId: alert.jobId }, channelId: 'crew' }));
        const res = await fetch(config.push.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(config.push.accessToken ? { Authorization: `Bearer ${config.push.accessToken}` } : {}) },
          body: JSON.stringify(messages),
        });
        if (!res.ok) log.warn({ status: res.status }, 'crew alert push failed');
      } catch (e) {
        log.warn({ err: e }, 'crew alert push failed');
      }
    }
    const sa = serviceAccount();
    if (fcm.length && sa) {
      try {
        const bearer = await googleToken(sa);
        await Promise.all(fcm.map(async (token) => {
          const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
            body: JSON.stringify(fcmMessage(token, alert)),
          });
          // 404 is a phone that uninstalled the app; remove its stale token so it stops piling up in push_tokens
          // (it signs up again if it comes back). This runs after the request's own transaction has closed, so it
          // opens its own company-scoped connection rather than reusing ctx.c.
          if (!res.ok && res.status !== 404) log.warn({ status: res.status }, 'crew alert push (Firebase) failed');
          if (res.status === 404) {
            await withCompany(ctx.companyId, (c) => c.query('delete from push_tokens where company_id = my_company() and token = $1', [`fcm:${token}`]))
              .catch((e) => log.warn({ err: e }, 'failed to remove stale push token'));
          }
        }));
      } catch (e) {
        log.warn({ err: e }, 'crew alert push (Firebase) failed');
      }
    }
  });
}

/** A plain push to named people (for example the crew on a job when a new drawing is issued). */
export async function pushToMembers(ctx: Ctx, memberIds: string[], title: string, body: string, data: Record<string, unknown>) {
  if (!config.push.enabled || !memberIds.length) return;
  const r = await ctx.c.query('select token from push_tokens where company_id = my_company() and member_id = any($1)', [memberIds]);
  const messages = r.rows.map((x) => ({ to: x.token as string, sound: 'default', title, body, data }));
  if (!messages.length) return;
  const log = ctx.log;
  setImmediate(async () => {
    try {
      const res = await fetch(config.push.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(config.push.accessToken ? { Authorization: `Bearer ${config.push.accessToken}` } : {}) },
        body: JSON.stringify(messages),
      });
      if (!res.ok) log.warn({ status: res.status }, 'push failed');
    } catch (e) {
      log.warn({ err: e }, 'push failed');
    }
  });
}
