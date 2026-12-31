// Sign-up, sign-in, sessions, invitations, password resets, and the company's Breeze subscription.
import { z } from 'zod';
import type { Account, BillingCycle, Company, Member, PlanKey, Receipt } from '@shared/types';
import { applyPromo, cleanOverrides, FIELD_ACCESS, FIELD_PERMISSIONS, FIELD_ROLES, PLANS, TRIAL_DAYS, roleDefault, subscriptionTotal, subscriptionTotalMix, dominantPlan, totalSeats, type PlanSeats } from '@shared/calc';
import { buildSeed, STARTER_COMMODITIES } from '@shared/seed';
import { addDays, today } from '@/lib/format';
import { opsAlert } from '../lib/opsAlert';
import { config } from '../config';
import { pool, setCompany, tx, withCompany, type Db } from '../db/pool';
import * as repo from '../db/repo';
import { ApiError, bad, forbidden, unauthorized } from '../lib/errors';
import { hashPassword, sha256, token, verifyPassword } from '../lib/crypto';
import { htmlEmail, sendMail } from '../lib/mail';
import { payments } from '../integrations/payments';
import { type Ctx, log, next, requireAdmin } from './ctx';
import { importSeed, wipeCompany } from './seed';
import { startLoginChallenge, type TwoFactorPrompt } from './twoFactor';

/* ------------------------------------------------------------------ account shape */
type Row = Record<string, unknown>;
const companyFrom = (r: Row): Company => ({
  id: r.id as string, name: r.name as string, phone: r.phone as string, email: r.email as string, address: r.address as string,
  city: r.city as string, state: r.state as string, zip: r.zip as string, licenseNo: r.license_no as string,
  defaultLaborRate: r.default_labor_rate as number, defaultMarkupPct: r.default_markup_pct as number, defaultTaxPct: r.default_tax_pct as number,
  permissions: cleanOverrides(r.permissions),
});

export async function buildAccount(c: Db, userId: string): Promise<Account> {
  const u = (await c.query('select id, email from users where id = $1', [userId])).rows[0];
  const co = (await c.query('select * from companies where id = my_company()')).rows[0];
  const m = (await c.query('select name, title from members where user_id = $1', [userId])).rows[0];
  if (!u || !co || !m) throw unauthorized();
  const receipts = (await c.query('select id, number, date, description, amount, card_last4 from receipts where company_id = my_company() order by date desc, number desc')).rows
    .map((r): Receipt => ({ id: r.id, number: r.number, date: r.date, description: r.description, amount: r.amount, cardLast4: r.card_last4 }));
  return {
    user: { id: u.id, name: m.name, email: u.email, title: m.title },
    company: companyFrom(co),
    subscription: {
      plan: co.plan, seats: co.seats,
      ...(co.plan_seats && Object.keys(co.plan_seats).length > 1 ? { planSeats: co.plan_seats as PlanSeats } : {}),
      cycle: co.cycle, status: co.sub_status, startedAt: co.started_at,
      ...(co.trial_ends_at ? { trialEndsAt: co.trial_ends_at } : {}),
      renewsAt: co.renews_at, cardLast4: co.card_last4, cardBrand: co.card_brand, confirmation: co.confirmation,
      ...(co.payment_past_due ? { pastDue: true } : {}),
    },
    receipts,
    termsAcceptedAt: (co.terms_accepted_at as Date).toISOString(),
    termsSigner: co.terms_signer,
    onboardedAt: co.onboarded_at ? (co.onboarded_at as Date).toISOString() : null,
  };
}

/* ------------------------------------------------------------------ sessions */
export const SESSION_COOKIE = 'breeze_session';

export async function createSession(c: Db, userId: string, meta: { ua?: string; ip?: string } = {}) {
  const t = token();
  await c.query(`insert into sessions (id, user_id, expires_at, user_agent, ip) values ($1, $2, now() + make_interval(days => $3), $4, $5)`,
    [sha256(t), userId, config.sessionDays, meta.ua?.slice(0, 300) ?? null, meta.ip ?? null]);
  await c.query('update users set last_login_at = now() where id = $1', [userId]);
  return t;
}

