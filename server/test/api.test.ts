// End-to-end tests against a real Postgres (DATABASE_URL_TEST, default postgres://breeze:breeze@localhost:5432/breeze_test).
// The database is wiped and migrated first. Connect as a non-superuser so row-level security is really enforced.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { localClock } from '@shared/timeRules';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';

process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? 'postgres://breeze:breeze@localhost:5432/breeze_test';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), 'breeze-test-'));
process.env.API_URL = 'http://test';
process.env.AI_INTERNAL_SECRET = 'test-secret';
process.env.SIGNUP = 'on';
delete process.env.SMTP_URL;

const { buildApp } = await import('../src/app');
const { pool, systemTx } = await import('../src/db/pool');
const { migrate } = await import('../src/db/migrate');
const { outbox } = await import('../src/lib/mail');
const { startSimulator } = await import('../src/ai/simulator');
const { buildSeed } = await import('@shared/seed');
const { jobFinancials, payAppMath, estimateTotals } = await import('@shared/calc');
type App = Awaited<ReturnType<typeof buildApp>>;

let app: App;
let stopSim: () => void;

/** A signed-in client: keeps the session cookie between calls. */
function client(cookie = '') {
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const isBuf = Buffer.isBuffer(body);
    const r = await app.inject({
      method: method as never, url: '/api' + url,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': isBuf ? 'application/pdf' : 'application/json' } : {}), ...headers },
      payload: body === undefined ? undefined : isBuf ? body : JSON.stringify(body),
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
  return { call, ok, get: (u: string) => ok('GET', u), post: (u: string, b?: unknown) => ok('POST', u, b ?? {}), patch: (u: string, b: unknown) => ok('PATCH', u, b), del: (u: string) => ok('DELETE', u) };
}

const signup = (email: string, sampleData: boolean, card = true) => ({
  planSeats: { platinum: 12 }, cycle: 'monthly', sampleData,
  user: { name: 'Pat Owner', email, password: 'correct-horse-1', title: 'Owner' },
  company: { name: `Co ${email}`, phone: '555', email, address: '1 Main', city: 'Columbus', state: 'OH', zip: '43215', licenseNo: 'EC-1' },
  termsSigner: 'Pat Owner', ...(card ? { card: { last4: '4242', brand: 'Visa' } } : {}),
});

beforeAll(async () => {
  await pool.query('drop schema public cascade; create schema public;');
  await migrate(() => {});
  app = await buildApp({ logger: false });
  stopSim = startSimulator({ info() {}, warn() {}, error: console.error, debug() {} } as never, 200);
});
afterAll(async () => { stopSim?.(); await app?.close(); await pool.end(); });

const A = client();
const B = client();
let sample: ReturnType<typeof client>;

describe('auth and accounts', () => {
  it('registers, reads the session, signs out and back in', async () => {
    // Signups always pay up front now (no more no-card trial signup), so register with a card, then simulate
    // an existing trialing company with a direct DB update, to keep /account/activate's conversion path covered.
    await A.post('/auth/register', signup('a@test.dev', false));
    await systemTx((c) => c.query(`update companies set sub_status = 'trialing', trial_ends_at = now() + interval '14 days', card_last4 = '', card_brand = ''
      where id = (select company_id from users where lower(email) = lower($1))`, ['a@test.dev']));
    expect((await A.get('/auth/session')).user.email).toBe('a@test.dev');
    // Who is signed in must never be cached by a browser or a control panel's proxy.
    expect((await A.call('GET', '/auth/session')).raw.headers['cache-control']).toBe('private, no-store');
    expect((await A.get('/commodities')).length).toBeGreaterThan(20);
    expect(await A.get('/auth/email-available?email=A@test.dev')).toBe(false);
    await A.post('/auth/logout');
    expect((await A.call('GET', '/members')).status).toBe(401);
    expect((await A.call('POST', '/auth/login', { email: 'a@test.dev', password: 'nope' })).body.field).toBe('password');
    await A.post('/auth/login', { email: 'a@test.dev', password: 'correct-horse-1' });
    const activated = await A.post('/account/activate', { card: { last4: '1111', brand: 'Visa' } });
    expect(activated.subscription.status).toBe('active');
    expect(activated.receipts.length).toBe(2); // the signup payment and this one
  });

  it('refuses a duplicate email and bad input', async () => {
    expect((await B.call('POST', '/auth/register', signup('a@test.dev', false))).status).toBe(400);
    expect((await B.call('POST', '/auth/register', { ...signup('x@test.dev', false), user: { name: '', email: 'bad', password: '1' } })).status).toBe(400);
  });

  it('refuses sign-ups when SIGNUP=off, and still signs people in', async () => {
    process.env.SIGNUP = 'off';
    try {
      expect((await B.call('POST', '/auth/register', signup('closed@test.dev', false))).status).toBe(403);
      expect((await B.call('POST', '/auth/login', { email: 'a@test.dev', password: 'nope' })).status).not.toBe(403);
    } finally { process.env.SIGNUP = 'on'; }
  });

  it('resets a password by email link', async () => {
    await B.post('/auth/forgot-password', { email: 'a@test.dev' });
    const token = outbox[0].text.match(/token=([\w-]+)/)![1];
    await B.post('/auth/reset-password', { token, password: 'new-password-2' });
    expect((await B.call('POST', '/auth/reset-password', { token, password: 'again-again' })).status).toBe(400);
    await A.post('/auth/login', { email: 'a@test.dev', password: 'new-password-2' });
  });

  it('changes the password when signed in and signs out other devices', async () => {
    const other = client();
    await other.post('/auth/login', { email: 'a@test.dev', password: 'new-password-2' });
    expect((await A.call('POST', '/auth/change-password', { current: 'wrong-one-1', password: 'brand-new-3' })).body.field).toBe('current');
    expect((await A.call('POST', '/auth/change-password', { current: 'new-password-2', password: 'short' })).body.field).toBe('password');
    expect((await A.call('POST', '/auth/change-password', { current: 'new-password-2', password: 'new-password-2' })).body.field).toBe('password');
    expect(await A.post('/auth/change-password', { current: 'new-password-2', password: 'brand-new-3' })).toBe(true);
    expect(outbox[0]).toMatchObject({ to: 'a@test.dev', subject: 'Your Breeze.Ai password was changed' });
    // This device stays signed in; the other one is signed out.
    expect((await A.get('/auth/session')).user.email).toBe('a@test.dev');
    expect((await other.call('GET', '/account')).status).toBe(401);
    expect((await other.call('POST', '/auth/login', { email: 'a@test.dev', password: 'new-password-2' })).status).toBe(400);
    await other.post('/auth/login', { email: 'a@test.dev', password: 'brand-new-3' });
  });
});

describe('sample workspace', () => {
  it('loads the same data the browser demo has, with matching totals', async () => {
    sample = client();
    await sample.post('/auth/register', signup('owner@sample.dev', true));
    const db = await sample.get('/snapshot');
    const seed = buildSeed();
    for (const k of ['members', 'clients', 'projects', 'takeoffs', 'estimates', 'jobs', 'tasks', 'changeOrders', 'timeEntries', 'invoices', 'payApps', 'purchaseOrders', 'bills', 'dailyReports', 'tmTickets', 'permits', 'commodities', 'assemblies'] as const) {
      expect(db[k].length, k).toBe(seed[k].length);
    }
    // Business math on server data matches the browser's to the cent.
    const total = (d: typeof seed) => d.estimates.reduce((a, e) => a + estimateTotals(e).total, 0);
    expect(total(db)).toBeCloseTo(total(seed), 2);
    for (const j of seed.jobs) {
      const sj = db.jobs.find((x: { number: string }) => x.number === j.number);
      expect(jobFinancials(db, sj).value).toBeCloseTo(jobFinancials(seed, j).value, 2);
    }
    expect(db.dailyReports[0].photos[0].dataUrl).toMatch(/^http:\/\/test\/api\/files\//);
    const file = await app.inject({ method: 'GET', url: db.dailyReports[0].photos[0].dataUrl.replace('http://test', '') });
    expect(file.statusCode).toBe(200);
  });

  it('keeps companies apart', async () => {
    const theirs = await sample.get('/jobs');
    expect((await A.call('GET', `/jobs/${theirs[0].id}`)).status).toBe(404);
    expect((await A.call('PATCH', `/jobs/${theirs[0].id}`, { name: 'x' })).status).toBe(404);
    expect((await A.get('/jobs')).length).toBe(0);
    // Even a raw query with no company set sees nothing.
    expect((await pool.query('select count(*)::int n from jobs')).rows[0].n).toBe(0);
  });
});

describe('estimating to billing', () => {
  let clientId: string, projectId: string, estimateId: string, jobId: string;

  it('creates a client, project, estimate and wins it', async () => {
    clientId = (await A.post('/clients', { name: 'Ruscilli', email: 'gc@ruscilli.dev' })).id;
    projectId = (await A.post('/projects', { clientId, name: 'Clinic', status: 'Bidding' })).id;
    const e = await A.post('/estimates', { projectId, title: 'Base bid' });
    expect(e.number).toBe('EST-1001');
    estimateId = e.id;
    await A.patch(`/estimates/${e.id}`, { lines: [
      { id: 'l1', section: 'Devices', description: 'Duplex receptacle', commodityId: null, qty: 100, unit: 'EA', unitCost: 12, laborHours: 0.5 },
      { id: 'l2', section: 'Wire', description: '#12 THHN', commodityId: null, qty: 5000, unit: 'FT', unitCost: 0.2, laborHours: 0.005, factor: 'ceiling12' },
    ] });
    expect((await A.call('POST', `/estimates/${e.id}/outcome`, { won: false })).body.field).toBe('reason');
    expect((await A.post(`/estimates/${e.id}/outcome`, { won: true })).status).toBe('Approved');
    expect((await A.post(`/estimates/${e.id}/duplicate`)).number).toBe('EST-1002');
  });

  it('turns it into a job with an SOV and bills pay apps with retainage', async () => {
    const j = await A.post('/jobs', { name: 'Clinic', projectId, estimateIds: [estimateId], startDate: '2026-11-01', endDate: '2027-02-01', type: 'Commercial' });
    jobId = j.id;
    expect(j.number).toBe('JOB-001');
    expect((await A.get(`/projects/${projectId}`)).status).toBe('Active');
    expect((await A.call('PATCH', `/estimates/${estimateId}`, { lines: [] })).status).toBe(400);
    const withSov = await A.post(`/jobs/${jobId}/sov`, { retainagePct: 10 });
    expect(withSov.sov.length).toBeGreaterThan(2);
    const contract = withSov.sov.reduce((a: number, l: { scheduledValue: number }) => a + l.scheduledValue, 0);

    const pa1 = await A.post('/pay-apps', { jobId });
    expect((await A.call('POST', '/pay-apps', { jobId })).status).toBe(400); // one draft at a time
    const half = withSov.sov.map((l: { id: string; scheduledValue: number }) => ({ sovId: l.id, thisPeriod: Math.round(l.scheduledValue * 50) / 100 }));
    expect((await A.call('PATCH', `/pay-apps/${pa1.id}`, { lines: [{ sovId: withSov.sov[0].id, thisPeriod: withSov.sov[0].scheduledValue * 2 }] })).status).toBe(400);
    await A.patch(`/pay-apps/${pa1.id}`, { lines: half });
    await A.post(`/pay-apps/${pa1.id}/status`, { status: 'Submitted' });
    const paid = await A.post(`/pay-apps/${pa1.id}/status`, { status: 'Paid' });
    expect(paid.paidAt).toBeTruthy();

    // Approved change order shows up as its own SOV line on the next application.
    const co = await A.post('/change-orders', { data: { jobId, title: 'Extra circuits', materials: [{ id: 'm1', description: 'Wire', qty: 100, unit: 'FT', unitCost: 1 }], laborHours: 4, laborRate: 50, markupPct: 10 }, submit: true });
    await A.post(`/change-orders/${co.id}/status`, { status: 'Approved' });
    const pa2 = await A.post('/pay-apps', { jobId });
    await A.patch(`/pay-apps/${pa2.id}`, { lines: [{ sovId: `co:${co.id}`, thisPeriod: 330 }], releaseRetainage: true });
    const db = { changeOrders: await A.get('/change-orders'), payApps: await A.get('/pay-apps') };
    const job = await A.get(`/jobs/${jobId}`);
    const m = payAppMath(db, job, db.payApps.find((p: { id: string }) => p.id === pa2.id));
    expect(m.contractSum).toBeCloseTo(contract + 330, 2);
    expect(m.retainage).toBe(0);
    const pdf = await A.call('GET', `/pay-apps/${pa2.id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.raw.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
    const sent = await A.post(`/pay-apps/${pa2.id}/send`, {});
    expect(sent.status).toBe('Submitted');
    const link = outbox[0].text.match(/(http:\/\/test\/api\/public\/payapp\/\S+\.pdf)/)![1];
    const pub = await app.inject({ method: 'GET', url: link.replace('http://test', '') });
    expect(pub.statusCode).toBe(200);
    expect(pub.headers['content-type']).toBe('application/pdf');
    expect(pub.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('invoices, emails, marks paid and queues QuickBooks sync', async () => {
    const inv = await A.post('/invoices', { data: { clientId, jobId, lines: [{ id: 'i1', description: 'Service call', qty: 2, unitPrice: 150 }], taxPct: 7, issueDate: '2026-11-01', dueDate: '2026-12-01', status: 'Draft', notes: '' } });
    expect(inv.number).toBe('INV-1001');
    const sent = await A.post(`/invoices/${inv.id}/send`, { message: 'Thanks for the work.' });
    expect(sent.status).toBe('Sent');
    // No SMTP here: it's marked sent, and the screen gets the link to send by hand.
    expect(sent).toMatchObject({ emailed: false, to: 'gc@ruscilli.dev' });
    expect(sent.link).toMatch(/^http:\/\/test\/api\/public\/invoice\/\S+\.pdf$/);
    expect(outbox[0].to).toBe('gc@ruscilli.dev');
    expect(outbox[0].text).toContain('Thanks for the work.');
    expect((await A.call('POST', `/invoices/${inv.id}/send`, { to: 'not-an-email' })).body.field).toBe('to');
    const paid = await A.post(`/invoices/${inv.id}/status`, { status: 'Paid' });
    expect(paid.paidAt).toBeTruthy();
    const pays = await A.get(`/payments?entityType=invoice&entityId=${inv.id}`);
    expect(pays[0].amount).toBeCloseTo(321, 2);
    expect((await A.get('/integrations/quickbooks')).pending).toBeGreaterThan(0);
  });

  it('runs purchasing: PO, delivery, supplier bill', async () => {
    const po = await A.post('/purchase-orders', { data: { jobId, supplier: 'Graybar', costCode: '26-300', orderDate: '2026-11-01', needBy: '2026-11-05', lines: [{ id: 'p1', commodityId: null, description: 'Boxes', qty: 10, unit: 'EA', unitCost: 3, received: 0 }], notes: '' }, send: false });
    expect((await A.call('POST', `/purchase-orders/${po.id}/receive`, { qty: { p1: 1 } })).status).toBe(400);
    await A.post(`/purchase-orders/${po.id}/send`);
    expect((await A.post(`/purchase-orders/${po.id}/receive`, { qty: { p1: 4 } })).status).toBe('Partially received');
    expect((await A.post(`/purchase-orders/${po.id}/receive`, { qty: { p1: 6 } })).status).toBe('Received');
    const bill = { jobId, poId: po.id, supplier: 'Graybar', invoiceNo: 'G-1', costCode: '26-300', date: '2026-11-06', dueDate: '2026-12-06', amount: 30 };
    const b = await A.post('/bills', bill);
    expect((await A.call('POST', '/bills', bill)).status).toBe(400);
    expect((await A.post(`/bills/${b.id}/status`, { status: 'Paid' })).status).toBe('Paid');
  });

  it('tracks tasks, time, daily reports, T&M and permits', async () => {
    const me = (await A.get('/members'))[0];
    const t = await A.post('/tasks', { jobId, title: 'Rough-in', startDate: '2026-11-01', dueDate: '2026-11-10', assigneeId: me.id, plannedHours: 16, checklist: [{ id: 'c1', label: 'Boxes', done: false }] });
    await A.patch(`/tasks/${t.id}`, { status: 'In progress' });
    expect((await A.get(`/jobs/${jobId}`)).status).toBe('In Progress');
    const te = await A.post('/time-entries', { memberId: me.id, jobId, taskId: t.id, date: '2026-11-02', start: '07:00', end: '15:30', breakMin: 30, billable: true, description: 'x', status: 'Submitted', source: 'Mobile app (geofenced)', location: { lat: 39.96, lng: -82.99 } });
    expect(te.number).toBe(1);
    await A.post('/time-entries/status', { ids: [te.id], status: 'Approved' });
    expect((await A.call('PATCH', `/time-entries/${te.id}`, { breakMin: 0 })).status).toBe(400);
    expect((await A.call('DELETE', `/tasks/${t.id}`)).status).toBe(400);
    expect((await A.post('/field/geofence', { jobId, lat: 39.96, lng: -82.99 })).inside).toBe(true);

    const png = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
    const dr = await A.post('/daily-reports', { jobId, date: '2026-11-02', authorId: me.id, crewIds: [], weather: 'Sun', workDone: 'Pulled wire', issues: '', photos: [{ id: 'ph1', name: 'a.png', dataUrl: png }] });
    expect(dr.photos[0].dataUrl).toMatch(/\/api\/files\//);
    const kept = await A.patch(`/daily-reports/${dr.id}`, { issues: 'none', photos: dr.photos });
    expect(kept.photos.length).toBe(1);
    expect((await A.call('POST', '/daily-reports', { jobId, date: '2026-11-02', authorId: me.id, workDone: 'again' })).status).toBe(400);

    const tm = await A.post('/tm-tickets', { jobId, date: '2026-11-03', description: 'Move outlet. GC asked', labor: [{ memberId: me.id, hours: 2 }], materials: [{ id: 'x', description: 'Box', qty: 1, unit: 'EA', unitCost: 5 }], photos: [] });
    expect((await A.call('POST', `/tm-tickets/${tm.id}/convert`)).status).toBe(400);
    await A.post(`/tm-tickets/${tm.id}/sign`, { name: 'Mike', title: 'Super', dataUrl: png });
    const co = await A.post(`/tm-tickets/${tm.id}/convert`);
    expect(co.status).toBe('Submitted');
    expect((await A.get(`/tm-tickets/${tm.id}`)).signature.dataUrl).toMatch(/\/api\/files\//);

    const pm = await A.post('/permits', { jobId, number: 'P-1', authority: 'City', type: 'Electrical', appliedAt: '2026-10-01', issuedAt: null, expiresAt: null, kinds: ['Rough-in', 'Final'] });
    expect((await A.call('PATCH', `/permits/${pm.id}/inspections/${pm.inspections[0].id}`, { result: 'Scheduled' })).status).toBe(400);
    expect((await A.patch(`/permits/${pm.id}/inspections/${pm.inspections[0].id}`, { result: 'Passed', date: '2026-11-04' })).inspections[0].result).toBe('Passed');
    await A.post('/calcs', { tool: 'voltage', projectId: null, label: 'Feeder', inputs: { a: 1 }, result: '2.1%' });
    expect((await A.get('/calcs')).length).toBe(1);
  });

  it('uploads a drawing, runs the AI queue and signs off into an estimate', async () => {
    const t = await A.post('/takeoffs', { projectId, fileName: 'canaan-e-sheets.pdf', fileSizeMb: 1, pages: 12 });
    expect(t.status).toBe('Analyzing');
    await A.ok('PUT', `/takeoffs/${t.id}/file`, Buffer.from('%PDF-1.4 test'));
    const link = await A.get(`/takeoffs/${t.id}/file?redirect=0`);
    expect((await app.inject({ method: 'GET', url: link.url.replace('http://test', '') })).body).toContain('%PDF');
    let cur = t;
    for (let i = 0; i < 60 && cur.status === 'Analyzing'; i++) { await new Promise((r) => setTimeout(r, 250)); cur = await A.get(`/takeoffs/${t.id}`); }
    expect(cur.status).toBe('Ready for review');
    expect(cur.detections.length).toBeGreaterThan(5);
    expect((await A.call('POST', `/takeoffs/${t.id}/approve`)).status).toBe(400);
    await A.post(`/takeoffs/${t.id}/detections/status`, { ids: cur.detections.map((d: { id: string }) => d.id), status: 'approved' });
    const est = await A.post(`/takeoffs/${t.id}/approve`);
    expect(est.lines.length).toBeGreaterThan(0);
    expect((await A.get(`/takeoffs/${t.id}`)).estimateId).toBe(est.id);
  });

  it('sends each job to the AI the user picked', async () => {
    const engineOf = async (id: string) => (await pool.query(`select input->>'engine' as e from ai_jobs where takeoff_id = $1 order by created_at desc limit 1`, [id])).rows[0].e;
    const c = await A.post('/takeoffs', { projectId, fileName: 'custom.pdf', fileSizeMb: 1, pages: 2, aiEngine: 'custom' });
    expect(await engineOf(c.id)).toBe('custom');
    await A.post(`/takeoffs/${c.id}/reanalyze`, {});
    expect(await engineOf(c.id)).toBe('custom'); // a re-run keeps the same AI unless asked
    await A.post(`/takeoffs/${c.id}/reanalyze`, { aiEngine: 'prebuilt' });
    expect(await engineOf(c.id)).toBe('prebuilt');
    const p = await A.post('/takeoffs', { projectId, fileName: 'prebuilt.pdf', fileSizeMb: 1, pages: 2 });
    expect(await engineOf(p.id)).toBe('prebuilt');
    expect((await A.call('POST', '/takeoffs', { projectId, fileName: 'x.pdf', fileSizeMb: 1, pages: 1, aiEngine: 'gpt' })).status).toBe(400);
  });

  it('stops a running AI takeoff and restarts it', async () => {
    const t = await A.post('/takeoffs', { projectId, fileName: 'stop-me.pdf', fileSizeMb: 1, pages: 2 });
    // Take the job before the simulator does, like the Python worker would.
    const job = (await pool.query(`update ai_jobs set status = 'running', locked_at = now(), attempts = attempts + 1 where takeoff_id = $1 returning id`, [t.id])).rows[0];
    const send = (path: string, body: object) => {
      const raw = JSON.stringify(body);
      return app.inject({ method: 'POST', url: `/internal/ai-jobs/${job.id}/${path}`, payload: raw, headers: { 'content-type': 'application/json', 'x-breeze-signature': createHmac('sha256', 'test-secret').update(raw).digest('hex') } });
    };
    await send('progress', { stage: 'symbols', progress: 30 });
    const stopped = await A.post(`/takeoffs/${t.id}/stop-ai`);
    expect(stopped.status).toBe('Uploaded'); // nothing found yet, so it waits for a restart
    expect(stopped.progress).toBe(0);
    const jobs = await A.get(`/takeoffs/${t.id}/jobs`);
    expect(jobs[0].status).toBe('canceled');
    // The worker's late reports are ignored.
    expect(JSON.parse((await send('progress', { stage: 'symbols', progress: 60 })).body).ignored).toBe(true);
    expect(JSON.parse((await send('complete', { resultKey: 'nope.json' })).body).ignored).toBe(true);
    expect(JSON.parse((await send('fail', { code: 'INTERNAL', message: 'x' })).body).ignored).toBe(true);
    expect((await A.get(`/takeoffs/${t.id}`)).status).toBe('Uploaded');
    // Stopping twice is a plain error, not a crash.
    const again = await A.call('POST', `/takeoffs/${t.id}/stop-ai`);
    expect(again.status).toBe(400);
    expect(JSON.stringify(again.body)).not.toMatch(/claude|anthropic/i);
    // Restart queues a fresh job.
    expect((await A.post(`/takeoffs/${t.id}/reanalyze`)).status).toBe('Analyzing');
    const after = await A.get(`/takeoffs/${t.id}/jobs`);
    expect(after.length).toBe(2);
    expect(['waiting_file', 'queued', 'running']).toContain(after[0].status);
    // Stopping a re-run keeps the lines from the run before it on the review.
    await A.post(`/takeoffs/${t.id}/detections`, { name: 'Duplex receptacle', qty: 2, unit: 'EA' });
    const back = await A.post(`/takeoffs/${t.id}/stop-ai`);
    expect(back.status).toBe('Ready for review');
    expect(back.detections.length).toBe(1);
  });

  it('a failed re-run puts the earlier lines back on the review', async () => {
    const t = await A.post('/takeoffs', { projectId, fileName: 'fail-rerun.pdf', fileSizeMb: 1, pages: 2 });
    const job = (await pool.query(`update ai_jobs set status = 'running', locked_at = now(), attempts = max_attempts where takeoff_id = $1 returning id`, [t.id])).rows[0];
    await A.post(`/takeoffs/${t.id}/detections`, { name: 'Switch', qty: 2, unit: 'EA' });
    const raw = JSON.stringify({ code: 'INTERNAL', message: 'boom', retryable: false });
    await app.inject({ method: 'POST', url: `/internal/ai-jobs/${job.id}/fail`, payload: raw, headers: { 'content-type': 'application/json', 'x-breeze-signature': createHmac('sha256', 'test-secret').update(raw).digest('hex') } });
    const cur = await A.get(`/takeoffs/${t.id}`);
    expect(cur.status).toBe('Ready for review');
    expect(cur.detections.length).toBe(1);
  });

  it('accepts signed results from the Python service, once', async () => {
    const t = await A.post('/takeoffs', { projectId, fileName: 'other.pdf', fileSizeMb: 1, pages: 2 });
    // Take the job before the simulator does, like the Python worker would.
    const job = (await pool.query(`update ai_jobs set status = 'running', locked_at = now(), attempts = attempts + 1 where takeoff_id = $1 returning id`, [t.id])).rows[0];
    const { storage } = await import('../src/lib/storage');
    const key = `results/${t.id}/${job.id}.json`;
    await storage.put('drawings', key, Buffer.from(JSON.stringify({ items: [{ label: 'Duplex receptacle', category: 'Devices', page: 1, confidence: 0.9 }, { label: 'Duplex receptacle', page: 2, confidence: 0.8 }], runs: [{ name: 'Homerun', lengthFt: 120.4, page: 1 }] })), 'application/json');
    const send = (path: string, body: object, secret = 'test-secret') => {
      const raw = JSON.stringify(body);
      return app.inject({ method: 'POST', url: `/internal/ai-jobs/${job.id}/${path}`, payload: raw, headers: { 'content-type': 'application/json', 'x-breeze-signature': createHmac('sha256', secret).update(raw).digest('hex') } });
    };
    expect((await send('progress', { stage: 'x', progress: 40 }, 'wrong')).statusCode).toBe(401);
    expect((await send('progress', { stage: 'symbols', progress: 40 })).statusCode).toBe(200);
    expect((await A.get(`/takeoffs/${t.id}`)).progress).toBe(40);
    expect((await send('complete', { resultKey: key, modelVersion: 'v1', ms: 900 })).statusCode).toBe(200);
    expect(JSON.parse((await send('complete', { resultKey: key })).body).alreadyApplied).toBe(true);
    const done = await A.get(`/takeoffs/${t.id}`);
    expect(done.status).toBe('Ready for review');
    const rec = done.detections.find((d: { name: string }) => d.name === 'Duplex receptacle');
    expect(rec.qty).toBe(2);
    expect(rec.pages).toEqual([1, 2]);
    expect(done.detections.find((d: { name: string }) => d.name === 'Homerun').qty).toBe(121);
  });

  it('returns where each line was found on the drawing, even after a rename', async () => {
    const t = await A.post('/takeoffs', { projectId, fileName: 'marks.pdf', fileSizeMb: 1, pages: 2 });
    const job = (await pool.query(`update ai_jobs set status = 'running', locked_at = now(), attempts = attempts + 1 where takeoff_id = $1 returning id`, [t.id])).rows[0];
    const { storage } = await import('../src/lib/storage');
    const key = `results/${t.id}/${job.id}.json`;
    const item = (id: string, page: number, x: number, extra = {}) => ({ id, symbolId: 's1', name: 'Duplex receptacle', kind: 'receptacle', category: 'Devices', page, sheetType: 'power_plan', bboxPt: [x, 100, x + 12, 112], confidence: 0.92, score: 0.9, method: 'legend_match', ...extra });
    await storage.put('drawings', key, Buffer.from(JSON.stringify({
      kind: 'analyze',
      sheets: [{ page: 1, sheetNumber: 'E-101', title: 'Power plan', type: 'power_plan', sizePt: [1224, 792] }, { page: 2, sheetNumber: 'E-102', title: 'Enlarged plan', type: 'enlarged_plan', sizePt: [1224, 792] }],
      items: [item('a', 1, 50), item('b', 1, 90), item('c', 2, 50, { excluded: 'enlarged_plan' })],
      runs: [{ id: 'r1', kind: 'conduit', page: 1, pathPt: [[10, 10], [200, 10], [200, 80]], lengthFt: 26.1, confidence: 0.7, method: 'trace' }],
      lines: [
        { symbolId: 's1', name: 'Duplex receptacle', kind: 'receptacle', category: 'Devices', aiQty: 2, pages: [1, 2], confidence: 0.92, excludedQty: 1 },
        { symbolId: null, name: '3/4" EMT', kind: 'conduit', category: 'Conduit & Fittings', unit: 'FT', aiQty: 27, pages: [1], confidence: 0.7 },
      ],
    })), 'application/json');
    const raw = JSON.stringify({ resultKey: key, modelVersion: 'v2' });
    await app.inject({ method: 'POST', url: `/internal/ai-jobs/${job.id}/complete`, payload: raw, headers: { 'content-type': 'application/json', 'x-breeze-signature': createHmac('sha256', 'test-secret').update(raw).digest('hex') } });
    const done = await A.get(`/takeoffs/${t.id}`);
    const rec = done.detections.find((d: { name: string }) => d.name === 'Duplex receptacle');
    const emt = done.detections.find((d: { unit: string }) => d.unit === 'FT');
    await A.patch(`/takeoffs/${t.id}/detections/${rec.id}`, { name: 'Duplex receptacle, 20A' });
    const m = await A.get(`/takeoffs/${t.id}/marks`);
    expect(m.modelVersion).toBe('v2');
    expect(m.sheets.map((s: { sheetNumber: string }) => s.sheetNumber)).toEqual(['E-101', 'E-102']);
    expect(m.marks.map((x: { id: string; detId: string; page: number; excluded: string | null }) => [x.id, x.detId, x.page, x.excluded])).toEqual([['a', rec.id, 1, null], ['b', rec.id, 1, null], ['c', rec.id, 2, 'enlarged_plan']]);
    expect(m.marks[0].box).toEqual([50, 100, 62, 112]);
    expect(m.runs).toEqual([{ id: 'r1', detId: emt.id, page: 1, path: [[10, 10], [200, 10], [200, 80]], lengthFt: 26.1, confidence: 0.7 }]);
  });

  it('saves the Building view: 3D runs with wire allowance, floors, ceilings, dimensions and notes with photos', async () => {
    const t = await A.post('/takeoffs', { projectId, fileName: 'building.pdf', fileSizeMb: 1, pages: 2 });
    const run = { id: 'w1', page: 1, points: [[0, 0], [90, 0]], z: [9.7, 1.5], lenFt: 18.5, floor: 1, by: 'Aaron', at: '2026-11-05T10:00:00Z' };
    const ms = [
      { id: 'm1', name: 'Wire run (Building view)', kind: 'length', color: '#7ae582', commodityId: null, wastePct: 10, dropFt: 3, space: '3d', marks: [run, { ...run, id: 'w2' }] },
      { id: 'm2', name: 'GFCI (counted in Building view)', kind: 'count', color: '#b388ff', commodityId: null, wastePct: 0, space: '3d', marks: [{ id: 'c1', page: 1, points: [[40, 40]], z: [3.5], floor: 1 }] },
    ];
    // 3D lengths count without a page scale: (18.5 + 3) x 2 runs, plus 10% slack.
    await A.ok('PUT', `/takeoffs/${t.id}/measures`, { measures: ms, scales: {} });
    expect(await A.post(`/takeoffs/${t.id}/measures/push`)).toBe(2);
    const after = await A.get(`/takeoffs/${t.id}`);
    expect(after.detections.find((d: { name: string }) => d.name === 'Wire run (Building view)').qty).toBe(48);
    expect((await A.call('PUT', `/takeoffs/${t.id}/measures`, { measures: [{ ...ms[0], marks: [{ ...run, z: [1] }] }], scales: {} })).status).toBe(400);
    expect((await A.call('PUT', `/takeoffs/${t.id}/measures`, { measures: [{ ...ms[0], dropFt: -1 }], scales: {} })).status).toBe(400);

    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const b = {
      floors: { 1: 1, 2: 2 }, ceilings: { 1: 10, 2: 9.5 },
      dims: [{ id: 'd1', floor: 1, pts: [[0, 0, 0], [10, 0, 0]], color: '#ff6b6b', by: 'Aaron', at: '2026-11-05T10:00:00Z' }],
      notes: [{ id: 'n1', type: 'issue', text: 'Panel is on the other wall', floor: 2, pos: [12, 8, 4], page: 2, photos: [{ id: 'p1', name: 'site.png', dataUrl: png }], by: 'Aaron', at: '2026-11-05T10:00:00Z' }],
    };
    const saved = await A.ok('PUT', `/takeoffs/${t.id}/building`, b);
    expect(saved.building.ceilings).toEqual({ 1: 10, 2: 9.5 });
    expect(saved.building.dims).toHaveLength(1);
    const photo = saved.building.notes[0].photos[0];
    expect(photo.dataUrl).toMatch(/\/files\//);
    // Sending the photo back unchanged keeps the stored file.
    const again = await A.ok('PUT', `/takeoffs/${t.id}/building`, { ...b, notes: [{ ...b.notes[0], photos: [photo] }] });
    expect(again.building.notes[0].photos).toHaveLength(1);
    expect((await A.call('PUT', `/takeoffs/${t.id}/building`, { ...b, ceilings: { 1: 2 } })).status).toBe(400);
    expect((await A.call('PUT', `/takeoffs/${t.id}/building`, { ...b, notes: [{ ...b.notes[0], type: 'bogus' }] })).status).toBe(400);
  });

  it('uses the service\'s rolled-up lines, starting low-confidence ones rejected', async () => {
    const { toDetections } = await import('../src/ai/jobs');
    const d = toDetections({ items: [{ label: 'ignored' }], lines: [
      { symbolId: 's1', name: '2x4 troffer', kind: 'troffer', category: 'Devices', unit: 'EA', aiQty: 42, pages: [3, 1], confidence: 0.93, excludedQty: 4 },
      { symbolId: null, name: 'Maybe a J-box', kind: 'junction', category: 'Equipment', aiQty: 3, pages: [2], confidence: 0.4 },
    ] });
    expect(d.map((x) => [x.name, x.qty, x.status])).toEqual([['2x4 troffer', 42, 'pending'], ['Maybe a J-box', 3, 'rejected']]);
    expect(d[0].pages).toEqual([1, 3]);
  });
});

describe('roles', () => {
  it('invites a journeyman who sees no money and can only touch their own work', async () => {
    const m = await A.post('/members/invite', { name: 'Jo Crew', email: 'jo@test.dev', role: 'Journeyman', hourlyCost: 30 });
    expect(m.status).toBe('Invited');
    const token = outbox.find((x) => x.to === 'jo@test.dev')!.text.match(/token=([\w-]+)/)![1];
    const J = client();
    expect((await J.get(`/auth/invite/${token}`)).role).toBe('Journeyman');
    await J.post('/auth/accept-invite', { token, password: 'crew-password-1' });
    expect((await J.get('/estimates')).length).toBe(0);
    expect((await J.get('/invoices')).length).toBe(0);
    expect((await J.get('/members')).every((x: { hourlyCost: number }) => x.hourlyCost === 0)).toBe(true);
    const snap = await J.get('/snapshot');
    expect(snap.payApps.length).toBe(0);
    expect(snap.jobs.every((j: { sov?: unknown }) => j.sov === undefined)).toBe(true);
    expect(snap.timeEntries.every((t: { memberId: string }) => t.memberId === m.id)).toBe(true);
    expect((await J.call('POST', '/clients', { name: 'x' })).status).toBe(403);
    expect((await J.call('POST', '/members/invite', { name: 'y', email: 'y@t.dev', role: 'Owner' })).status).toBe(403);
    // A journeyman sees only the jobs they are on.
    expect(await J.get('/jobs')).toEqual([]);
    const j0 = (await A.get('/jobs'))[0];
    await A.patch(`/jobs/${j0.id}`, { memberIds: [...j0.memberIds, m.id] });
    const job = (await J.get('/jobs'))[0];
    const owner = (await A.get('/members')).find((x: { role: string }) => x.role === 'Owner');
    expect((await J.call('POST', '/time-entries', { memberId: owner.id, jobId: job.id, date: '2026-11-02', start: '07:00', end: '08:00' })).status).toBe(403);
    const mine = await J.post('/time-entries', { memberId: m.id, jobId: job.id, date: '2026-11-02', start: '07:00', end: '08:00', status: 'Submitted' });
    expect((await J.call('POST', '/time-entries/status', { ids: [mine.id], status: 'Approved' })).status).toBe(403);
    expect((await J.call('GET', `/invoices`)).status).toBe(200);
    expect((await J.call('POST', `/account/plan`, { plan: 'basic', seats: 3, cycle: 'monthly' })).status).toBe(403);
  });

  it('enforces the Field App permission table', async () => {
    const join = async (name: string, email: string, role: string) => {
      const m = await A.post('/members/invite', { name, email, role, hourlyCost: 25 });
      const token = outbox.find((x) => x.to === email)!.text.match(/token=([\w-]+)/)![1];
      const c = client();
      await c.post('/auth/accept-invite', { token, password: 'field-password-1' });
      return { m, c };
    };
    const ap = await join('Al Apprentice', 'al@test.dev', 'Apprentice');
    const jy = await join('Jen Journeyman', 'jen@test.dev', 'Journeyman');
    const job = (await A.get('/jobs'))[0];
    const mk = (assigneeId: string) => A.post('/tasks', { jobId: job.id, title: 'Pull wire', startDate: '2026-11-01', dueDate: '2026-11-03', assigneeId });
    const apTask = await mk(ap.m.id);
    await mk(jy.m.id);
    expect((await ap.c.get('/tasks')).map((t: { id: string }) => t.id)).toEqual([apTask.id]);
    await ap.c.patch(`/tasks/${apTask.id}`, { status: 'In progress' });
    expect((await ap.c.call('PATCH', `/tasks/${apTask.id}`, { status: 'Done' })).status).toBe(403);
    const tm = { jobId: job.id, date: '2026-11-03', description: 'Extra', labor: [], materials: [{ id: 'm', description: 'Box', qty: 1, unit: 'EA', unitCost: 0 }], photos: [] };
    expect((await ap.c.call('POST', '/tm-tickets', tm)).status).toBe(403);
    const t = await jy.c.post('/tm-tickets', tm);
    expect((await jy.c.call('POST', `/tm-tickets/${t.id}/sign`, { name: 'GC', title: 'Super', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' })).status).toBe(403);
    expect((await jy.c.call('POST', '/daily-reports', { jobId: job.id, date: '2026-11-04', authorId: jy.m.id, workDone: 'x' })).status).toBe(403);
    const permit = (await A.get('/permits'))[0];
    expect((await jy.c.call('PATCH', `/permits/${permit.id}/inspections/${permit.inspections[0].id}`, { notes: 'x' })).status).toBe(403);
    // Only a foreman (or the office) moves a job's check-in fence, and only to a real place.
    const here = { lat: 40.0123, lng: -83.0456, radiusFt: 300 };
    expect((await jy.c.call('PATCH', `/jobs/${job.id}`, { geofence: here })).status).toBe(403);
    const fm = await join('Fran Foreman', 'fran@test.dev', 'Foreman');
    expect((await fm.c.call('PATCH', `/jobs/${job.id}`, { geofence: { ...here, lat: 123 } })).status).toBe(400);
    expect((await fm.c.call('PATCH', `/jobs/${job.id}`, { geofence: here, name: 'Renamed' })).status).toBe(403);
    expect((await fm.c.patch(`/jobs/${job.id}`, { geofence: here })).geofence).toEqual(here);
    expect((await fm.c.post('/field/geofence', { jobId: job.id, lat: here.lat, lng: here.lng })).inside).toBe(true);
  });

  it('tells each worker once when their time is approved or rejected', async () => {
    const join = async (name: string, email: string, role: string) => {
      const m = await A.post('/members/invite', { name, email, role, hourlyCost: 25 });
      const token = outbox.find((x) => x.to === email)!.text.match(/token=([\w-]+)/)![1];
      const c = client();
      await c.post('/auth/accept-invite', { token, password: 'field-password-1' });
      return { m, c };
    };
    await A.post('/account/plan', { plan: 'platinum', seats: 20, cycle: 'monthly' });
    const w = await join('Wes Worker', 'wes@test.dev', 'Journeyman');
    const o = await join('Ola Other', 'ola@test.dev', 'Apprentice');
    const job = (await A.get('/jobs'))[0];
    const entry = (date: string) => w.c.post('/time-entries', { memberId: w.m.id, jobId: job.id, date, start: '07:00', end: '15:00', status: 'Submitted' });
    const ids = [(await entry('2026-11-05')).id, (await entry('2026-11-06')).id];
    outbox.length = 0;
    await A.post('/time-entries/status', { ids, status: 'Approved' });
    const feed = await w.c.get('/notifications');
    const mine = feed.items.filter((i: { text: string }) => i.text.startsWith('Approved') && i.text.includes('Wes Worker'));
    expect(mine).toHaveLength(1);
    expect(mine[0].text).toMatch(/Approved 2 time entries/);
    expect(outbox.filter((x) => x.to === 'wes@test.dev')).toHaveLength(1);
    // Someone else's approvals stay out of an apprentice's feed.
    expect((await o.c.get('/notifications')).items.some((i: { text: string }) => i.text.startsWith('Approved') && i.text.includes('Wes Worker'))).toBe(false);
    const third = (await entry('2026-11-07')).id;
    await A.post('/time-entries/status', { ids: [third], status: 'Rejected', note: 'Lunch missing' });
    const again = (await w.c.get('/notifications')).items.filter((i: { text: string }) => i.text.includes('Rejected'));
    expect(again[0].text).toMatch(/Lunch missing/);
    expect(outbox[0].subject).toBe('Your time was rejected');
  });

  it('lets an owner or admin change field permissions, and enforces them on the server', async () => {
    const join = async (name: string, email: string, role: string) => {
      const m = await A.post('/members/invite', { name, email, role, hourlyCost: 25 });
      const token = outbox.find((x) => x.to === email)!.text.match(/token=([\w-]+)/)![1];
      const c = client();
      await c.post('/auth/accept-invite', { token, password: 'field-password-1' });
      return { m, c };
    };
    const jy = await join('Pia Journeyman', 'pia@test.dev', 'Journeyman');
    const pm = await join('Max Manager', 'max@test.dev', 'Project Manager');
    const job = (await A.get('/jobs'))[0];
    const report = { jobId: job.id, date: '2026-11-05', authorId: jy.m.id, workDone: 'Pulled wire' };
    expect((await jy.c.call('POST', '/daily-reports', report)).status).toBe(403);

    // Only owners and admins can change the table.
    expect((await jy.c.call('PUT', '/account/permissions', { Journeyman: { dailyReport: true } })).status).toBe(403);
    expect((await pm.c.call('PUT', '/account/permissions', { Journeyman: { dailyReport: true } })).status).toBe(403);
    expect((await A.call('PUT', '/account/permissions', 'nope')).status).toBe(400);

    const acct = await A.ok('PUT', '/account/permissions', { Journeyman: { dailyReport: true, writeTM: true, bogus: true }, Foreman: { setFence: false }, Owner: { x: false } });
    expect(acct.company.permissions).toEqual({ Journeyman: { dailyReport: true }, Foreman: { setFence: false } });
    // Everyone on the team gets the table with their account, so the apps can show the right buttons.
    expect((await jy.c.get('/account')).company.permissions.Journeyman.dailyReport).toBe(true);
    expect((await jy.c.get('/snapshot')).account.company.permissions.Journeyman.dailyReport).toBe(true);
    expect((await A.get('/activity')).some((a: { text: string }) => a.text.startsWith('Changed field permissions'))).toBe(true);

    // Granted: the journeyman can now file a report. Taken away: the foreman can no longer move the fence.
    expect((await jy.c.call('POST', '/daily-reports', report)).status).toBe(200);
    const fm = await join('Flo Foreman', 'flo@test.dev', 'Foreman');
    expect((await fm.c.call('PATCH', `/jobs/${job.id}`, { geofence: { lat: 40.01, lng: -83.04, radiusFt: 300 } })).status).toBe(403);
    // Newly covered checks: approving time and managing tasks.
    expect((await jy.c.call('POST', '/tasks', { jobId: job.id, title: 'x', startDate: '2026-11-01', dueDate: '2026-11-02' })).status).toBe(403);
    await A.ok('PUT', '/account/permissions', { Journeyman: { manageTasks: true }, Foreman: { approveTime: false } });
    expect((await jy.c.call('POST', '/tasks', { jobId: job.id, title: 'x', startDate: '2026-11-01', dueDate: '2026-11-02' })).status).toBe(200);
    expect((await jy.c.call('POST', '/daily-reports', { ...report, date: '2026-11-06' })).status).toBe(403);
    const entry = await fm.c.post('/time-entries', { memberId: fm.m.id, jobId: job.id, date: '2026-11-02', start: '07:00', end: '08:00', status: 'Submitted' });
    expect((await fm.c.call('POST', '/time-entries/status', { ids: [entry.id], status: 'Approved' })).status).toBe(403);

    // Back to the standard roles.
    expect((await A.ok('PUT', '/account/permissions', {})).company.permissions).toEqual({});
    // A foreman approves the crew's time, never their own.
    expect((await fm.c.call('POST', '/time-entries/status', { ids: [entry.id], status: 'Approved' })).status).toBe(403);
    const crewEntry = await jy.c.post('/time-entries', { memberId: jy.m.id, jobId: job.id, date: '2026-11-02', start: '07:00', end: '08:00', status: 'Submitted' });
    expect((await fm.c.call('POST', '/time-entries/status', { ids: [crewEntry.id], status: 'Approved' })).status).toBe(200);
  });

  it('records check-ins as they happen, for the Crew on Site page', async () => {
    const join = async (name: string, email: string, role: string) => {
      const m = await A.post('/members/invite', { name, email, role, hourlyCost: 25 });
      const token = outbox.find((x) => x.to === email)!.text.match(/token=([\w-]+)/)![1];
      const c = client();
      await c.post('/auth/accept-invite', { token, password: 'field-password-1' });
      return { m, c };
    };
    const kim = await join('Kim Crew', 'kim@test.dev', 'Journeyman');
    const lee = await join('Lee Crew', 'lee@test.dev', 'Apprentice');
    const job = (await A.get('/jobs'))[0];
    const fence = job.geofence;
    // A field role checks only itself in; the phone's time and position come along.
    expect((await kim.c.call('POST', '/clock-ins', { memberId: lee.m.id, jobId: job.id })).status).toBe(403);
    const at = new Date(Date.now() - 30 * 60_000).toISOString();
    const inside = await kim.c.post('/clock-ins', { memberId: kim.m.id, jobId: job.id, at, location: { lat: fence.lat, lng: fence.lng, accuracyFt: 12.4 } });
    expect(inside.at).toBe(at);
    expect(inside.location).toMatchObject({ inside: true, accuracyFt: 12 });
    const far = await lee.c.post('/clock-ins', { jobId: job.id, location: { lat: fence.lat + 0.01, lng: fence.lng } });
    expect(far.location.inside).toBe(false);
    expect(far.location.distanceFt).toBeGreaterThan(3000);
    // A time far in the past is not trusted.
    expect(Date.now() - Date.parse(far.at)).toBeLessThan(60_000);
    // Each crew member sees only their own; the office sees everyone's.
    expect((await kim.c.get('/clock-ins')).map((x: { memberId: string }) => x.memberId)).toEqual([kim.m.id]);
    const all = await A.get('/clock-ins');
    expect(all.filter((x: { endedAt: string | null }) => !x.endedAt).length).toBe(2);
    // Checking in again closes the open one; only the office closes someone else's.
    await kim.c.post('/clock-ins', { jobId: job.id });
    expect((await kim.c.get('/clock-ins')).filter((x: { endedAt: string | null }) => !x.endedAt).length).toBe(1);
    expect((await kim.c.call('POST', '/clock-ins/end', { memberId: lee.m.id })).status).toBe(403);
    expect(await A.post('/clock-ins/end', { memberId: lee.m.id })).toBe(1);
    expect(await kim.c.post('/clock-ins/end', {})).toBe(1);
    expect((await A.get('/clock-ins')).every((x: { endedAt: string | null }) => x.endedAt)).toBe(true);
    expect((await A.get('/activity')).some((x: { text: string }) => x.text === 'Lee Crew checked out by Pat Owner')).toBe(true);
  });

  it('splits a day across two jobs: switch with a reason, automatic check-out and check-in, alerts for managers', async () => {
    const m = await A.post('/members/invite', { name: 'Sam Switch', email: 'sam@test.dev', role: 'Foreman', hourlyCost: 30 });
    const token = outbox.find((x) => x.to === 'sam@test.dev')!.text.match(/token=([\w-]+)/)![1];
    const S = client();
    await S.post('/auth/accept-invite', { token, password: 'field-password-1' });
    const [job1] = await A.get('/jobs');
    const job2 = await A.post('/jobs', { name: 'Second Site', projectId: job1.projectId, estimateIds: [], startDate: '2026-01-01', endDate: '2099-01-01', type: 'Commercial', memberIds: [m.id] });
    await A.patch(`/jobs/${job2.id}`, { status: 'In Progress', memberIds: [m.id] });
    await A.patch(`/jobs/${job1.id}`, { memberIds: [...job1.memberIds, m.id] });
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

    // Morning at Job 1, then a manual switch to Job 2 with a reason.
    await S.post('/clock-ins', { jobId: job1.id, at: ago(240) });
    expect(await S.post('/clock-ins/end', { at: ago(120), reason: 'Called to another job', nextJobId: job2.id })).toBe(1);
    let mine = (await A.get('/clock-ins')).filter((c: { memberId: string }) => c.memberId === m.id);
    expect(mine[0]).toMatchObject({ jobId: job1.id, endSource: 'Manual', endReason: 'Called to another job', nextJobId: job2.id, source: 'Manual' });
    // The Field App checks them in automatically on arriving inside Job 2's fence.
    const auto = await S.post('/clock-ins', { jobId: job2.id, at: ago(90), source: 'Auto', location: { lat: job2.geofence.lat, lng: job2.geofence.lng, accuracyFt: 10 } });
    expect(auto).toMatchObject({ source: 'Auto', jobId: job2.id });
    // Leaving the fence checks them out automatically.
    expect(await S.post('/clock-ins/end', { at: ago(30), source: 'Auto', reason: 'Left the job site' })).toBe(1);
    mine = (await A.get('/clock-ins')).filter((c: { memberId: string }) => c.memberId === m.id);
    expect(mine[0]).toMatchObject({ jobId: job2.id, endSource: 'Auto', nextJobId: null });

    // Managers see each move, newest first, in the alerts and the snapshot. Field roles never get them.
    const alerts = (await A.get('/crew-alerts')).filter((a: { memberId: string }) => a.memberId === m.id);
    expect(alerts.map((a: { kind: string }) => a.kind)).toEqual(['Left site', 'Arrived', 'Switched job']);
    expect(alerts[2].text).toBe(`Sam Switch left ${job1.name} for Second Site: Called to another job`);
    expect(alerts[2]).toMatchObject({ fromJobId: job1.id, jobId: job2.id, reason: 'Called to another job' });
    expect(alerts[1].text).toContain('(automatic check-in)');
    expect((await A.get('/snapshot')).crewAlerts.length).toBeGreaterThanOrEqual(3);
    expect((await S.get('/snapshot')).crewAlerts).toEqual([]);
    expect(await S.get('/crew-alerts')).toEqual([]);

    // Checking in at another job while still checked in closes the first one as a switch (one "arrived" alert).
    await S.post('/clock-ins', { jobId: job1.id, at: ago(20) });
    await S.post('/clock-ins', { jobId: job2.id, at: ago(10), reason: 'Material run' });
    mine = (await A.get('/clock-ins')).filter((c: { memberId: string }) => c.memberId === m.id);
    expect(mine[1]).toMatchObject({ jobId: job1.id, nextJobId: job2.id, endReason: 'Material run' });
    const latest = (await A.get('/crew-alerts')).find((a: { memberId: string }) => a.memberId === m.id);
    expect(latest).toMatchObject({ kind: 'Arrived', reason: 'Material run' });
    // The office closing it records who did.
    await A.post('/clock-ins/end', { memberId: m.id });
    expect((await A.get('/clock-ins')).find((c: { memberId: string }) => c.memberId === m.id).endSource).toBe('Office');

    // Any signed-in phone can register; only office roles are ever sent crew alerts.
    expect(await S.post('/push-tokens', { token: 'ExponentPushToken[sam123]' })).toBe(true);
    expect((await A.call('POST', '/push-tokens', { token: 'nope' })).status).toBe(400);
    expect(await A.post('/push-tokens', { token: 'ExponentPushToken[abc123]', platform: 'ios' })).toBe(true);
    expect(await A.post('/push-tokens', { token: 'ExponentPushToken[abc123]', platform: 'ios' })).toBe(true);
  });

  it('turns an office check-out into hours, and joins what the phone sends later', async () => {
    const join = async (name: string, email: string) => {
      const m = await A.post('/members/invite', { name, email, role: 'Journeyman', hourlyCost: 25 });
      const token = outbox.find((x) => x.to === email)!.text.match(/token=([\w-]+)/)![1];
      const c = client();
      await c.post('/auth/accept-invite', { token, password: 'field-password-1' });
      return { m, c };
    };
    const job = (await A.get('/jobs'))[0];
    const at = (min: number) => new Date(Math.floor(Date.now() / 60_000) * 60_000 - min * 60_000).toISOString();
    const clockOf = (iso: string, tz = 'America/New_York') => { const h = localClock(iso, tz); return { date: h.date, time: h.time }; };
    const mine = async (id: string) => (await A.get('/time-entries')).filter((t: { memberId: string }) => t.memberId === id);
    const phone = (id: string, from: string, to: string, tz?: string, extra = {}) => ({ memberId: id, jobId: job.id, date: clockOf(from, tz).date, start: clockOf(from, tz).time, end: clockOf(to, tz).time, breakMin: 30, description: 'Pulled wire', status: 'Submitted', source: 'Mobile app (geofenced)', ...extra });

    // The office checks Ana out two hours in: her hours are there for approval without the phone.
    const ana = await join('Ana Crew', 'ana@test.dev');
    await ana.c.post('/clock-ins', { jobId: job.id, at: at(300) });
    expect(await A.post('/clock-ins/end', { memberId: ana.m.id, at: at(180) })).toBe(1);
    let t = await mine(ana.m.id);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ jobId: job.id, status: 'Submitted', start: clockOf(at(300)).time, end: clockOf(at(180)).time, breakMin: 0 });
    // Her phone did not know and sends the longer shift: one entry, ending when the office said, with her break.
    await ana.c.post('/clock-ins/end', { at: at(10), source: 'Manual' });
    const joined = await ana.c.post('/time-entries', phone(ana.m.id, at(300), at(10)));
    expect(joined.id).toBe(t[0].id);
    t = await mine(ana.m.id);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ start: clockOf(at(300)).time, end: clockOf(at(180)).time, breakMin: 30, status: 'Submitted' });
    expect(t[0].description).toContain('Pulled wire');

    // Ben left earlier with no signal: his own, earlier time wins, also on the Crew on Site page.
    const ben = await join('Ben Crew', 'ben@test.dev');
    await ben.c.post('/clock-ins', { jobId: job.id, at: at(300) });
    await A.post('/clock-ins/end', { memberId: ben.m.id });
    await ben.c.post('/time-entries', phone(ben.m.id, at(300), at(200), 'America/Chicago'));
    t = await mine(ben.m.id);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ start: clockOf(at(300), 'America/Chicago').time, end: clockOf(at(200), 'America/Chicago').time });
    expect((await ben.c.get('/clock-ins'))[0].endedAt).toBe(at(200));

    // Signing out of the Field App while checked in keeps the hours. An approved entry is not changed afterwards.
    const cal = await join('Cal Crew', 'cal@test.dev');
    await cal.c.post('/clock-ins', { jobId: job.id, at: at(240) });
    await cal.c.post('/clock-ins/end', { at: at(60), source: 'Manual', reason: 'Signed out of the Field App' });
    t = await mine(cal.m.id);
    expect(t[0]).toMatchObject({ start: clockOf(at(240)).time, end: clockOf(at(60)).time, status: 'Submitted' });
    await A.post('/time-entries/status', { ids: [t[0].id], status: 'Approved' });
    await cal.c.post('/time-entries', phone(cal.m.id, at(240), at(90)));
    expect((await mine(cal.m.id))[0]).toMatchObject({ end: clockOf(at(60)).time, breakMin: 0, status: 'Approved' });

    // A normal check-out is unchanged: the phone's entry is the only one. A forgotten one is kept as a draft.
    const dee = await join('Dee Crew', 'dee@test.dev');
    await dee.c.post('/clock-ins', { jobId: job.id, at: at(120) });
    await dee.c.post('/clock-ins/end', { at: at(5), source: 'Manual' });
    expect(await mine(dee.m.id)).toHaveLength(0);
    await dee.c.post('/time-entries', phone(dee.m.id, at(120), at(5)));
    expect(await mine(dee.m.id)).toHaveLength(1);
    const eve = await join('Eve Crew', 'eve@test.dev');
    await eve.c.post('/clock-ins', { jobId: job.id, at: at(30 * 60) });
    await A.post('/clock-ins/end', { memberId: eve.m.id });
    expect((await mine(eve.m.id))[0]).toMatchObject({ status: 'Draft', start: clockOf(at(30 * 60)).time, end: clockOf(at(14 * 60)).time });
  });

  it('erases a workspace for sample data only when the owner types the company name', async () => {
    const R = client();
    await R.post('/auth/register', signup('reset@test.dev', false));
    await R.post('/clients', { name: 'Real Client LLC', email: 'kim@real.dev' });
    expect((await R.call('POST', '/account/reset-sample-data')).body.field).toBe('confirm');
    expect((await R.call('POST', '/account/reset-sample-data', { confirm: 'ABC Electric' })).body.field).toBe('confirm');
    expect((await R.get('/clients')).map((c: { name: string }) => c.name)).toEqual(['Real Client LLC']);
    expect(await R.post('/account/reset-sample-data', { confirm: '  co RESET@test.dev ' })).toBe(true);
    const names = (await R.get('/clients')).map((c: { name: string }) => c.name);
    expect(names).not.toContain('Real Client LLC');
    expect(names.length).toBeGreaterThan(1);
  });

  it('keeps the owner in place', async () => {
    const owner = (await A.get('/members')).find((x: { role: string }) => x.role === 'Owner');
    expect((await A.call('DELETE', `/members/${owner.id}`)).status).toBe(400);
    expect((await A.call('POST', '/account/plan', { plan: 'basic', seats: 1, cycle: 'monthly' })).body.field).toBe('seats');
  });
});

describe('logout removes the phone\'s push token', () => {
  const hasToken = async (token: string) => !!(await systemTx((c) => c.query('select 1 from push_tokens where token = $1', [token]))).rows[0];

  it('removes only the signed-in user\'s own token, leaves someone else\'s alone, and never fails', async () => {
    const O = client();
    await O.post('/auth/register', signup('logout-owner@test.dev', false));
    const owner = (await O.get('/members')).find((x: { role: string }) => x.role === 'Owner');

    const invited = await O.post('/members/invite', { name: 'Other Office', email: 'logout-other@test.dev', role: 'Admin', hourlyCost: 0 });
    const token2 = outbox.find((x) => x.to === 'logout-other@test.dev')!.text.match(/token=([\w-]+)/)![1];
    const O2 = client();
    await O2.post('/auth/accept-invite', { token: token2, password: 'field-password-1' });

    const myToken = 'm'.repeat(32);
    const otherToken = 'o'.repeat(32);
    await O.post('/push-tokens', { token: myToken, platform: 'fcm-android' });
    await O2.post('/push-tokens', { token: otherToken, platform: 'fcm-android' });
    expect((await systemTx((c) => c.query('select 1 from push_tokens where token = $1 and member_id = $2', [`fcm:${myToken}`, owner.id]))).rows[0]).toBeTruthy();
    expect(await hasToken(`fcm:${otherToken}`)).toBe(true);

    // Sending someone else's token must never delete their row, even though the request itself is valid and signed in.
    await O.post('/auth/logout', { token: otherToken, platform: 'fcm-android' });
    expect(await hasToken(`fcm:${otherToken}`)).toBe(true);
    expect((await systemTx((c) => c.query('select 1 from push_tokens where token = $1 and member_id = $2', [`fcm:${otherToken}`, invited.id]))).rows[0]).toBeTruthy();

    // Sending your own token removes exactly that row.
    await O.post('/auth/login', { email: 'logout-owner@test.dev', password: 'correct-horse-1' });
    await O.post('/auth/logout', { token: myToken, platform: 'fcm-android' });
    expect(await hasToken(`fcm:${myToken}`)).toBe(false);
    expect((await O.call('GET', '/members')).status).toBe(401); // the session itself is gone too

    // No body at all: behaves exactly like before (old apps keep working).
    await O.post('/auth/login', { email: 'logout-owner@test.dev', password: 'correct-horse-1' });
    expect((await O.call('POST', '/auth/logout')).status).toBe(200);

    // No session at all: logout still succeeds, and nothing gets deleted.
    const stray = client();
    expect((await stray.call('POST', '/auth/logout', { token: otherToken, platform: 'fcm-android' })).status).toBe(200);
    expect(await hasToken(`fcm:${otherToken}`)).toBe(true);
  });
});

describe('notification center', () => {
  // Adds activity to company A as if a teammate did it.
  const addActivity = async (by: string, text: string, type: string | null, at: string) => {
    const { systemTx } = await import('../src/db/pool');
    return systemTx(async (c) => {
      const co = (await c.query(`select company_id from members where email = 'a@test.dev'`)).rows[0].company_id;
      return (await c.query('insert into activity (company_id, by, text, entity_type, entity_id, at) values ($1, $2, $3, $4, $5, $6) returning id',
        [co, by, text, type, type ? '00000000-0000-4000-8000-000000000001' : null, at])).rows[0].id as string;
    });
  };
  const J = client();
  let invoiceNote: string, jobNote: string;

  it('shows teammates\' updates, not my own, all unread at first', async () => {
    await A.post('/notifications/read-all'); // start from a clean slate
    invoiceNote = await addActivity('Lee Office', 'Invoice INV-9 sent', 'invoice', new Date(Date.now() + 60_000).toISOString());
    jobNote = await addActivity('Lee Office', 'Job J-9 started', 'job', new Date(Date.now() + 120_000).toISOString());
    await addActivity('Pat Owner', 'I did this myself', 'job', new Date(Date.now() + 90_000).toISOString());
    const f = await A.get('/notifications');
    expect(f.unread).toBe(2);
    expect(f.items.slice(0, 2).map((x: { id: string }) => x.id)).toEqual([jobNote, invoiceNote]);
    expect(f.items.every((x: { by: string }) => x.by !== 'Pat Owner')).toBe(true);
    expect(f.items[0]).toMatchObject({ category: 'jobs', read: false });
  });

  it('marks one read, then all read, per person', async () => {
    let f = await A.post('/notifications/read', { ids: [invoiceNote] });
    expect(f.unread).toBe(1);
    expect(f.items.find((x: { id: string }) => x.id === invoiceNote).read).toBe(true);
    expect((await A.get('/notifications')).unread).toBe(1);
    expect((await A.call('POST', '/notifications/read', { ids: 'nope' })).status).toBe(400);
    f = await A.post('/notifications/read-all');
    expect(f.unread).toBe(0);
    expect(f.items.every((x: { read: boolean }) => x.read)).toBe(true);

    // The journeyman has their own read state, and only sees field-safe updates (no invoices).
    await J.post('/auth/login', { email: 'jo@test.dev', password: 'crew-password-1' });
    const jf = await J.get('/notifications');
    expect(jf.items.some((x: { id: string }) => x.id === invoiceNote)).toBe(false);
    expect(jf.items.find((x: { id: string }) => x.id === jobNote).read).toBe(false);
  });

  it('saves preferences and leaves turned-off kinds out of the list and count', async () => {
    const newer = await addActivity('Lee Office', 'Invoice INV-10 paid', 'invoice', new Date(Date.now() + 180_000).toISOString());
    expect((await A.get('/notifications')).unread).toBe(1);
    const f = await A.call('PUT', '/notifications/preferences', { prefs: { billing: false, nonsense: true } });
    expect(f.status).toBe(200);
    expect(f.body.prefs).toEqual({ billing: false });
    expect(f.body.unread).toBe(0);
    expect(f.body.items.some((x: { id: string }) => x.id === newer)).toBe(false);
    expect((await A.get('/notifications')).prefs).toEqual({ billing: false });
    expect((await J.get('/notifications')).prefs).toEqual({});
    expect((await A.call('PUT', '/notifications/preferences', {})).status).toBe(400);
  });

  it('keeps companies apart', async () => {
    const theirs = await sample.get('/notifications');
    expect(theirs.items.some((x: { text: string }) => x.text.includes('INV-9'))).toBe(false);
    expect((await pool.query('select count(*)::int n from notification_state')).rows[0].n).toBe(0);
  });
});

describe('address lookup alerts', () => {
  it('takes a known browser alert from a signed-in user and refuses anything else', async () => {
    const U = client();
    expect((await U.call('POST', '/ops/client-alert', { kind: 'address-lookup', status: 403 })).status).toBe(401);
    await U.post('/auth/register', signup('places@test.dev', false));
    expect(await U.post('/ops/client-alert', { kind: 'address-lookup', status: 403 })).toBe(true);
    expect(await U.post('/ops/client-alert', { kind: 'address-lookup', status: 429 })).toBe(true);
    expect((await U.call('POST', '/ops/client-alert', { kind: 'something-else' })).status).toBe(400);
  });
});
