// Two-step sign-in. After the password checks out, a person with it turned on gets a short-lived challenge instead of
// a session, and finishes with a code from their authenticator app, a code sent by email, or a one-time backup code.
import { randomInt } from 'node:crypto';
import QRCode from 'qrcode';
import { pool, withCompany, type Db } from '../db/pool';
import { bad, unauthorized } from '../lib/errors';
import { decrypt, encrypt, sha256, token, verifyPassword } from '../lib/crypto';
import { htmlEmail, sendMail } from '../lib/mail';
import { newSecret, otpauthUrl, verifyTotp } from '../lib/totp';
import { buildAccount, createSession } from './account';
import type { Ctx } from './ctx';

export type TwoFactorMethod = 'totp' | 'email';
export interface TwoFactorStatus { enabled: boolean; method: TwoFactorMethod | null; enabledAt: string | null; backupCodesLeft: number }
/** What the sign-in form gets back when a second step is needed. */
export interface TwoFactorPrompt { twoFactorRequired: true; challenge: string; method: TwoFactorMethod; emailHint: string }

export const CHALLENGE_MINUTES = 10;
export const MAX_ATTEMPTS = 5;
const EMAIL_RESEND_SEC = 30;
const BACKUP_COUNT = 10;
const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i

type Log = Ctx['log'] | { info: (o: object, s: string) => void };

/** "jo•••@abcelectric.com": enough to know which inbox to check. */
export const maskEmail = (email: string) => {
  const [name, domain] = email.split('@');
  return `${name.slice(0, Math.min(2, name.length))}•••@${domain ?? ''}`;
};
const normalize = (code: unknown) => String(code ?? '').toLowerCase().replace(/[\s-]/g, '');
const emailCodeHash = (challengeId: string, code: string) => sha256(`${challengeId}:${code}`);

function backupCodes() {
  const codes = Array.from({ length: BACKUP_COUNT }, () => Array.from({ length: 10 }, () => BACKUP_ALPHABET[randomInt(BACKUP_ALPHABET.length)]).join(''));
  return codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`);
}
async function replaceBackupCodes(c: Db | typeof pool, userId: string) {
  const codes = backupCodes();
  await c.query('delete from two_factor_backup_codes where user_id = $1', [userId]);
  for (const code of codes) await c.query('insert into two_factor_backup_codes (user_id, code_hash) values ($1, $2)', [userId, sha256(normalize(code))]);
  return codes;
}

async function sendEmailCode(challengeId: string, to: string, intro: string, log?: Log) {
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  await pool.query('update two_factor_challenges set email_code_hash = $2, email_sent_at = now() where id = $1', [challengeId, emailCodeHash(challengeId, code)]);
  const text = `${intro}\n\nYour Breeze.Ai verification code is ${code}\n\nIt works for ${CHALLENGE_MINUTES} minutes. If you didn't ask for it, change your password: someone may know it.`;
  await sendMail({ to, subject: `${code} is your Breeze.Ai verification code`, text, html: htmlEmail(text) }, log as never);
}

/* ------------------------------------------------------------------ sign-in */

/** Called by login() once the password is right. Returns null when two-step sign-in is off. */
export async function startLoginChallenge(userId: string, log?: Log): Promise<TwoFactorPrompt | null> {
  const u = (await pool.query('select email, two_factor_method from users where id = $1', [userId])).rows[0];
  if (!u?.two_factor_method) return null;
  await pool.query(`delete from two_factor_challenges where expires_at < now()`);
  const t = token();
  const id = sha256(t);
  await pool.query(`insert into two_factor_challenges (id, user_id, purpose, expires_at) values ($1, $2, 'login', now() + make_interval(mins => $3))`,
    [id, userId, CHALLENGE_MINUTES]);
  if (u.two_factor_method === 'email') await sendEmailCode(id, u.email, 'Someone (hopefully you) is signing in to Breeze.Ai.', log);
  return { twoFactorRequired: true, challenge: t, method: u.two_factor_method, emailHint: maskEmail(u.email) };
}

async function loginChallenge(t: unknown) {
  if (typeof t !== 'string' || !t) throw bad('Your sign-in timed out. Enter your password again.');
  const r = (await pool.query(`select c.*, u.email, u.company_id from two_factor_challenges c join users u on u.id = c.user_id
    where c.id = $1 and c.purpose = 'login' and c.expires_at > now()`, [sha256(t)])).rows[0];
  if (!r) throw bad('Your sign-in timed out. Enter your password again.');
  return r;
}