export interface SessionUser { userId: string; companyId: string }
/** Look up a session token. Slides the expiry forward once a day. */
export async function resolveSession(t: string): Promise<SessionUser | null> {
  const r = await pool.query(
    `select s.user_id, u.company_id, s.expires_at from sessions s join users u on u.id = s.user_id where s.id = $1 and s.expires_at > now()`, [sha256(t)]);
  const row = r.rows[0];
  if (!row) return null;
  if ((row.expires_at as Date).getTime() - Date.now() < (config.sessionDays - 1) * 86400_000) {
    await pool.query(`update sessions set expires_at = now() + make_interval(days => $2) where id = $1`, [sha256(t), config.sessionDays]);
  }
  return { userId: row.user_id, companyId: row.company_id };
}
export const destroySession = (t: string) => pool.query('delete from sessions where id = $1', [sha256(t)]);

/* ------------------------------------------------------------------ sign-up */
const str = (max = 200) => z.string().trim().max(max);
/** Mix-and-match: seats split across tiers in one purchase, capped at 25 total across all tiers. */
const PlanSeatsSchema = z.object({
  basic: z.number().int().min(0).max(25).default(0),
  growth: z.number().int().min(0).max(25).default(0),
  platinum: z.number().int().min(0).max(25).default(0),
}).refine((v) => v.basic + v.growth + v.platinum >= 1 && v.basic + v.growth + v.platinum <= 25,
  { message: 'Choose between 1 and 25 total seats across your plans' });

export const SignupSchema = z.object({
  planSeats: PlanSeatsSchema,
  cycle: z.enum(['monthly', 'annual']),
  user: z.object({ name: str().min(1, 'Enter your name'), email: z.string().trim().email('Enter a valid email'), password: z.string().min(8, 'Use at least 8 characters').max(200), title: str().default('') }),
  company: z.object({
    name: str().min(1, 'Enter the company name'), phone: str(50).default(''), email: str().default(''), address: str().default(''), city: str(100).default(''),
    state: str(50).default(''), zip: str(20).default(''), licenseNo: str(100).default(''),
    defaultLaborRate: z.number().min(0).optional(), defaultMarkupPct: z.number().min(0).optional(), defaultTaxPct: z.number().min(0).optional(),
  }),
  termsSigner: str().min(1, 'Type your name to accept the terms'),
  card: z.object({ last4: z.string().regex(/^\d{4}$/), brand: str(30) }).optional(),
  /** Post-launch: a payment provider token (Stripe PaymentMethod id) instead of the demo card fields. */
  paymentToken: z.string().max(200).optional(),
  /** Paid through Stripe's own hosted Checkout page: the session id from the redirect back. Verified against
   *  Stripe before the account is created, so `card`/`paymentToken` above go unused on this path. */
  checkoutSessionId: z.string().max(300).optional(),
  /** A flat-dollar signup discount (see PROMO_CODES in @shared/calc). Re-checked here, not trusted from the client. */
  promoCode: z.string().max(50).optional(),
  sampleData: z.boolean().default(false),
});
export type SignupInput = z.infer<typeof SignupSchema>;

export function parse<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new ApiError(issue.message === 'Required' ? `${issue.path.join('.')} is required` : issue.message, 400, String(issue.path[issue.path.length - 1] ?? ''));
}

const CheckoutRequest = z.object({
  planSeats: PlanSeatsSchema, cycle: z.enum(['monthly', 'annual']),
  promoCode: z.string().max(50).optional(),
});

/** One Stripe Checkout line item per tier in use, so the receipt itemizes the mix instead of showing one
 *  combined number. */
const lineItemsFor = (planSeats: PlanSeats, cycle: BillingCycle) =>
  (Object.keys(planSeats) as PlanKey[])
    .filter((k) => (planSeats[k] ?? 0) > 0)
    .map((k) => ({
      name: PLANS[k].name,
      unitAmount: Math.round(PLANS[k].price * (cycle === 'annual' ? 12 : 1) * 100),
      quantity: planSeats[k] as number,
    }));
/** Same, but recurring (mode=subscription): per-seat price for one billing period, tagged with the PlanKey so the
 *  subscription items created from it can be mapped back to our plans later (customer.subscription.updated). */
const recurringLineItemsFor = (planSeats: PlanSeats, cycle: BillingCycle) =>
  (Object.keys(planSeats) as PlanKey[])
    .filter((k) => (planSeats[k] ?? 0) > 0)
    .map((k) => ({
      name: PLANS[k].name, plan: k,
      unitAmount: Math.round(PLANS[k].price * (cycle === 'annual' ? 12 : 1) * 100),
      quantity: planSeats[k] as number,
      interval: (cycle === 'annual' ? 'year' : 'month') as 'year' | 'month',
    }));

/** A link to Stripe's own hosted Checkout page for the signup wizard's "pay now" step, instead of collecting a
 *  card on our page. The wizard's draft (account/company/terms) stays in the browser; `register` verifies the
 *  session and finishes creating the account once Stripe sends the buyer back. */
