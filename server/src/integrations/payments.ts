// Card payments for the Breeze subscription (and, later, for customers paying invoices).
// Launch: 'manual' records the card the app collected (last 4 + brand only) and takes no money.
// After launch: set PAYMENT_PROVIDER=stripe and STRIPE_SECRET_KEY. Signup sends the buyer to Stripe's own
// hosted Checkout page (createCheckoutSession) instead of collecting a card on our page; once they're back,
// verifyCheckoutSession confirms the payment actually went through before the account is created.
import { config } from '../config';
import { bad } from '../lib/errors';

export interface ChargeInput { companyId: string; amount: number; description: string; card?: { last4: string; brand: string }; token?: string }
export interface ChargeResult { amount: number; providerId: string | null }
export interface CheckoutResult { amount: number; providerId: string; last4: string; brand: string }

async function stripe(path: string, form: Record<string, string>) {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.payments.stripeSecretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  const j = (await r.json()) as { id?: string; error?: { message: string } };
  if (!r.ok) throw bad(j.error?.message ?? 'The card was declined');
  return j;
}

async function stripeGet(path: string) {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, { headers: { Authorization: `Bearer ${config.payments.stripeSecretKey}` } });
  const j = (await r.json()) as Record<string, unknown> & { error?: { message: string } };
  if (!r.ok) throw bad(j.error?.message ?? 'Could not look up that payment');
  return j;
}

export interface RecurringLineItem { name: string; unitAmount: number; quantity: number; interval: 'month' | 'year'; plan: string }
export interface SubscriptionInfo {
  status: string; currentPeriodEnd: number | null; cardLast4: string; cardBrand: string;
  items: { quantity: number; plan: string; interval: 'month' | 'year'; unitAmount: number }[];
}

export const payments = {
  enabled: () => config.payments.provider === 'stripe' && !!config.payments.stripeSecretKey,
  async charge(input: ChargeInput): Promise<ChargeResult> {
    if (!payments.enabled()) return { amount: input.amount, providerId: null };
    if (!input.token) throw bad('Card details are missing');
    const pi = await stripe('payment_intents', {
      amount: String(Math.round(input.amount * 100)), currency: 'usd', payment_method: input.token, confirm: 'true',
      description: input.description, 'metadata[company_id]': input.companyId, 'automatic_payment_methods[enabled]': 'true', 'automatic_payment_methods[allow_redirects]': 'never',
    });
    return { amount: input.amount, providerId: pi.id ?? null };
  },
  /** A Stripe-hosted checkout page, one line item per tier for a mix-and-match signup (or just one item for a
   *  single plan). Card-only (no bank/Klarna/Link) so there's no surprise OTP step, and Managed Payments is off
   *  (it needs a product tax code we don't have). */
  async createCheckoutSession(input: { lineItems: { name: string; unitAmount: number; quantity: number }[]; successUrl: string; cancelUrl: string }): Promise<{ id: string; url: string }> {
    const form: Record<string, string> = {
      mode: 'payment',
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      'managed_payments[enabled]': 'false',
      'allowed_payment_method_types[0]': 'card',
    };
    input.lineItems.forEach((li, i) => {
      form[`line_items[${i}][quantity]`] = String(li.quantity);
      form[`line_items[${i}][price_data][currency]`] = 'usd';
      form[`line_items[${i}][price_data][unit_amount]`] = String(li.unitAmount);
      form[`line_items[${i}][price_data][product_data][name]`] = li.name;
    });
    const j = await stripe('checkout/sessions', form) as { id: string; url: string };
    return { id: j.id, url: j.url };
  },
  /** Confirms a Checkout Session someone was sent back from was really paid, and for how much, before an
   *  account gets created from it. Throws if it wasn't paid. */
  async verifyCheckoutSession(sessionId: string): Promise<CheckoutResult> {
    const s = await stripeGet(`checkout/sessions/${sessionId}?expand[]=payment_intent.latest_charge`) as {
      payment_status?: string; amount_total?: number;
      payment_intent?: { id?: string; latest_charge?: { payment_method_details?: { card?: { last4?: string; brand?: string } } } };
    };
    if (s.payment_status !== 'paid') throw bad('That payment has not completed yet');
    const card = s.payment_intent?.latest_charge?.payment_method_details?.card;
    return {
      amount: (s.amount_total ?? 0) / 100,
      providerId: s.payment_intent?.id ?? sessionId,
      last4: card?.last4 ?? '',
      brand: card?.brand ? card.brand.charAt(0).toUpperCase() + card.brand.slice(1) : '',
    };
  },
  /** One Stripe Customer per company, created the first time it's needed and reused after (the id is stored on
   *  companies.payment_customer_id by the caller). */
  async createCustomer(input: { companyId: string; email: string; name: string }): Promise<string> {
    const c = await stripe('customers', { email: input.email, name: input.name, 'metadata[company_id]': input.companyId });
    return c.id as string;
  },
  /** Stripe-hosted Checkout for the post-trial subscription (mode=subscription), one recurring line item per plan
   *  tier in use. Each tier's ad-hoc price carries `plan` in its product metadata, so the subscription items can be
   *  mapped back to our PlanKeys later (customer.subscription.updated) without guessing from the dollar amount. */
  async createSubscriptionCheckoutSession(input: {
    companyId: string; customerId: string; lineItems: RecurringLineItem[]; successUrl: string; cancelUrl: string;
  }): Promise<{ id: string; url: string }> {
    const form: Record<string, string> = {
      mode: 'subscription',
      customer: input.customerId,
      client_reference_id: input.companyId,
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      'managed_payments[enabled]': 'false',
      'allowed_payment_method_types[0]': 'card',
      'metadata[company_id]': input.companyId,
      'subscription_data[metadata][company_id]': input.companyId,
    };
    input.lineItems.forEach((li, i) => {
      form[`line_items[${i}][quantity]`] = String(li.quantity);
      form[`line_items[${i}][price_data][currency]`] = 'usd';
      form[`line_items[${i}][price_data][unit_amount]`] = String(li.unitAmount);
      form[`line_items[${i}][price_data][recurring][interval]`] = li.interval;
      form[`line_items[${i}][price_data][product_data][name]`] = li.name;
      form[`line_items[${i}][price_data][product_data][metadata][plan]`] = li.plan;
    });
    const j = await stripe('checkout/sessions', form) as { id: string; url: string };
    return { id: j.id, url: j.url };
  },
  /** The subscription's current period end, status, card on file and per-tier line items, read back from Stripe
   *  (never trust the client, or even the webhook payload's own un-expanded fields, for payment state). */
  async getSubscription(subscriptionId: string): Promise<SubscriptionInfo> {
    const s = await stripeGet(`subscriptions/${subscriptionId}?expand[]=default_payment_method&expand[]=items.data.price.product`) as {
      status: string; current_period_end?: number;
      default_payment_method?: { card?: { last4?: string; brand?: string } } | null;
      items: { data: { quantity: number; price: { unit_amount: number; recurring?: { interval?: string }; product?: { metadata?: { plan?: string } } } }[] };
    };
    const card = s.default_payment_method?.card;
    return {
      status: s.status,
      currentPeriodEnd: s.current_period_end ?? null,
      cardLast4: card?.last4 ?? '',
      cardBrand: card?.brand ? card.brand.charAt(0).toUpperCase() + card.brand.slice(1) : '',
      items: s.items.data.map((it) => ({
        quantity: it.quantity, plan: it.price.product?.metadata?.plan ?? '',
        interval: (it.price.recurring?.interval === 'year' ? 'year' : 'month'), unitAmount: it.price.unit_amount,
      })),
    };
  },
};
