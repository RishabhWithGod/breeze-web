// Clients paying invoices online, into the contractor's own Stripe account. The office connects the account once in
// Settings > Integrations; from then on every invoice email carries a "Pay online" link. A payment is recorded only
// from what Stripe itself says about it, never from the link or the page the client comes back to.
import type { Client, Invoice } from '@shared/types';
import { invoiceTotals, round2 } from '@shared/calc';
import { today } from '@/lib/format';
import { config } from '../config';
import { systemTx, withCompany, type Db } from '../db/pool';
import * as repo from '../db/repo';
import { connect, StripeError, type ConnectAccount } from '../integrations/stripeConnect';
import { queueSync } from '../integrations/quickbooks';
import { payments } from '../integrations/payments';
import { sign } from '../lib/crypto';
import { bad, forbidden } from '../lib/errors';
import { htmlEmail, sendMail } from '../lib/mail';
import { opsAlert } from '../lib/opsAlert';
import { fmtMoney, log, requireAdmin, type Ctx } from './ctx';

type Log = Parameters<typeof opsAlert>[2] & { error?: (o: object, s: string) => void };
const PROVIDER = 'stripe';
/** Stripe's smallest charge. */
const MIN = 0.5;
const friendly = "Online payments aren't answering right now. Please try again in a few minutes.";
const systemCtx = (c: Db, companyId: string, l: unknown): Ctx => ({ c, companyId, userId: null, member: null as never, role: 'Owner', field: false, actor: 'Online payment', log: l as never });

/** Stripe's own wording never reaches the screen: the operator hears about it, the user gets a plain line. */
async function ask<T>(what: string, l: unknown, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    await opsAlert('online payments', `${what} failed: ${(e as Error).message}`, l as Log, 'They were asked to try again in a few minutes.');
    throw bad(friendly);
  }
}
const row = async (c: Db) => (await c.query(`select status, realm_id, connected_at from integration_connections where company_id = my_company() and provider = $1`, [PROVIDER])).rows[0] as
  { status: string; realm_id: string | null; connected_at: Date | null } | undefined;
const stateOf = (a: ConnectAccount) => (a.charges_enabled ? 'connected' : 'pending');
const setStatus = (c: Db, status: string) => c.query(`update integration_connections set status = $2, connected_at = case when $2 = 'connected' then coalesce(connected_at, now()) else connected_at end
  where company_id = my_company() and provider = $1`, [PROVIDER, status]);

/** Offered at all? Stripe being set up for Breeze's own subscriptions isn't enough: the operator turns this on (ONLINE_PAYMENTS=on) once Connect is ready. Payments already under way are settled either way. */
const offered = () => config.payments.onlineInvoices && payments.enabled();
/** Can this company take online payments now? From what Stripe last told us. */
export async function canTakePayments(c: Db) { return offered() && (await row(c))?.status === 'connected'; }