export async function createSignupCheckout(raw: unknown) {
  const input = parse(CheckoutRequest, raw);
  return payments.createCheckoutSession({
    lineItems: lineItemsFor(input.planSeats, input.cycle),
    successUrl: `${config.appUrl}/signup?checkout=done&session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${config.appUrl}/signup?checkout=canceled`,
  });
}

export const emailAvailable = async (email: string) =>
  !(await pool.query('select 1 from users where lower(email) = lower($1)', [email.trim()])).rowCount;

const confirmationCode = () => 'BRZ-' + token(6).replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase() + '-' + token(6).replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase();
const planLine = (plan: PlanKey, seats: number, cycle: BillingCycle) => `${PLANS[plan].name} · ${seats} seats · ${cycle === 'annual' ? 'Annual' : 'Monthly'}`;
/** Same as planLine but for a mix-and-match signup: one segment per tier in use. */
const planLineMix = (planSeats: PlanSeats, cycle: BillingCycle) =>
  (Object.keys(planSeats) as PlanKey[]).filter((k) => (planSeats[k] ?? 0) > 0).map((k) => `${PLANS[k].name} ×${planSeats[k]}`).join(', ')
  + ` · ${cycle === 'annual' ? 'Annual' : 'Monthly'}`;

export async function register(raw: unknown, meta: { ua?: string; ip?: string }) {
  const input = parse(SignupSchema, raw);
  // No more no-card trial signups: every new workspace pays up front. Leaves existing trialing
  // companies (sub_status = 'trialing' rows already in the DB) and activate() untouched.
  if (!input.checkoutSessionId && !input.card && !input.sampleData) throw bad('Add a payment method to create a workspace');
  const email = input.user.email.toLowerCase();
  if (!(await emailAvailable(email))) throw bad('An account with this email already exists. Sign in instead.', 'email');
  const companyId = crypto.randomUUID();
  const plan = dominantPlan(input.planSeats);
  const seats = totalSeats(input.planSeats);
  const expectedAmount = applyPromo(subscriptionTotalMix(input.planSeats, input.cycle), input.promoCode);
  // Paid on Stripe's own Checkout page: confirm it really went through, for this amount, before the account exists.
  let card = input.card;
  let charged: { amount: number; providerId: string | null } | null = null;
  if (input.checkoutSessionId) {
    const paid = await payments.verifyCheckoutSession(input.checkoutSessionId);
    if (Math.abs(paid.amount - expectedAmount) > 0.01) throw bad('The amount paid does not match this plan');
    card = { last4: paid.last4, brand: paid.brand };
    charged = { amount: paid.amount, providerId: paid.providerId };
  } else if (input.card) {
    charged = await payments.charge({ companyId, amount: expectedAmount, description: planLineMix(input.planSeats, input.cycle), card: input.card, token: input.paymentToken });
  }
  return tx(async (c) => {
    await setCompany(c, companyId);
    const t = today();
    await c.query(
      `insert into companies (id, name, phone, email, address, city, state, zip, license_no, default_labor_rate, default_markup_pct, default_tax_pct,
         plan, seats, plan_seats, cycle, sub_status, started_at, trial_ends_at, renews_at, card_last4, card_brand, confirmation, terms_signer, terms_accepted_at, onboarded_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23,$24, now(), case when $25::boolean then now() end)`,
      [companyId, input.company.name, input.company.phone, input.company.email, input.company.address, input.company.city, input.company.state, input.company.zip,
        input.company.licenseNo, input.company.defaultLaborRate ?? 50, input.company.defaultMarkupPct ?? 25, input.company.defaultTaxPct ?? 0,
        plan, seats, JSON.stringify(input.planSeats), input.cycle, card ? 'active' : 'trialing', t, card ? null : addDays(t, TRIAL_DAYS),
        card ? addDays(t, input.cycle === 'annual' ? 365 : 30) : addDays(t, TRIAL_DAYS), card?.last4 ?? '', card?.brand ?? '', confirmationCode(), input.termsSigner,
        // A sample workspace is already filled in, so it skips the first-run setup steps.
        input.sampleData],
    );
    const userId = (await c.query('insert into users (company_id, email, password_hash) values ($1, $2, $3) returning id', [companyId, email, await hashPassword(input.user.password)])).rows[0].id as string;
    const ctx = { c, companyId } as Ctx;
    if (input.sampleData) {
      await importSeed(ctx, buildSeed(), { userId, name: input.user.name, email, title: input.user.title, phone: input.company.phone });
    } else {
      await c.query(`insert into members (company_id, user_id, name, email, phone, title, role, hourly_cost, status) values ($1, $2, $3, $4, $5, $6, 'Owner', 55, 'Active')`,
        [companyId, userId, input.user.name, email, input.company.phone, input.user.title]);
      for (const x of STARTER_COMMODITIES) await repo.insert(c, 'commodities', { ...x, id: undefined });
    }
    if (charged) {
      const n = await next(ctx, 'receipt');
      await c.query('insert into receipts (company_id, number, date, description, amount, card_last4) values (my_company(), $1, $2, $3, $4, $5)',
        [`RCPT-${n}`, t, planLineMix(input.planSeats, input.cycle), charged.amount, card!.last4]);
    }
    await log({ ...ctx, actor: input.user.name } as Ctx, `${input.user.name} created the ${input.company.name} workspace`);
    const sessionToken = await createSession(c, userId, meta);
    return { token: sessionToken, account: await buildAccount(c, userId) };
  });
}

