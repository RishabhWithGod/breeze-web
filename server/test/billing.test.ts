// "Subscribe after the free trial" via Stripe Checkout (subscription mode) + webhooks. No Stripe test key is
// available in this environment, so Stripe's own HTTP API is mocked here (a fixed fake secret/webhook secret is
// enough — the webhook signature math is plain HMAC-SHA256 and needs no real Stripe access to verify).
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? 'postgres://breeze:breeze@localhost:5432/breeze_test';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), 'breeze-billing-test-'));
process.env.API_URL = 'http://test';
process.env.SIGNUP = 'on';
process.env.PAYMENT_PROVIDER = 'stripe';
process.env.STRIPE_SECRET_KEY = 'sk_test_fake_for_tests_only';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_fake_for_tests_only';
delete process.env.SMTP_URL;

const { buildApp } = await import('../src/app');
const { pool, systemTx } = await import('../src/db/pool');
const { migrate } = await import('../src/db/migrate');
const { outbox } = await import('../src/lib/mail');
type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;

function client(cookie = '') {
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({
      method: method as never, url: '/api' + url,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = r.headers['set-cookie'];
    if (set) cookie = String(Array.isArray(set) ? set[0] : set).split(';')[0];
    const json = r.body && r.headers['content-type']?.toString().includes('json') ? JSON.parse(r.body) : r.body;
    return { status: r.statusCode, body: json, raw: r };
  };
  const ok = async (method: string, url: string, body?: unknown) => {
    const r = await call(method, url, body);
    if (r.status >= 400) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return { call, ok, get: (u: string) => ok('GET', u), post: (u: string, b?: unknown) => ok('POST', u, b ?? {}) };
}

// Signups always pay up front now (no more no-card trial signup), so every fixture here registers with a card;
// tests that need to exercise the "existing trialing company" conversion flow flip sub_status back to trialing
// afterward with a direct DB update, the same way the other tests here already force sub_status to 'active'.
const signup = (email: string, planSeats: Record<string, number> = { growth: 5 }) => ({
  planSeats, cycle: 'monthly', sampleData: false,
  user: { name: 'Pat Owner', email, password: 'correct-horse-1', title: 'Owner' },
  company: { name: `Co ${email}`, phone: '555', email, address: '1 Main', city: 'Columbus', state: 'OH', zip: '43215', licenseNo: 'EC-1' },
  termsSigner: 'Pat Owner', card: { last4: '4242', brand: 'Visa' }, paymentToken: 'tok_test',
});
const markTrialing = (email: string) => systemTx((c) => c.query(
  `update companies set sub_status = 'trialing', trial_ends_at = now() + interval '14 days', card_last4 = '', card_brand = ''
     where id = (select company_id from users where lower(email) = lower($1))`, [email],
));

const invite = async (owner: ReturnType<typeof client>, name: string, email: string, role: string) => {
  await owner.post('/members/invite', { name, email, role, hourlyCost: 30 });
  const tokenMatch = outbox.find((x) => x.to === email)!.text.match(/token=([\w-]+)/)!;
  const c = client();
  await c.post('/auth/accept-invite', { token: tokenMatch[1], password: 'field-password-1' });
  return c;
};

/** A fake Stripe. Only the handful of calls payments.ts actually makes. */
let subscriptionFixture = { status: 'active', current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, planSeats: { growth: 5 } as Record<string, number>, interval: 'month', last4: '4242', brand: 'visa' };
const fetchCalls: { url: string; method: string }[] = [];
const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
  fetchCalls.push({ url, method: init?.method ?? 'GET' });
  const u = new URL(url);
  const json = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;
  if (u.pathname === '/v1/customers') return json({ id: 'cus_test_1' });
  if (u.pathname === '/v1/payment_intents') return json({ id: 'pi_test_1' });
  if (u.pathname === '/v1/checkout/sessions') return json({ id: 'cs_test_1', url: 'https://checkout.stripe.com/test_session_1' });
  if (u.pathname.startsWith('/v1/subscriptions/')) {
    const f = subscriptionFixture;
    const items = Object.entries(f.planSeats).map(([plan, qty]) => ({
      quantity: qty, price: { unit_amount: 1000, recurring: { interval: f.interval }, product: { metadata: { plan } } },
    }));
    return json({ status: f.status, current_period_end: f.current_period_end, default_payment_method: { card: { last4: f.last4, brand: f.brand } }, items: { data: items } });
  }
  return json({ error: { message: `unmocked path ${u.pathname}` } }, false);
});