export const onlinePay = {
  async status(ctx: Ctx) {
    if (ctx.field) throw forbidden('Online payments are managed by the office');
    const r = await row(ctx.c);
    const out = { available: offered(), cards: payments.enabled(), started: !!r?.realm_id && r.status !== 'disconnected', connected: r?.status === 'connected', payouts: false, connectedAt: r?.connected_at?.toISOString() ?? null };
    if (!out.available || !out.started) return { ...out, connected: false };
    try {
      const a = await connect.getAccount(r!.realm_id!);
      if (stateOf(a) !== r!.status) await setStatus(ctx.c, stateOf(a));
      return { ...out, connected: a.charges_enabled, payouts: a.payouts_enabled };
    } catch (e) { ctx.log.warn({ err: (e as Error).message }, 'stripe account check failed'); return out; }
  },
  /** Opens Stripe's setup pages, creating the company's account the first time and picking up where they left off after. */
  async start(ctx: Ctx) {
    requireAdmin(ctx);
    if (!offered()) throw bad("Online payments aren't switched on yet. We'll let you know when they are.");
    await ctx.c.query(`select pg_advisory_xact_lock(hashtext('stripe-connect' || my_company()::text))`);
    const back = `${config.appUrl}/settings?tab=integrations&payments=`;
    const co = (await ctx.c.query('select name, email from companies where id = my_company()')).rows[0] as { name: string; email: string };
    return ask('Setting up online payments', ctx.log, async () => {
      let id = (await row(ctx.c))?.realm_id ?? null;
      let account: ConnectAccount | null = null;
      if (id) try { account = await connect.getAccount(id); } catch (e) {
        // Closed on Stripe's side, or made with test keys before going live: start a new one.
        if (!(e instanceof StripeError) || (e.status !== 403 && e.status !== 404)) throw e;
        id = null;
      }
      if (!id) { account = await connect.createAccount({ companyId: ctx.companyId, email: co.email, name: co.name }); id = account.id; }
      await ctx.c.query(`insert into integration_connections (company_id, provider, status, realm_id) values (my_company(), $1, $2, $3)
        on conflict (company_id, provider) do update set status = excluded.status, realm_id = excluded.realm_id`, [PROVIDER, stateOf(account!), id]);
      if (account!.charges_enabled && account!.details_submitted) { await setStatus(ctx.c, 'connected'); return { url: `${back}done` }; }
      return { url: (await connect.accountLink(id, `${back}again`, `${back}done`)).url };
    });
  },
  /** Stops offering online payment. Their Stripe account stays theirs, and connecting again picks it up. */
  async stop(ctx: Ctx) {
    requireAdmin(ctx);
    await ctx.c.query(`update integration_connections set status = 'disconnected' where company_id = my_company() and provider = $1`, [PROVIDER]);
    await expireOpen(ctx.c, null, ctx.log);
    await log(ctx, 'Turned off online payments');
    return true;
  },
};

/** The link a client pays an invoice with, without signing in. Null when online payment isn't set up. Valid 180 days. */
export async function payLink(c: Db, companyId: string, invoiceId: string) {
  return (await canTakePayments(c)) ? `${config.apiUrl.replace(/\/$/, '')}/api/public/pay/${sign({ c: companyId, t: 'pay', id: invoiceId }, 180 * 86400)}` : null;
}

/** Closes payment pages still open for an invoice (or all), so nobody pays what was settled another way. */
export async function expireOpen(c: Db, invoiceId: string | null, l: unknown) {
  const r = await c.query(`select session_id, account_id from online_payments where company_id = my_company() and status = 'open' and ($1::uuid is null or invoice_id = $1)`, [invoiceId]);
  for (const x of r.rows) {
    try { await connect.expireSession(x.account_id, x.session_id); await c.query(`update online_payments set status = 'expired', settled_at = now() where session_id = $1`, [x.session_id]); }
    catch (e) { (l as Log)?.info({ err: (e as Error).message }, 'a payment page could not be closed; the regular check settles it'); }
  }
}