/* ------------------------------------------------------------------ sign-in */
/** Signs in, or, when two-step sign-in is on, returns the prompt for the second step (no session yet). */
export async function login(email: string, password: string, meta: { ua?: string; ip?: string }, log?: Ctx['log']): Promise<{ token: string; account: Account; restored?: true } | { twoFactor: TwoFactorPrompt }> {
  if (typeof email !== 'string' || typeof password !== 'string') throw bad('Enter your email and password');
  const u = (await pool.query('select id, company_id, password_hash, deleted_at, delete_after from users where lower(email) = lower($1)', [email.trim()])).rows[0];
  // Past delete_after (and not yet purged) is treated exactly like no account at all.
  if (!u || (u.delete_after && (u.delete_after as string) < today())) { await hashPassword(password); throw bad('No account found for that email', 'email'); }
  if (!(await verifyPassword(password, u.password_hash))) throw bad('Incorrect password', 'password');
  return withCompany(u.company_id, async (c) => {
    const m = (await c.query('select id from members where user_id = $1', [u.id])).rows[0];
    if (!m) throw bad('This sign-in is no longer on a team. Ask your admin to invite you again.', 'email');
    // Correct password before delete_after undoes the scheduled deletion automatically.
    const restored = !!u.deleted_at;
    if (restored) {
      await c.query('update users set deleted_at = null, delete_after = null where id = $1', [u.id]);
      const co = (await c.query('select deleted_at, pre_delete_sub_status from companies where id = my_company() for update')).rows[0];
      if (co?.deleted_at) {
        await c.query(
          `update companies set deleted_at = null, delete_after = null, sub_status = coalesce($1, sub_status), pre_delete_sub_status = null where id = my_company()`,
          [co.pre_delete_sub_status],
        );
      }
    }
    const twoFactor = await startLoginChallenge(u.id, log);
    // The account is already restored by this point even on the 2FA path; only the direct (no 2FA) response
    // below carries `restored: true`, since the 2FA completion response is built in services/twoFactor.ts.
    if (twoFactor) return { twoFactor };
    await c.query(`update members set status = 'Active' where id = $1 and status <> 'Active'`, [m.id]);
    const token = await createSession(c, u.id, meta);
    const account = await buildAccount(c, u.id);
    if (restored) {
      const text = 'Your Breeze account has been restored.';
      try { await sendMail({ to: email.trim(), subject: 'Your Breeze account has been restored', text, html: htmlEmail(text) }, log); }
      catch (e) { log?.info({ err: (e as Error).message }, 'account-restored notice failed'); }
      return { token, account, restored: true as const };
    }
    return { token, account };
  });
}

/** Changes the signed-in person's password. Every other device they were signed in on is signed out. */
export async function changePassword(ctx: Ctx, current: string, nextPw: string, keepSession?: string | null) {
  if (!ctx.userId) throw unauthorized();
  if (typeof nextPw !== 'string' || nextPw.length < 8) throw bad('Use at least 8 characters', 'password');
  if (nextPw.length > 200) throw bad('Use 200 characters or fewer', 'password');
  const u = (await ctx.c.query('select email, password_hash from users where id = $1', [ctx.userId])).rows[0];
  if (!(await verifyPassword(String(current ?? ''), u.password_hash))) throw bad('Current password is incorrect', 'current');
  if (await verifyPassword(nextPw, u.password_hash)) throw bad('Choose a password different from your current one', 'password');
  await ctx.c.query('update users set password_hash = $2 where id = $1', [ctx.userId, await hashPassword(nextPw)]);
  await ctx.c.query('delete from sessions where user_id = $1 and id <> $2', [ctx.userId, keepSession ? sha256(keepSession) : '']);
  const text = `The password for your Breeze.Ai account was just changed, and any other devices were signed out.\n\nIf this wasn't you, reset your password right away from the sign-in page and tell your Breeze administrator.`;
  try { await sendMail({ to: u.email, subject: 'Your Breeze.Ai password was changed', text, html: htmlEmail(text) }, ctx.log); }
  catch (e) { ctx.log.info({ err: (e as Error).message }, 'password-changed notice failed'); }
  return true;
}

