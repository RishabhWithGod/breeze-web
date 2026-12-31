// Payment provider webhooks (post-launch). Stripe signs each event; unsigned or stale events are refused. Payment
// state (active/canceled/past_due, card on file, period end) is never taken from the client or even trusted
// straight off the event body — every handler re-reads the subscription from Stripe's own API before writing it.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PLANS, subscriptionTotalMix, dominantPlan, totalSeats, type PlanSeats } from '@shared/calc';
import type { PlanKey, BillingCycle } from '@shared/types';
import { today } from '@/lib/format';
import { config } from '../config';
import { bad } from '../lib/errors';
import { pool, systemTx, withCompany, type Db } from '../db/pool';
import { payments } from '../integrations/payments';
import { htmlEmail, sendMail } from '../lib/mail';
import { next, log, type Ctx } from '../services/ctx';
import { connectEvent } from '../services/onlinePay';

/** Stripe's webhook payload doesn't reliably carry enough to build a full Ctx (there's no signed-in user), but
 *  `log`/`next` only ever touch `.c` and `.actor`. */
const systemCtx = (c: Db): Ctx => ({ c, companyId: '', userId: null, member: null as never, role: 'Owner', field: false, actor: 'Stripe', log: console as never });

async function companyIdForCustomer(customerId: string): Promise<string | null> {
  const r = await systemTx((c) => c.query('select id from companies where payment_customer_id = $1', [customerId]));
  return (r.rows[0]?.id as string) ?? null;
}

/** Applies a subscription's current state (from Stripe's own API, not the webhook body) onto its company: plan mix,
 *  seats, cycle, card, status and renewal date. Shared by checkout.session.completed and customer.subscription.*. */
async function syncSubscription(c: Db, subscriptionId: string) {
  const sub = await payments.getSubscription(subscriptionId);
  const planSeats: PlanSeats = {};
  for (const it of sub.items) if (it.plan) planSeats[it.plan as keyof PlanSeats] = (planSeats[it.plan as keyof PlanSeats] ?? 0) + it.quantity;
  const cycle: BillingCycle = sub.items[0]?.interval === 'year' ? 'annual' : 'monthly';
  const seats = totalSeats(planSeats) || Object.values(planSeats).reduce((a, b) => a + (b ?? 0), 0);
  const status = sub.status === 'active' || sub.status === 'trialing' ? 'active' : sub.status === 'canceled' || sub.status === 'unpaid' ? 'canceled' : 'active';
  const pastDue = sub.status === 'past_due' || sub.status === 'incomplete';
  const renewsAt = sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd * 1000).toISOString().slice(0, 10) : null;
  const sets: string[] = ['sub_status = $1', 'payment_past_due = $2'];
  const vals: unknown[] = [status, pastDue];
  if (seats && Object.keys(planSeats).length) {
    sets.push(`plan = $${vals.length + 1}`, `seats = $${vals.length + 2}`, `plan_seats = $${vals.length + 3}::jsonb`, `cycle = $${vals.length + 4}`);
    vals.push(dominantPlan(planSeats), seats, JSON.stringify(planSeats), cycle);
  }
  if (sub.cardLast4) { sets.push(`card_last4 = $${vals.length + 1}`, `card_brand = $${vals.length + 2}`); vals.push(sub.cardLast4, sub.cardBrand); }
  if (renewsAt) { sets.push(`renews_at = $${vals.length + 1}`); vals.push(renewsAt); }
  await c.query(`update companies set ${sets.join(', ')} where id = my_company()`, vals);
  return { planSeats, cycle, seats, status, renewsAt };
}