beforeAll(async () => {
  vi.stubGlobal('fetch', fakeFetch);
  await pool.query('drop schema public cascade; create schema public;');
  await migrate(() => {});
  app = await buildApp({ logger: false });
});
afterAll(async () => { vi.unstubAllGlobals(); await app?.close(); await pool.end(); });
afterEach(() => { fetchCalls.length = 0; });

function stripeEvent(id: string, type: string, object: Record<string, unknown>) {
  const body = JSON.stringify({ id, type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', 'whsec_test_fake_for_tests_only').update(`${t}.${body}`).digest('hex');
  return { body, header: `t=${t},v1=${sig}` };
}

describe('subscribe after the free trial (Stripe)', () => {
  it('checkout returns a url only for a trialing company, Owner/Admin only, 403/400 otherwise', async () => {
    const O = client();
    await O.post('/auth/register', signup('bill-owner-1@test.dev'));
    await markTrialing('bill-owner-1@test.dev');
    const J = await invite(O, 'Jo Journeyman', 'bill-j-1@test.dev', 'Journeyman');

    expect((await J.call('POST', '/account/checkout')).status).toBe(403);
    const r = await O.post('/account/checkout');
    expect(r.url).toBe('https://checkout.stripe.com/test_session_1');
    expect(fetchCalls.some((c) => c.url.includes('/v1/customers') && c.method === 'POST')).toBe(true);
    expect(fetchCalls.some((c) => c.url.includes('/v1/checkout/sessions') && c.method === 'POST')).toBe(true);

    const co = await systemTx((c) => c.query(`select payment_customer_id from companies where id = (select company_id from users where lower(email) = lower($1))`, ['bill-owner-1@test.dev']));
    expect(co.rows[0].payment_customer_id).toBe('cus_test_1');

    // Reusing the stored customer id: a second checkout call must not create another customer.
    fetchCalls.length = 0;
    await O.post('/account/checkout');
    expect(fetchCalls.some((c) => c.url.includes('/v1/customers'))).toBe(false);
  });

  it('refuses checkout once the subscription is already active', async () => {
    const O = client();
    await O.post('/auth/register', signup('bill-owner-2@test.dev'));
    await systemTx((c) => c.query(`update companies set sub_status = 'active' where id = (select company_id from users where lower(email) = lower($1))`, ['bill-owner-2@test.dev']));
    const r = await O.call('POST', '/account/checkout');
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/already active/i);
  });

  it('webhook: checkout.session.completed activates the right company, with the real plan mix and a receipt', async () => {
    const O = client();
    await O.post('/auth/register', signup('bill-owner-3@test.dev', { basic: 2, growth: 3 }));
    const companyId = (await systemTx((c) => c.query(`select company_id from users where lower(email) = lower($1)`, ['bill-owner-3@test.dev']))).rows[0].company_id as string;
    subscriptionFixture = { ...subscriptionFixture, planSeats: { basic: 2, growth: 3 } };

    const { body, header } = stripeEvent('evt_test_1', 'checkout.session.completed', { metadata: { company_id: companyId }, subscription: 'sub_test_1' });
    const res = await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': header }, payload: body });
    expect(res.statusCode).toBe(200);

    const co = (await systemTx((c) => c.query('select sub_status, trial_ends_at, plan, seats, plan_seats, card_last4 from companies where id = $1', [companyId]))).rows[0];
    expect(co.sub_status).toBe('active');
    expect(co.trial_ends_at).toBeNull();
    expect(co.seats).toBe(5);
    expect(co.plan_seats).toEqual({ basic: 2, growth: 3 });
    expect(co.card_last4).toBe('4242');
    const receipts = await systemTx((c) => c.query('select * from receipts where company_id = $1', [companyId]));
    expect(receipts.rowCount).toBe(2); // the signup payment and this one
    expect(outbox.some((x) => x.to === 'bill-owner-3@test.dev' && /subscription active/i.test(x.subject))).toBe(true);
  });

  it('webhook: a replayed event.id is a no-op the second time', async () => {
    const O = client();
    await O.post('/auth/register', signup('bill-owner-4@test.dev'));
    const companyId = (await systemTx((c) => c.query(`select company_id from users where lower(email) = lower($1)`, ['bill-owner-4@test.dev']))).rows[0].company_id as string;
    subscriptionFixture = { ...subscriptionFixture, planSeats: { growth: 5 } };
    const { body, header } = stripeEvent('evt_test_replay', 'checkout.session.completed', { metadata: { company_id: companyId }, subscription: 'sub_test_2' });
    await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': header }, payload: body });
    const once = (await systemTx((c) => c.query('select count(*)::int n from receipts where company_id = $1', [companyId]))).rows[0].n;
    await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': header }, payload: body });
    const twice = (await systemTx((c) => c.query('select count(*)::int n from receipts where company_id = $1', [companyId]))).rows[0].n;
    expect(twice).toBe(once);
  });

  it('webhook: rejects a bad signature', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=not-the-right-signature' }, payload: JSON.stringify({ id: 'evt_bad', type: 'checkout.session.completed', data: { object: {} } }) });
    expect(res.statusCode).toBe(400);
  });

  it('webhook: invoice.paid extends the renewal and adds a receipt; invoice.payment_failed flags the company and emails the owner', async () => {
    const O = client();
    await O.post('/auth/register', signup('bill-owner-5@test.dev'));
    const companyId = (await systemTx((c) => c.query(`select company_id from users where lower(email) = lower($1)`, ['bill-owner-5@test.dev']))).rows[0].company_id as string;
    await systemTx((c) => c.query(`update companies set payment_customer_id = 'cus_test_5', sub_status = 'active' where id = $1`, [companyId]));
    subscriptionFixture = { ...subscriptionFixture, planSeats: { growth: 5 } };

    const paid = stripeEvent('evt_test_paid', 'invoice.paid', { customer: 'cus_test_5', subscription: 'sub_test_5', amount_paid: 50000 });
    await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': paid.header }, payload: paid.body });
    const receipts = await systemTx((c) => c.query('select amount from receipts where company_id = $1', [companyId]));
    expect(receipts.rows.some((r: { amount: number }) => Number(r.amount) === 500)).toBe(true);

    const failed = stripeEvent('evt_test_failed', 'invoice.payment_failed', { customer: 'cus_test_5' });
    await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': failed.header }, payload: failed.body });
    const co = (await systemTx((c) => c.query('select payment_past_due from companies where id = $1', [companyId]))).rows[0];
    expect(co.payment_past_due).toBe(true);
    expect(outbox.some((x) => x.to === 'bill-owner-5@test.dev' && /payment failed/i.test(x.subject))).toBe(true);
  });

  it('webhook: customer.subscription.deleted shows as canceled in the app', async () => {
    const O = client();
    await O.post('/auth/register', signup('bill-owner-6@test.dev'));
    const companyId = (await systemTx((c) => c.query(`select company_id from users where lower(email) = lower($1)`, ['bill-owner-6@test.dev']))).rows[0].company_id as string;
    await systemTx((c) => c.query(`update companies set payment_customer_id = 'cus_test_6', sub_status = 'active' where id = $1`, [companyId]));
    const del = stripeEvent('evt_test_deleted', 'customer.subscription.deleted', { id: 'sub_test_6', customer: 'cus_test_6', metadata: { company_id: companyId } });
    await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': del.header }, payload: del.body });
    const co = (await systemTx((c) => c.query('select sub_status from companies where id = $1', [companyId]))).rows[0];
    expect(co.sub_status).toBe('canceled');
  });
});