/* ------------------------------------------------------------------ password reset */
export async function requestReset(email: string, log: Ctx['log']) {
  const u = (await pool.query('select id, email from users where lower(email) = lower($1)', [String(email ?? '').trim()])).rows[0];
  if (!u) return true; // don't reveal whether the email exists
  const t = token();
  await pool.query(`insert into password_resets (token_hash, user_id, expires_at) values ($1, $2, now() + interval '1 hour')`, [sha256(t), u.id]);
  const url = `${config.appUrl}/reset-password?token=${t}`;
  const text = `Someone asked to reset the password for your Breeze.Ai account.\n\nOpen this link within an hour to choose a new one: ${url}\n\nIf it wasn't you, ignore this email.`;
  await sendMail({ to: u.email, subject: 'Reset your Breeze.Ai password', text, html: htmlEmail(text, { label: 'Choose a new password', url }) }, log);
  return true;
}

export async function resetPassword(t: string, password: string) {
  if (typeof password !== 'string' || password.length < 8) throw bad('Use at least 8 characters', 'password');
  return tx(async (c) => {
    const r = (await c.query('select user_id from password_resets where token_hash = $1 and expires_at > now() and used_at is null for update', [sha256(String(t ?? ''))])).rows[0];
    if (!r) throw bad('This reset link has expired. Ask for a new one.');
    await c.query('update password_resets set used_at = now() where token_hash = $1', [sha256(t)]);
    await c.query('update users set password_hash = $2 where id = $1', [r.user_id, await hashPassword(password)]);
    await c.query('delete from sessions where user_id = $1', [r.user_id]);
    return true;
  });
}

/* ------------------------------------------------------------------ invitations */
export async function sendInvite(ctx: Ctx, m: Member) {
  const t = token();
  await ctx.c.query('delete from member_invites where member_id = $1', [m.id]);
  await ctx.c.query(`insert into member_invites (token_hash, company_id, member_id, expires_at) values ($1, my_company(), $2, now() + interval '14 days')`, [sha256(t), m.id]);
  const company = (await ctx.c.query('select name from companies where id = my_company()')).rows[0].name as string;
  const url = `${config.appUrl}/accept-invite?token=${t}`;
  const text = `${ctx.actor} invited you to join ${company} on Breeze.Ai as ${m.role}.\n\nSet your password to get started: ${url}\n\nThe link works for 14 days.`;
  await sendMail({ to: m.email, subject: `Join ${company} on Breeze.Ai`, text, html: htmlEmail(text, { label: 'Accept invitation', url }) }, ctx.log);
}

async function inviteRow(c: Db, t: string) {
  const r = (await c.query('select company_id, member_id from member_invites where token_hash = $1 and expires_at > now()', [sha256(String(t ?? ''))])).rows[0];
  if (!r) throw bad('This invitation has expired. Ask your admin to resend it.');
  return r as { company_id: string; member_id: string };
}

export async function inviteInfo(t: string) {
  return tx(async (c) => {
    const r = await inviteRow(c, t);
    await setCompany(c, r.company_id);
    const m = (await c.query('select name, email, role from members where id = $1', [r.member_id])).rows[0];
    const co = (await c.query('select name from companies where id = my_company()')).rows[0];
    return { name: m.name, email: m.email, role: m.role, company: co.name };
  });
}

export async function acceptInvite(t: string, password: string, name: string | undefined, meta: { ua?: string; ip?: string }) {
  if (typeof password !== 'string' || password.length < 8) throw bad('Use at least 8 characters', 'password');
  return tx(async (c) => {
    const r = await inviteRow(c, t);
    await setCompany(c, r.company_id);
    const m = (await c.query('select id, name, email, user_id from members where id = $1 for update', [r.member_id])).rows[0];
    if (!m) throw bad('This invitation is no longer valid');
    if (!(await emailAvailable(m.email))) throw bad('This email already has a Breeze.Ai sign-in. Sign in instead.', 'email');
    const userId = (await c.query('insert into users (company_id, email, password_hash) values (my_company(), lower($1), $2) returning id', [m.email, await hashPassword(password)])).rows[0].id;
    const finalName = typeof name === 'string' && name.trim() ? name.trim() : m.name;
    await c.query(`update members set user_id = $2, status = 'Active', name = $3 where id = $1`, [m.id, userId, finalName]);
    await c.query('delete from member_invites where member_id = $1', [m.id]);
    await log({ c, actor: finalName } as Ctx, `${finalName} accepted the invitation`);
    return { token: await createSession(c, userId, meta), account: await buildAccount(c, userId) };
  });
}