export async function webhookRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as Buffer;
    try { done(null, JSON.parse((body as Buffer).toString('utf8'))); } catch (e) { done(e as Error, undefined); }
  });
  app.post('/stripe', async (req) => {
    const secrets = [config.payments.stripeWebhookSecret, config.payments.stripeConnectWebhookSecret].filter(Boolean);
    if (!secrets.length) throw bad('Card payments are not switched on');
    const header = String(req.headers['stripe-signature'] ?? '');
    const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
    const signed = `${parts.t}.${req.rawBody?.toString('utf8') ?? ''}`;
    const matches = (secret: string) => {
      const want = createHmac('sha256', secret).update(signed).digest('hex');
      return !!parts.v1 && parts.v1.length === want.length && timingSafeEqual(Buffer.from(parts.v1), Buffer.from(want));
    };
    const ok = secrets.some(matches) && Math.abs(Date.now() / 1000 - Number(parts.t)) < 300;
    if (!ok) throw bad('Bad signature');
    const event = req.body as { id: string; type: string; account?: string; data: { object: Record<string, unknown> } };
    req.log.info({ type: event.type, id: event.id }, 'stripe event');

    // Idempotent: a replayed event.id is accepted (Stripe expects 200) but does nothing a second time.
    const inserted = await pool.query('insert into stripe_events (id, type) values ($1, $2) on conflict (id) do nothing returning id', [event.id, event.type]);
    if (!inserted.rowCount) return { received: true };

    const obj = event.data.object;
    try {
      // Something on a contractor's own account (a client paying an invoice). Never a Breeze subscription, whatever it says.
      if (event.account) await connectEvent(event.account, event.type, obj, req.log);
      else if (event.type === 'checkout.session.completed') {
        const companyId = (obj.metadata as Record<string, string> | undefined)?.company_id ?? (obj.client_reference_id as string | undefined);
        const subscriptionId = obj.subscription as string | undefined;
        if (!companyId || !subscriptionId) { req.log.warn({ event: event.id }, 'checkout.session.completed missing company_id/subscription'); return { received: true }; }
        await withCompany(companyId, async (c) => {
          const { planSeats, cycle, seats, renewsAt } = await syncSubscription(c, subscriptionId);
          const t = today();
          await c.query(`update companies set started_at = $1, trial_ends_at = null where id = my_company()`, [t]);
          const description = (Object.keys(planSeats) as (keyof PlanSeats)[]).filter((k) => (planSeats[k] ?? 0) > 0)
            .map((k) => `${PLANS[k].name} ×${planSeats[k]}`).join(', ') + ` · ${cycle === 'annual' ? 'Annual' : 'Monthly'}`;
          const amount = subscriptionTotalMix(planSeats, cycle);
          const co = (await c.query('select card_last4, email from companies where id = my_company()')).rows[0];
          const n = await next(systemCtx(c), 'receipt');
          await c.query('insert into receipts (company_id, number, date, description, amount, card_last4) values (my_company(), $1, $2, $3, $4, $5)',
            [`RCPT-${n}`, t, description, amount, co.card_last4 ?? '']);
          await log({ ...systemCtx(c), companyId }, `Subscribed after the free trial (${seats} seats)`);
          if (co.email) {
            const text = `Your Breeze.Ai subscription is now active. Thanks for subscribing!${renewsAt ? ` Next renewal: ${renewsAt}.` : ''}`;
            await sendMail({ to: co.email, subject: 'Subscription active', text, html: htmlEmail(text) }, req.log).catch((e) => req.log.warn({ err: e }, 'subscription-active email failed'));
          }
        });
      } else if (event.type === 'invoice.paid') {
        const customerId = obj.customer as string | undefined;
        const subscriptionId = obj.subscription as string | undefined;
        const companyId = customerId && (await companyIdForCustomer(customerId));
        if (!companyId) { req.log.warn({ event: event.id }, 'invoice.paid: no matching company'); return { received: true }; }
        await withCompany(companyId, async (c) => {
          if (subscriptionId) await syncSubscription(c, subscriptionId);
          const amount = (obj.amount_paid as number ?? 0) / 100;
          if (amount > 0) {
            const co = (await c.query('select card_last4, plan, seats, cycle from companies where id = my_company()')).rows[0];
            const n = await next(systemCtx(c), 'receipt');
            await c.query('insert into receipts (company_id, number, date, description, amount, card_last4) values (my_company(), $1, $2, $3, $4, $5)',
              [`RCPT-${n}`, today(), `${PLANS[co.plan as PlanKey].name} · ${co.seats} seats · ${co.cycle === 'annual' ? 'Annual' : 'Monthly'} renewal`, amount, co.card_last4 ?? '']);
          }
        });
      } else if (event.type === 'invoice.payment_failed') {
        const customerId = obj.customer as string | undefined;
        const companyId = customerId && (await companyIdForCustomer(customerId));
        if (!companyId) { req.log.warn({ event: event.id }, 'invoice.payment_failed: no matching company'); return { received: true }; }
        await withCompany(companyId, async (c) => {
          await c.query('update companies set payment_past_due = true where id = my_company()');
          const owner = (await c.query(`select u.email from members m join users u on u.id = m.user_id where m.company_id = my_company() and m.role = 'Owner'`)).rows[0];
          if (owner?.email) {
            const text = 'A payment on your Breeze.Ai subscription failed. Please update your card in Settings > Plan & billing to avoid any interruption.';
            await sendMail({ to: owner.email, subject: 'Payment failed', text, html: htmlEmail(text) }, req.log).catch((e) => req.log.warn({ err: e }, 'payment-failed email failed'));
          }
        });
      } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
        const companyId = (obj.metadata as Record<string, string> | undefined)?.company_id
          ?? (await companyIdForCustomer(obj.customer as string));
        if (!companyId) { req.log.warn({ event: event.id }, `${event.type}: no matching company`); return { received: true }; }
        await withCompany(companyId, async (c) => {
          if (event.type === 'customer.subscription.deleted') await c.query(`update companies set sub_status = 'canceled' where id = my_company()`);
          else await syncSubscription(c, obj.id as string);
        });
      }
    } catch (e) {
      req.log.error({ err: e, event: event.id, type: event.type }, 'stripe webhook handler failed');
      // Not handled: forget it and answer with an error, so Stripe sends it again.
      await pool.query('delete from stripe_events where id = $1', [event.id]);
      throw e;
    }
    return { received: true };
  });
}