/** "Email me a code instead": works whichever method the person set up. */
export async function resendLoginEmail(t: unknown, log?: Log) {
  const ch = await loginChallenge(t);
  if (ch.email_sent_at && Date.now() - (ch.email_sent_at as Date).getTime() < EMAIL_RESEND_SEC * 1000) {
    throw bad('We just sent a code. Give it a few seconds to arrive before asking for another.');
  }
  await sendEmailCode(ch.id, ch.email, 'Someone (hopefully you) is signing in to Breeze.Ai.', log);
  return { sent: true, emailHint: maskEmail(ch.email) };
}

/** Checks the second-step code and opens the session. */
export async function verifyLogin(t: unknown, rawCode: unknown, meta: { ua?: string; ip?: string }) {
  const ch = await loginChallenge(t);
  // Count the try before checking it, outside any transaction, so a wrong guess always counts.
  const counted = (await pool.query('update two_factor_challenges set attempts = attempts + 1 where id = $1 and attempts < $2 returning attempts', [ch.id, MAX_ATTEMPTS])).rows[0];
  if (!counted) {
    await pool.query('delete from two_factor_challenges where id = $1', [ch.id]);
    throw bad('Too many tries. Enter your password again to get a new code.');
  }
  const code = normalize(rawCode);
  const userId = ch.user_id as string;
  let ok = false;
  if (/^\d{6}$/.test(code)) {
    if (ch.email_code_hash && ch.email_code_hash === emailCodeHash(ch.id, code)) ok = true;
    if (!ok) {
      const u = (await pool.query('select totp_secret, totp_last_step from users where id = $1 and two_factor_method = $2', [userId, 'totp'])).rows[0];
      if (u?.totp_secret) {
        const step = verifyTotp(decrypt(u.totp_secret), code, u.totp_last_step === null ? null : Number(u.totp_last_step));
        if (step !== null) {
          // Only one sign-in per code: the update fails if another request took this step first.
          ok = !!(await pool.query('update users set totp_last_step = $2 where id = $1 and (totp_last_step is null or totp_last_step < $2)', [userId, step])).rowCount;
        }
      }
    }
  } else if (/^[a-z0-9]{10}$/.test(code)) {
    ok = !!(await pool.query('update two_factor_backup_codes set used_at = now() where user_id = $1 and code_hash = $2 and used_at is null', [userId, sha256(code)])).rowCount;
  }
  if (!ok) {
    const left = MAX_ATTEMPTS - counted.attempts;
    throw bad(left > 0 ? `That code didn't work. Check it and try again (${left} ${left === 1 ? 'try' : 'tries'} left).` : 'That code didn\'t work. Enter your password again to get a new code.', 'code');
  }
  await pool.query('delete from two_factor_challenges where id = $1', [ch.id]);
  return withCompany(ch.company_id, async (c) => {
    const m = (await c.query('select id from members where user_id = $1', [userId])).rows[0];
    if (!m) throw bad('This sign-in is no longer on a team. Ask your admin to invite you again.');
    await c.query(`update members set status = 'Active' where id = $1 and status <> 'Active'`, [m.id]);
    return { token: await createSession(c, userId, meta), account: await buildAccount(c, userId) };
  });
}

/* ------------------------------------------------------------------ settings */

function me(ctx: Ctx) {
  if (!ctx.userId) throw unauthorized();
  return ctx.userId;
}
async function userRow(ctx: Ctx) {
  return (await ctx.c.query('select email, password_hash, two_factor_method, two_factor_enabled_at, totp_pending_secret from users where id = $1', [me(ctx)])).rows[0];
}

export async function status(ctx: Ctx): Promise<TwoFactorStatus> {
  const u = await userRow(ctx);
  const left = (await ctx.c.query('select count(*)::int as n from two_factor_backup_codes where user_id = $1 and used_at is null', [me(ctx)])).rows[0].n as number;
  return { enabled: !!u.two_factor_method, method: u.two_factor_method ?? null, enabledAt: u.two_factor_enabled_at ? (u.two_factor_enabled_at as Date).toISOString() : null, backupCodesLeft: u.two_factor_method ? left : 0 };
}

async function notify(ctx: Ctx, to: string, what: string) {
  const text = `${what}\n\nIf this wasn't you, change your password right away and tell your Breeze administrator.`;
  await sendMail({ to, subject: 'Your Breeze.Ai sign-in settings changed', text, html: htmlEmail(text) }, ctx.log);
}

/** Step 1 of the authenticator app: a new secret to scan. Nothing changes until the first code is confirmed. */
export async function startTotp(ctx: Ctx) {
  const u = await userRow(ctx);
  const secret = newSecret();
  await ctx.c.query('update users set totp_pending_secret = $2 where id = $1', [me(ctx), encrypt(secret)]);
  const uri = otpauthUrl(secret, u.email);
  const qrSvg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { secret: secret.replace(/(.{4})/g, '$1 ').trim(), uri, qrSvg };
}