/* ------------------------------------------------------------------ account settings */
const CompanyPatch = z.object({
  name: str().min(1), phone: str(50), email: str(), address: str(), city: str(100), state: str(50), zip: str(20), licenseNo: str(100),
  defaultLaborRate: z.number().min(0).max(10000), defaultMarkupPct: z.number().min(0).max(500), defaultTaxPct: z.number().min(0).max(50),
}).partial();

export const account = {
  get: (ctx: Ctx) => buildAccount(ctx.c, ctx.userId!),
  async updateCompany(ctx: Ctx, raw: unknown) {
    requireAdmin(ctx);
    const p = parse(CompanyPatch, raw);
    const map: Record<string, string> = { licenseNo: 'license_no', defaultLaborRate: 'default_labor_rate', defaultMarkupPct: 'default_markup_pct', defaultTaxPct: 'default_tax_pct' };
    const keys = Object.keys(p) as (keyof typeof p)[];
    if (keys.length) await ctx.c.query(`update companies set ${keys.map((k, i) => `${map[k] ?? k} = $${i + 1}`).join(', ')} where id = my_company()`, keys.map((k) => p[k]));
    await log(ctx, 'Updated company profile');
    return buildAccount(ctx.c, ctx.userId!);
  },
  async updateUser(ctx: Ctx, raw: unknown) {
    const p = parse(z.object({ name: str().min(1), title: str(), email: z.string().trim().email() }).partial(), raw);
    if (p.email && p.email.toLowerCase() !== (await buildAccount(ctx.c, ctx.userId!)).user.email.toLowerCase()) {
      if (!(await emailAvailable(p.email))) throw bad('That email is already used by another sign-in', 'email');
      await ctx.c.query('update users set email = lower($2) where id = $1', [ctx.userId, p.email]);
      await ctx.c.query('update members set email = lower($2) where user_id = $1', [ctx.userId, p.email]);
    }
    if (p.name !== undefined) await ctx.c.query('update members set name = $2 where user_id = $1', [ctx.userId, p.name]);
    if (p.title !== undefined) await ctx.c.query('update members set title = $2 where user_id = $1', [ctx.userId, p.title]);
    return buildAccount(ctx.c, ctx.userId!);
  },
  async changePlan(ctx: Ctx, plan: PlanKey, seats: number, cycle: BillingCycle) {
    requireAdmin(ctx);
    const p = parse(z.object({ plan: z.enum(['basic', 'growth', 'platinum']), seats: z.number().int().min(1).max(500), cycle: z.enum(['monthly', 'annual']) }), { plan, seats, cycle });
    const used = (await ctx.c.query('select count(*)::int n from members where company_id = my_company()')).rows[0].n as number;
    if (p.seats < used) throw bad(`You have ${used} members; seats can't go below that`, 'seats');
    const co = (await ctx.c.query('update companies set plan = $1, seats = $2, cycle = $3 where id = my_company() returning card_last4', [p.plan, p.seats, p.cycle])).rows[0];
    const n = await next(ctx, 'receipt');
    await ctx.c.query('insert into receipts (company_id, number, date, description, amount, card_last4) values (my_company(), $1, $2, $3, 0, $4)',
      [`RCPT-${n}`, today(), `Plan change: ${PLANS[p.plan].name} · ${p.seats} seats · ${p.cycle}`, co.card_last4]);
    await log(ctx, `Changed plan to ${PLANS[p.plan].name}, ${p.seats} seats`);
    // Stripe keeps charging the old amount until the subscription there is changed, so the operator is told.
    if (payments.enabled()) void opsAlert(`plan change ${ctx.companyId}`, `A customer changed their plan to ${PLANS[p.plan].name}, ${p.seats} seats, billed ${p.cycle} (company ${ctx.companyId}). Their subscription in Stripe still has the old price: change it there.`, ctx.log, 'They were told the new price will be confirmed before their next bill.');
    return buildAccount(ctx.c, ctx.userId!);
  },
  /** End the trial: save a card and take the first payment. Left exactly as-is (including its pre-existing bug —
   *  the web Settings page never actually sends a paymentToken, so this always fails with "Card details are
   *  missing" whenever Stripe is enabled) — the web UI around it is explicitly out of scope here. `checkout` below
   *  is the new, working path, for the mobile apps. */
  async activate(ctx: Ctx, card: { last4: string; brand: string }, paymentToken?: string) {
    requireAdmin(ctx);
    const cd = parse(z.object({ last4: z.string().regex(/^\d{4}$/, 'Enter a valid card'), brand: str(30) }), card);
    const co = (await ctx.c.query('select plan, seats, plan_seats, cycle, sub_status from companies where id = my_company() for update')).rows[0];
    if (co.sub_status !== 'trialing') throw bad('This subscription is already active');
    const mixA = co.plan_seats as PlanSeats | null;
    const isMixA = mixA && Object.values(mixA).filter((n) => (n ?? 0) > 0).length > 1;
    const amountA = isMixA ? subscriptionTotalMix(mixA!, co.cycle) : subscriptionTotal(co.plan, co.seats, co.cycle);
    const descriptionA = isMixA ? planLineMix(mixA!, co.cycle) : planLine(co.plan, co.seats, co.cycle);
    await payments.charge({ companyId: ctx.companyId, amount: amountA, description: descriptionA, card: cd, token: paymentToken });
    const tA = today();
    await ctx.c.query(`update companies set sub_status = 'active', card_last4 = $1, card_brand = $2, started_at = $3, trial_ends_at = null, renews_at = $4 where id = my_company()`,
      [cd.last4, cd.brand, tA, addDays(tA, co.cycle === 'annual' ? 365 : 30)]);
    const nA = await next(ctx, 'receipt');
    await ctx.c.query('insert into receipts (company_id, number, date, description, amount, card_last4) values (my_company(), $1, $2, $3, $4, $5)',
      [`RCPT-${nA}`, tA, descriptionA, amountA, cd.last4]);
    await log(ctx, `Subscribed to ${PLANS[co.plan as PlanKey].name} after the free trial`);
    return buildAccount(ctx.c, ctx.userId!);
  },
  /** For the mobile apps (Breeze Admin): a Stripe-hosted Checkout page for the actual card entry, mode=subscription.
   *  No card ever reaches our server — the subscription is only marked active once Stripe's webhook confirms
   *  checkout.session.completed (see routes/webhooks.ts). The web Settings page keeps using activate() above
   *  unchanged; this is a separate, additional endpoint, not a replacement. */
  async checkout(ctx: Ctx) {
    requireAdmin(ctx);
    const co = (await ctx.c.query('select name, email, plan, seats, plan_seats, cycle, sub_status, payment_customer_id from companies where id = my_company() for update')).rows[0];
    if (co.sub_status === 'active') throw bad('This subscription is already active');
    const mix = co.plan_seats as PlanSeats | null;
    const planSeats: PlanSeats = mix && Object.values(mix).some((n) => (n ?? 0) > 0) ? mix : { [co.plan as PlanKey]: co.seats };
    const lineItems = recurringLineItemsFor(planSeats, co.cycle);
    if (!lineItems.length) throw bad('No seats to subscribe');

    let customerId = co.payment_customer_id as string | null;
    if (!customerId) {
      customerId = await payments.createCustomer({ companyId: ctx.companyId, email: co.email || ctx.actor, name: co.name });
      await ctx.c.query('update companies set payment_customer_id = $1 where id = my_company()', [customerId]);
    }
    const { url } = await payments.createSubscriptionCheckoutSession({
      companyId: ctx.companyId, customerId, lineItems,
      successUrl: `${config.appUrl}/settings?tab=subscription&checkout=done`,
      cancelUrl: `${config.appUrl}/settings?tab=subscription&checkout=canceled`,
    });
    return { url };
  },
  /** Owners and admins turn Field App permissions on or off per field role. The whole table is sent; only changes from the defaults are kept. */
  async setPermissions(ctx: Ctx, raw: unknown) {
    requireAdmin(ctx);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Send the permissions table');
    const next = cleanOverrides(raw);
    const before = cleanOverrides((await ctx.c.query('select permissions from companies where id = my_company() for update')).rows[0]?.permissions);
    await ctx.c.query('update companies set permissions = $1 where id = my_company()', [JSON.stringify(next)]);
    const changes: string[] = [];
    for (const role of FIELD_ROLES) for (const p of FIELD_PERMISSIONS) {
      const was = before[role]?.[p] ?? roleDefault(role, p), now = next[role]?.[p] ?? roleDefault(role, p);
      if (was !== now) changes.push(`${role}: ${now ? 'can' : 'cannot'} ${FIELD_ACCESS[p].label.charAt(0).toLowerCase()}${FIELD_ACCESS[p].label.slice(1)}`);
    }
    if (changes.length) await log(ctx, `Changed field permissions. ${changes.slice(0, 6).join('; ')}${changes.length > 6 ? `; and ${changes.length - 6} more` : ''}`);
    return buildAccount(ctx.c, ctx.userId!);
  },
  /** The first-run setup steps were finished or skipped. They are shown once per company. */
  async completeOnboarding(ctx: Ctx) {
    requireAdmin(ctx);
    await ctx.c.query('update companies set onboarded_at = coalesce(onboarded_at, now()) where id = my_company()');
    return buildAccount(ctx.c, ctx.userId!);
  },
  /** Self-service "delete my account" (Apple App Review requires it for both mobile apps). Soft delete: the member
   *  row and everything they created stay untouched so company history isn't broken; only the users row is
   *  scheduled, every session and push token dies right away, and the purge job (services/purge.ts) removes the
   *  rest after 30 days unless they sign back in first. */
  async deleteAccount(ctx: Ctx, rawPassword: unknown) {
    if (!ctx.userId) throw unauthorized();
    const password = typeof rawPassword === 'string' ? rawPassword : '';
    const u = (await ctx.c.query('select password_hash, deleted_at, delete_after from users where id = $1 for update', [ctx.userId])).rows[0];
    if (!(await verifyPassword(password, u.password_hash))) throw bad('Incorrect password', 'password');
    if (u.deleted_at) return { ok: true, deletionDate: u.delete_after as string }; // already scheduled: idempotent

    const others = (await ctx.c.query('select count(*)::int n from members where company_id = my_company() and id <> $1', [ctx.member.id])).rows[0].n as number;
    if (ctx.role === 'Owner' && others > 0) {
      throw new ApiError('Transfer ownership to someone else first, or remove the other team members.', 409);
    }
    const soleOwner = ctx.role === 'Owner' && others === 0;

    const deletionDate = addDays(today(), 30);
    await ctx.c.query('update users set deleted_at = now(), delete_after = $2 where id = $1', [ctx.userId, deletionDate]);
    await ctx.c.query('delete from sessions where user_id = $1', [ctx.userId]);
    await ctx.c.query('delete from push_tokens where company_id = my_company() and member_id = $1', [ctx.member.id]);
    if (soleOwner) {
      // No further payment is taken: there's no automatic renewal charge in this codebase, sub_status alone gates
      // account/activate. pre_delete_sub_status lets signing back in restore the exact prior status.
      await ctx.c.query(
        `update companies set deleted_at = now(), delete_after = $1, pre_delete_sub_status = sub_status, sub_status = 'canceled' where id = my_company()`,
        [deletionDate],
      );
    }
    await log(ctx, `${ctx.actor} deleted their account`);
    const email = (await ctx.c.query('select email from users where id = $1', [ctx.userId])).rows[0].email as string;
    const text = `Your Breeze account will be deleted on ${deletionDate}. Sign in before then to keep it.`;
    try { await sendMail({ to: email, subject: 'Your Breeze account is scheduled for deletion', text, html: htmlEmail(text) }, ctx.log); }
    catch (e) { ctx.log.info({ err: (e as Error).message }, 'account-deleted notice failed'); }
    return { ok: true, deletionDate };
  },
  /** Replace everything with the ABC Electric sample workspace. Keeps the signed-in person as its owner. */
  async resetSampleData(ctx: Ctx, confirm?: unknown) {
    if (ctx.role !== 'Owner') throw forbidden('Only the account owner can reset the workspace');
    // This erases the company's real records, so the owner types the company name to say they mean it.
    const company = (await ctx.c.query('select name from companies where id = my_company()')).rows[0].name as string;
    const norm = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!norm(confirm) || norm(confirm) !== norm(company)) throw bad(`Type ${company} to confirm`, 'confirm');
    const me = (await ctx.c.query('select u.id, m.name, u.email, m.title, m.phone from users u join members m on m.user_id = u.id where u.id = $1', [ctx.userId])).rows[0];
    await wipeCompany(ctx, ctx.member.id);
    await importSeed(ctx, buildSeed(), { userId: me.id, name: me.name, email: me.email, title: me.title, phone: me.phone, keepMemberId: ctx.member.id });
    return true;
  },
};
