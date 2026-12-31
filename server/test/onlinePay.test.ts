// Clients paying invoices online into the contractor's own Stripe account. Stripe's HTTP API is faked here.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? 'postgres://breeze:breeze@localhost:5432/breeze_test';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), 'breeze-pay-test-'));
process.env.API_URL = 'http://test';
process.env.SIGNUP = 'on';
process.env.PAYMENT_PROVIDER = 'stripe';
process.env.ONLINE_PAYMENTS = 'on';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_for_tests_only';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_platform_fake';
process.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'whsec_connect_fake';
delete process.env.SMTP_URL;

const { buildApp } = await import('../src/app');
const { pool, systemTx } = await import('../src/db/pool');
const { migrate } = await import('../src/db/migrate');
const { outbox } = await import('../src/lib/mail');
const { checkWaiting } = await import('../src/services/onlinePay');
let app: Awaited<ReturnType<typeof buildApp>>;

const stripe = {
  charges: false, n: 0, down: false,
  sessions: new Map<string, { id: string; url: string; status: string; payment_status: string; amount_total: number; expires_at: number; account: string; form: URLSearchParams; payment_intent: unknown }>(),
  calls: [] as { path: string; method: string; account?: string; form: URLSearchParams }[],
};
const fakeFetch = vi.fn(async (url: string, init: RequestInit = {}) => {
  const path = new URL(url).pathname.replace('/v1/', ''), h = init.headers as Record<string, string>, form = new URLSearchParams(String(init.body ?? ''));
  const account = h['Stripe-Account'];
  stripe.calls.push({ path, method: init.method ?? 'GET', account, form });
  const json = (b: unknown, status = 200) => ({ ok: status < 400, status, json: async () => b }) as Response;
  if (stripe.down) return json({ error: { message: 'secret stripe wording' } }, 500);
  if (path === 'payment_intents') return json({ id: 'pi_signup' });
  if (path === 'accounts' || path.startsWith('accounts/')) return json({ id: 'acct_1', charges_enabled: stripe.charges, payouts_enabled: stripe.charges, details_submitted: stripe.charges });
  if (path === 'account_links') return json({ url: 'https://connect.stripe.com/setup/1' });
  if (path === 'checkout/sessions') {
    const id = `cs_${++stripe.n}`;
    const s = { id, url: `https://checkout.stripe.com/${id}`, status: 'open', payment_status: 'unpaid', amount_total: Number(form.get('line_items[0][price_data][unit_amount]')), expires_at: Math.floor(Date.now() / 1000) + 86400, account, form, payment_intent: null };
    stripe.sessions.set(id, s);
    return json(s);
  }
  const s = stripe.sessions.get(path.split('/')[2]);
  if (!s || s.account !== account) return json({ error: { message: 'No such session', code: 'resource_missing' } }, 404);
  if (path.endsWith('/expire')) { if (s.status !== 'open') return json({ error: { message: 'not open' } }, 400); s.status = 'expired'; }
  return json(s);
});
const pay = (id: string, type = 'card') => Object.assign(stripe.sessions.get(id)!, { status: 'complete', payment_status: 'paid', payment_intent: { id: `pi_${id}`, status: 'succeeded', latest_charge: { payment_method_details: { type } } } });

let cookie = '';
const call = async (method: string, url: string, body?: unknown) => {
  const r = await app.inject({ method: method as never, url: '/api' + url, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, payload: body === undefined ? undefined : JSON.stringify(body) });
  const set = r.headers['set-cookie'];
  if (set) cookie = String(Array.isArray(set) ? set[0] : set).split(';')[0];
  return { status: r.statusCode, headers: r.headers, body: r.headers['content-type']?.toString().includes('json') ? JSON.parse(r.body) : r.body };
};
const ok = async (m: string, u: string, b?: unknown) => { const r = await call(m, u, b); if (r.status >= 400) throw new Error(`${m} ${u} ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const event = (secret: string, e: object) => {
  const payload = JSON.stringify(e), t = Math.floor(Date.now() / 1000);
  return app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex')}` }, payload });
};
const invoice = async (amount: number) => {
  const client = (await ok('GET', '/clients'))[0];
  const inv = await ok('POST', '/invoices', { clientId: client.id, issueDate: '2026-12-01', dueDate: '2026-12-31', lines: [{ id: 'l1', description: 'Panel upgrade', qty: 1, unitPrice: amount }], status: 'Sent' });
  return inv.id as string;
};
const link = async (id: string) => ((await ok('GET', `/invoices/${id}/pay-link`)).url as string | null)?.replace('http://test/api', '') ?? null;
const get = async (id: string) => ok('GET', `/invoices/${id}`);