/** Step 2: the first code from the app turns it on and hands out fresh backup codes. */
export async function confirmTotp(ctx: Ctx, rawCode: unknown) {
  const u = await userRow(ctx);
  if (!u.totp_pending_secret) throw bad('Start again: scan the QR code first.');
  const secret = decrypt(u.totp_pending_secret);
  const step = verifyTotp(secret, normalize(rawCode));
  if (step === null) throw bad("That code didn't match. Make sure your phone's clock is set automatically and try the newest code.", 'code');
  await ctx.c.query(`update users set two_factor_method = 'totp', totp_secret = $2, totp_pending_secret = null, totp_last_step = $3,
    two_factor_enabled_at = coalesce(two_factor_enabled_at, now()) where id = $1`, [me(ctx), encrypt(secret), step]);
  const codes = await replaceBackupCodes(ctx.c, me(ctx));
  await notify(ctx, u.email, 'Two-step sign-in with an authenticator app was turned on for your Breeze.Ai account.');
  return { backupCodes: codes, status: await status(ctx) };
}

/** Email codes, step 1: send a code to the sign-in email to prove the inbox works. */
export async function startEmail(ctx: Ctx) {
  const u = await userRow(ctx);
  const recent = (await pool.query(`select 1 from two_factor_challenges where user_id = $1 and purpose = 'enroll' and email_sent_at > now() - make_interval(secs => $2)`, [me(ctx), EMAIL_RESEND_SEC])).rowCount;
  if (recent) throw bad('We just sent a code. Give it a few seconds to arrive before asking for another.');
  await pool.query(`delete from two_factor_challenges where user_id = $1 and purpose = 'enroll'`, [me(ctx)]);
  const id = sha256(token());
  await pool.query(`insert into two_factor_challenges (id, user_id, purpose, expires_at) values ($1, $2, 'enroll', now() + make_interval(mins => $3))`, [id, me(ctx), CHALLENGE_MINUTES]);
  await sendEmailCode(id, u.email, 'You asked to turn on two-step sign-in with email codes.', ctx.log);
  return { sent: true, emailHint: maskEmail(u.email) };
}

export async function confirmEmail(ctx: Ctx, rawCode: unknown) {
  const u = await userRow(ctx);
  const ch = (await pool.query(`update two_factor_challenges set attempts = attempts + 1 where user_id = $1 and purpose = 'enroll' and expires_at > now() and attempts < $2 returning id, email_code_hash`, [me(ctx), MAX_ATTEMPTS])).rows[0];
  if (!ch) throw bad('That code expired. Send a new one.', 'code');
  if (ch.email_code_hash !== emailCodeHash(ch.id, normalize(rawCode))) throw bad("That code didn't match. Check the newest email and try again.", 'code');
  await pool.query('delete from two_factor_challenges where id = $1', [ch.id]);
  await ctx.c.query(`update users set two_factor_method = 'email', totp_secret = null, totp_pending_secret = null, totp_last_step = null,
    two_factor_enabled_at = coalesce(two_factor_enabled_at, now()) where id = $1`, [me(ctx)]);
  const codes = await replaceBackupCodes(ctx.c, me(ctx));
  await notify(ctx, u.email, 'Two-step sign-in with email codes was turned on for your Breeze.Ai account.');
  return { backupCodes: codes, status: await status(ctx) };
}

async function checkPassword(ctx: Ctx, password: unknown) {
  const u = await userRow(ctx);
  if (!(await verifyPassword(String(password ?? ''), u.password_hash))) throw bad('Password is incorrect', 'password');
  return u;
}

export async function regenerateBackupCodes(ctx: Ctx, password: unknown) {
  const u = await checkPassword(ctx, password);
  if (!u.two_factor_method) throw bad('Turn on two-step sign-in first.');
  return { backupCodes: await replaceBackupCodes(ctx.c, me(ctx)), status: await status(ctx) };
}

export async function disable(ctx: Ctx, password: unknown) {
  const u = await checkPassword(ctx, password);
  await ctx.c.query(`update users set two_factor_method = null, two_factor_enabled_at = null, totp_secret = null, totp_pending_secret = null, totp_last_step = null where id = $1`, [me(ctx)]);
  await ctx.c.query('delete from two_factor_backup_codes where user_id = $1', [me(ctx)]);
  await pool.query('delete from two_factor_challenges where user_id = $1', [me(ctx)]);
  if (u.two_factor_method) await notify(ctx, u.email, 'Two-step sign-in was turned off for your Breeze.Ai account.');
  return status(ctx);
}
