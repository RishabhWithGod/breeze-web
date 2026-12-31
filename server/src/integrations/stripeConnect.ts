// Stripe Connect calls: a contractor's own Stripe account, set up on Stripe's pages, and payment pages that charge on
// that account directly. The money goes from the client to the contractor's account and on to their bank; the
// contractor is the seller on the client's statement. Breeze never holds it.
import { config } from '../config';

export class StripeError extends Error { constructor(message: string, public code: string, public status: number) { super(message); } }

async function call<T>(method: 'GET' | 'POST', path: string, form?: Record<string, string>, opts: { account?: string; idempotencyKey?: string } = {}): Promise<T> {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.payments.stripeSecretKey}`,
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(opts.account ? { 'Stripe-Account': opts.account } : {}),
      ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
    },
    body: form ? new URLSearchParams(form) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await r.json()) as T & { error?: { message?: string; code?: string; type?: string } };
  if (!r.ok) throw new StripeError(j.error?.message ?? 'Stripe did not answer', j.error?.code ?? j.error?.type ?? '', r.status);
  return j;
}

export interface ConnectAccount { id: string; charges_enabled: boolean; payouts_enabled: boolean; details_submitted: boolean }
export interface PaySession {
  id: string; url: string | null; status: 'open' | 'complete' | 'expired'; payment_status: 'paid' | 'unpaid' | 'no_payment_required'; amount_total: number; expires_at: number;
  payment_intent: { id: string; status: string; latest_charge?: { payment_method_details?: { type?: string } } | null } | null;
}

export const connect = {
  /** The contractor's own account: they pay Stripe's fees, see everything in their own Stripe dashboard, and Stripe carries losses. */
  createAccount: (c: { companyId: string; email: string; name: string }) => call<ConnectAccount>('POST', 'accounts', {
    'controller[fees][payer]': 'account', 'controller[losses][payments]': 'stripe', 'controller[requirement_collection]': 'stripe', 'controller[stripe_dashboard][type]': 'full',
    country: 'US', ...(c.email ? { email: c.email } : {}), 'business_profile[name]': c.name, 'metadata[company_id]': c.companyId,
  }, { idempotencyKey: `breeze-connect-${c.companyId}` }),
  getAccount: (id: string) => call<ConnectAccount>('GET', `accounts/${encodeURIComponent(id)}`),
  /** A one-time link to Stripe's own setup pages, where they enter their business and bank details. */
  accountLink: (id: string, refreshUrl: string, returnUrl: string) => call<{ url: string }>('POST', 'account_links', {
    account: id, refresh_url: refreshUrl, return_url: returnUrl, type: 'account_onboarding', 'collection_options[fields]': 'eventually_due',
  }),
  /** A payment page on the contractor's account. Cards and bank transfer show as they have them turned on in Stripe. */
  createSession: (account: string, s: { amount: number; name: string; description: string; email?: string; invoiceId: string; companyId: string; successUrl: string; cancelUrl: string }) => {
    const cents = Math.round(s.amount * 100);
    const fee = Math.round((cents * config.payments.platformFeePct) / 100);
    return call<PaySession>('POST', 'checkout/sessions', {
      mode: 'payment', success_url: s.successUrl, cancel_url: s.cancelUrl,
      'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'usd', 'line_items[0][price_data][unit_amount]': String(cents),
      'line_items[0][price_data][product_data][name]': s.name, 'payment_intent_data[description]': s.description,
      ...(fee > 0 ? { 'payment_intent_data[application_fee_amount]': String(fee) } : {}),
      ...(s.email ? { customer_email: s.email } : {}), 'metadata[invoice_id]': s.invoiceId, 'metadata[company_id]': s.companyId,
    }, { account });
  },
  getSession: (account: string, id: string) => call<PaySession>('GET', `checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent.latest_charge`, undefined, { account }),
  expireSession: (account: string, id: string) => call<PaySession>('POST', `checkout/sessions/${encodeURIComponent(id)}/expire`, {}, { account }),
};