beforeAll(async () => {
  vi.stubGlobal('fetch', fakeFetch);
  await pool.query('drop schema public cascade; create schema public;');
  await migrate(() => {});
  app = await buildApp({ logger: false });
  await ok('POST', '/auth/register', { planSeats: { growth: 5 }, cycle: 'monthly', sampleData: false, user: { name: 'Pat Owner', email: 'pay@test.dev', password: 'correct-horse-1', title: 'Owner' },
    company: { name: 'Spark <Co>', phone: '555', email: 'office@spark.dev', address: '1 Main', city: 'Columbus', state: 'OH', zip: '43215', licenseNo: 'EC-1' }, termsSigner: 'Pat Owner', card: { last4: '4242', brand: 'Visa' }, paymentToken: 'tok' });
  await ok('POST', '/clients', { name: 'Big GC', email: 'ap@biggc.dev' });
});
afterAll(async () => { vi.unstubAllGlobals(); await app?.close(); await pool.end(); });

describe('clients pay invoices online', () => {
  it('stays hidden until the operator turns it on, even with Stripe set up for subscriptions', async () => {
    const { config } = await import('../src/config');
    config.payments.onlineInvoices = false;
    try {
      const before = stripe.calls.length;
      expect(await ok('GET', '/integrations/payments')).toMatchObject({ available: false, cards: true, connected: false });
      expect((await call('POST', '/integrations/payments/connect')).status).toBe(400);
      expect(await link(await invoice(20))).toBeNull();
      expect(stripe.calls).toHaveLength(before);
    } finally { config.payments.onlineInvoices = true; }
  });

  it('connects the company to its own Stripe account, and offers no link before that', async () => {
    const id = await invoice(10);
    expect(await link(id)).toBeNull();
    expect(await ok('GET', '/integrations/payments')).toMatchObject({ available: true, started: false, connected: false });
    expect((await ok('POST', '/integrations/payments/connect')).url).toBe('https://connect.stripe.com/setup/1');
    const made = stripe.calls.find((c) => c.path === 'accounts')!.form;
    expect(made.get('controller[fees][payer]')).toBe('account');
    expect(await link(id)).toBeNull();
    stripe.charges = true;
    expect(await ok('GET', '/integrations/payments')).toMatchObject({ started: true, connected: true, payouts: true });
    expect(await link(id)).toContain('/public/pay/');
    await ok('POST', '/integrations/payments/connect');
    expect(stripe.calls.filter((c) => c.path === 'accounts')).toHaveLength(1); // the same account, not a second one
  });

  it('takes a payment on the contractor\'s account and marks the invoice paid once', async () => {
    const id = await invoice(1234.5);
    const sent = await ok('POST', `/invoices/${id}/send`, { to: 'ap@biggc.dev' });
    expect(sent.status).toBe('Sent');
    expect(outbox.find((m) => m.to === 'ap@biggc.dev')!.text).toContain('Pay online by card or bank transfer: http://test/api/public/pay/');
    const url = (await link(id))!;
    const page = await call('GET', url);
    expect(page.body).toContain('$1,234.50');
    expect(page.body).toContain('Spark &#60;Co&#62;');
    const go = await call('GET', `${url}/go`);
    expect(go.headers.location).toBe('https://checkout.stripe.com/cs_1');
    const s = stripe.sessions.get('cs_1')!;
    expect([s.account, s.amount_total, s.form.get('payment_intent_data[application_fee_amount]')]).toEqual(['acct_1', 123450, null]);
    expect((await call('GET', `${url}/go`)).headers.location).toBe('https://checkout.stripe.com/cs_1'); // opening it twice is one page
    // Coming back without paying records nothing, whatever the address says.
    await call('GET', `${url}/done?session_id=cs_1`);
    expect((await get(id)).status).toBe('Sent');
    pay('cs_1');
    expect((await call('GET', `${url}/done?session_id=cs_1`)).body).toContain('Thank you');
    expect((await event('whsec_connect_fake', { id: 'evt_1', type: 'checkout.session.completed', account: 'acct_1', data: { object: { id: 'cs_1' } } })).statusCode).toBe(200);
    await checkWaiting(console as never);
    expect(await get(id)).toMatchObject({ status: 'Paid', amountPaid: 1234.5 });
    const paid = await ok('GET', `/payments?entityType=invoice&entityId=${id}`);
    expect(paid).toHaveLength(1);
    expect(paid[0].method).toBe('Card (online)');
    expect(outbox.filter((m) => m.to === 'office@spark.dev' && /Payment received/.test(m.subject))).toHaveLength(1);
    expect((await call('POST', `/invoices/${id}/status`, { status: 'Sent' })).body.error).toMatch(/paid online/);
    expect((await call('GET', `${url}/go`)).headers.location).toBe(`http://test/api${url}`);
  });

  it('waits for a bank transfer to clear, and finds out even without a webhook', async () => {
    const id = await invoice(500), url = (await link(id))!;
    await call('GET', `${url}/go`);
    const sid = [...stripe.sessions.keys()].at(-1)!;
    Object.assign(stripe.sessions.get(sid)!, { status: 'complete', payment_intent: { id: 'pi_ach', status: 'processing' } });
    expect((await call('GET', `${url}/done?session_id=${sid}`)).body).toContain('few business days');
    expect((await get(id)).status).toBe('Sent');
    expect((await call('GET', url)).body).not.toContain('Pay now');
    pay(sid, 'us_bank_account');
    await checkWaiting(console as never);
    expect((await get(id)).status).toBe('Paid');
    expect((await ok('GET', `/payments?entityType=invoice&entityId=${id}`))[0].method).toBe('ACH / bank transfer (online)');
  });

  it('asks only for what is still owed, and closes the old page', async () => {
    const id = await invoice(1000), url = (await link(id))!;
    await call('GET', `${url}/go`);
    const first = [...stripe.sessions.keys()].at(-1)!;
    await ok('POST', `/invoices/${id}/payments`, { amount: 400, method: 'Check' });
    expect(stripe.sessions.get(first)!.status).toBe('expired');
    await call('GET', `${url}/go`);
    expect([...stripe.sessions.values()].at(-1)!.amount_total).toBe(60000);
    await ok('POST', `/invoices/${id}/status`, { status: 'Void' });
    expect((await call('GET', url)).body).toContain('not available');
  });

  it('never lets a connected account touch a Breeze subscription, and asks Stripe to retry what failed', async () => {
    const co = (await systemTx((c) => c.query(`select id from companies`))).rows[0].id;
    await systemTx((c) => c.query(`update companies set sub_status = 'canceled'`));
    const r = await event('whsec_connect_fake', { id: 'evt_x', type: 'checkout.session.completed', account: 'acct_1', data: { object: { id: 'cs_evil', subscription: 'sub_1', metadata: { company_id: co } } } });
    expect(r.statusCode).toBe(200);
    expect((await systemTx((c) => c.query(`select sub_status from companies`))).rows[0].sub_status).toBe('canceled');
    expect((await event('whsec_wrong', { id: 'evt_y', type: 'x', data: { object: {} } })).statusCode).toBe(400);
    const id = await invoice(20), url = (await link(id))!;
    await call('GET', `${url}/go`);
    const sid = [...stripe.sessions.keys()].at(-1)!;
    pay(sid);
    stripe.down = true;
    const e = { id: 'evt_z', type: 'checkout.session.completed', account: 'acct_1', data: { object: { id: sid } } };
    expect((await event('whsec_connect_fake', e)).statusCode).toBeGreaterThanOrEqual(500);
    stripe.down = false;
    expect((await event('whsec_connect_fake', e)).statusCode).toBe(200);
    expect((await get(id)).status).toBe('Paid');
  });

  it('shows plain words when Stripe is down, and stops when turned off', async () => {
    const id = await invoice(30), url = (await link(id))!;
    stripe.down = true;
    const r = await call('GET', `${url}/go`);
    expect(r.body).toContain('try again in a few minutes');
    expect(r.body).not.toContain('secret stripe wording');
    stripe.down = false;
    await ok('POST', '/integrations/payments/disconnect');
    expect(await link(id)).toBeNull();
    expect((await call('GET', url)).body).toContain('not available');
  });
});