export interface PayView { state: 'due' | 'paid' | 'processing' | 'unavailable'; company: string; number: string; amount: number }
async function load(c: Db, invoiceId: string) {
  const inv = await repo.get<Invoice>(c, 'invoices', invoiceId);
  const company = (await c.query('select name from companies where id = my_company()')).rows[0].name as string;
  const paid = Number((await c.query(`select coalesce(sum(amount), 0)::float8 p from payments where entity_type = 'invoice' and entity_id = $1`, [invoiceId])).rows[0].p);
  return { inv, company, due: round2(invoiceTotals(inv).total - paid) };
}
export async function payView(companyId: string, invoiceId: string): Promise<PayView> {
  return withCompany(companyId, async (c) => {
    const { inv, company, due } = await load(c, invoiceId);
    const processing = (await c.query(`select 1 from online_payments where invoice_id = $1 and status = 'processing'`, [invoiceId])).rowCount;
    const state = inv.status === 'Paid' || (inv.status === 'Sent' && due < 0.005) ? 'paid' : processing ? 'processing' : inv.status !== 'Sent' || due < MIN || !(await canTakePayments(c)) ? 'unavailable' : 'due';
    return { state, company, number: inv.number, amount: state === 'paid' ? invoiceTotals(inv).total : due };
  });
}
/** Where to send the client to pay what is still owed: the page they already opened, if it still fits, or a new one. */
export async function openPayPage(companyId: string, invoiceId: string, self: string, l: unknown): Promise<string | null> {
  return withCompany(companyId, async (c) => {
    await c.query(`select pg_advisory_xact_lock(hashtext('pay' || $1))`, [invoiceId]);
    const { inv, company, due } = await load(c, invoiceId);
    const r = await row(c);
    const busy = (await c.query(`select 1 from online_payments where invoice_id = $1 and status = 'processing'`, [invoiceId])).rowCount;
    if (inv.status !== 'Sent' || due < MIN || busy || !offered() || r?.status !== 'connected' || !r.realm_id) return null;
    const open = (await c.query(`select url from online_payments where invoice_id = $1 and status = 'open' and account_id = $2 and amount = $3 and expires_at > now() + interval '30 minutes' order by created_at desc limit 1`, [invoiceId, r.realm_id, due])).rows[0];
    if (open?.url) return open.url as string;
    await expireOpen(c, invoiceId, l);
    const client = await repo.find<Client>(c, 'clients', inv.clientId);
    const s = await ask('Opening a payment page', l, () => connect.createSession(r.realm_id!, {
      amount: due, name: `Invoice ${inv.number} from ${company}`, description: `Invoice ${inv.number}`, email: /^\S+@\S+\.\S+$/.test(client?.email ?? '') ? client!.email : undefined,
      invoiceId, companyId, successUrl: `${self}/done?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: self,
    }));
    await c.query(`insert into online_payments (session_id, company_id, invoice_id, account_id, amount, url, expires_at) values ($1, my_company(), $2, $3, $4, $5, to_timestamp($6))`,
      [s.id, invoiceId, r.realm_id, due, s.url ?? '', s.expires_at]);
    return s.url;
  });
}

const HOW: Record<string, string> = { card: 'Card (online)', us_bank_account: 'ACH / bank transfer (online)', link: 'Card (online)' };
/** Asks Stripe how a payment page ended and records the money once. Safe to call any number of times. */
export async function settle(companyId: string, sessionId: string, l: unknown): Promise<string | null> {
  const done = await withCompany(companyId, async (c) => {
    const p = (await c.query(`select * from online_payments where session_id = $1 and company_id = my_company() for update`, [sessionId])).rows[0];
    if (!p) return null;
    if (p.status === 'paid') return { status: 'paid' };
    const s = await connect.getSession(p.account_id, sessionId);
    const pi = s.payment_intent;
    const status = s.payment_status === 'paid' ? 'paid' : s.status === 'expired' ? 'expired' : s.status === 'open' ? 'open'
      : pi && ['requires_payment_method', 'canceled'].includes(pi.status) ? 'failed' : 'processing';
    if (status !== p.status) await c.query(`update online_payments set status = $2, settled_at = case when $2 in ('paid','failed','expired') then now() end where session_id = $1`, [sessionId, status]);
    if (status !== 'paid') return { status };
    const ctx = systemCtx(c, companyId, l);
    const inv = await repo.get<Invoice>(c, 'invoices', p.invoice_id, { lock: true });
    const { due } = await load(c, p.invoice_id);
    const amount = round2(s.amount_total / 100);
    await c.query(`insert into payments (company_id, entity_type, entity_id, amount, method, reference, provider, provider_id, received_at) values (my_company(), 'invoice', $1, $2, $3, $4, $5, $6, $7)`,
      [inv.id, amount, HOW[pi?.latest_charge?.payment_method_details?.type ?? ''] ?? 'Online', pi?.id ?? sessionId, PROVIDER, pi?.id ?? sessionId, today()]);
    const left = round2(due - amount);
    if (left < 0.005 && inv.status === 'Sent') { inv.status = 'Paid'; inv.paidAt = today(); await repo.save(c, 'invoices', inv); }
    await queueSync(ctx, 'invoice', inv.id, 'payment');
    const extra = left < -0.005 || inv.status === 'Void' ? `. This is ${fmtMoney(inv.status === 'Void' ? amount : -left)} more than was owed: refund it from your Stripe account` : left < 0.005 ? ', paid in full' : `, ${fmtMoney(left)} still owed`;
    await log(ctx, `Payment of ${fmtMoney(amount)} received online on ${inv.number}${extra}`, { type: 'invoice', id: inv.id });
    const co = (await c.query('select email from companies where id = my_company()')).rows[0].email as string;
    return { status, mail: co?.includes('@') ? { to: co, number: inv.number, text: `${fmtMoney(amount)} was paid online on invoice ${inv.number}${extra}.\n\nIt goes to the bank account you connected, on your Stripe payout schedule.`, url: `${config.appUrl}/billing/invoices/${inv.id}` } : undefined };
  });
  if (done && 'mail' in done && done.mail) {
    const m = done.mail;
    try { await sendMail({ to: m.to, subject: `Payment received on ${m.number}`, text: m.text, html: htmlEmail(m.text, { label: 'View invoice', url: m.url }) }, l as never); }
    catch (e) { (l as Log)?.warn?.({ err: e }, 'payment received email failed'); }
  }
  return done?.status ?? null;
}

/** An event about a connected account. The account must be the one the payment page was opened on. */
export async function connectEvent(account: string, type: string, obj: Record<string, unknown>, l: unknown) {
  if (type.startsWith('checkout.session.')) {
    const p = (await systemTx((c) => c.query('select company_id from online_payments where session_id = $1 and account_id = $2', [String(obj.id ?? ''), account]))).rows[0];
    if (p) await settle(p.company_id as string, String(obj.id), l);
  } else if (type === 'account.updated' || type === 'account.application.deauthorized') {
    const r = (await systemTx((c) => c.query(`select company_id from integration_connections where provider = $1 and realm_id = $2 and status <> 'disconnected'`, [PROVIDER, account]))).rows;
    for (const x of r) await withCompany(x.company_id as string, async (c) => { await setStatus(c, type === 'account.updated' ? stateOf(await connect.getAccount(account)) : 'disconnected'); });
  }
}

/** Every few minutes: payments whose webhook never came, and bank transfers that take days to clear. */
export async function checkWaiting(l: Log) {
  if (!payments.enabled()) return;
  const r = await systemTx((c) => c.query(`select company_id, session_id from online_payments where status in ('open','processing') and created_at > now() - interval '45 days' order by created_at limit 200`));
  for (const x of r.rows) try { await settle(x.company_id, x.session_id, l); } catch (e) { l.warn?.({ err: (e as Error).message }, 'online payment check failed'); }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** The small page the client sees before and after paying. */
export function payPageHtml(v: PayView, opts: { pay?: string; pdf?: string; thanks?: boolean; busy?: boolean } = {}) {
  const [title, body] = opts.thanks && v.state !== 'due' ? ['Thank you', v.state === 'processing' ? 'Your bank transfer is on its way. It can take a few business days to clear, and there is nothing else you need to do.' : 'Your payment was received.']
    : v.state === 'paid' ? ['This invoice is paid', 'There is nothing left to pay. Thank you.']
    : v.state === 'processing' ? ['Payment on its way', 'A bank transfer for this invoice is clearing. There is nothing else you need to do.']
    : v.state === 'unavailable' ? ['Online payment is not available', `Please contact ${v.company} for how to pay this invoice.`]
    : ['Amount due', opts.busy ? friendly : ''];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Invoice ${esc(v.number)}</title><style>
body{margin:0;background:#f1f5f9;color:#0f172a;font:16px/1.5 Inter,system-ui,Arial,sans-serif;display:grid;min-height:100vh;place-items:center}
main{background:#fff;border-radius:16px;box-shadow:0 8px 30px rgba(15,23,42,.1);padding:32px;width:min(400px,calc(100% - 32px));box-sizing:border-box}
.m{color:#64748b;font-size:14px}.a{font-size:36px;font-weight:700;margin:4px 0 20px}h1{font-size:20px;margin:16px 0 4px}a.b{display:block;text-align:center;background:#1d4ed8;color:#fff;text-decoration:none;font-weight:600;padding:13px;border-radius:10px}a.l{display:block;text-align:center;margin-top:14px;color:#1d4ed8}</style></head>
<body><main><div><b>${esc(v.company)}</b></div><div class="m">Invoice ${esc(v.number)}</div><h1>${title}</h1>${body ? `<p>${esc(body)}</p>` : ''}${v.state === 'due' ? `<div class="a">${fmtMoney(v.amount)}</div>${opts.pay ? `<a class="b" href="${esc(opts.pay)}">Pay now</a><p class="m">You pay on a secure page run by Stripe. The money goes straight to ${esc(v.company)}.</p>` : ''}` : ''}${opts.pdf ? `<a class="l" href="${esc(opts.pdf)}">View the invoice</a>` : ''}</main></body></html>`;
}
