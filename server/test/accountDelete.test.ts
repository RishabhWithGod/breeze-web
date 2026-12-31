// Self-service "delete my account": soft delete with a 30-day recovery window, used by both mobile apps.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? 'postgres://breeze:breeze@localhost:5432/breeze_test';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), 'breeze-delete-test-'));
process.env.API_URL = 'http://test';
process.env.SIGNUP = 'on';
delete process.env.SMTP_URL;

const { buildApp } = await import('../src/app');
const { pool, systemTx, withCompany } = await import('../src/db/pool');
const { migrate } = await import('../src/db/migrate');
const { outbox } = await import('../src/lib/mail');
const { purgeDeletedAccounts } = await import('../src/services/purge');
const { account } = await import('../src/services/account');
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

const signup = (email: string) => ({
  planSeats: { growth: 10 }, cycle: 'monthly', sampleData: false,
  user: { name: 'Pat Owner', email, password: 'correct-horse-1', title: 'Owner' },
  company: { name: `Co ${email}`, phone: '555', email, address: '1 Main', city: 'Columbus', state: 'OH', zip: '43215', licenseNo: 'EC-1' },
  termsSigner: 'Pat Owner', card: { last4: '4242', brand: 'Visa' },
});

const invite = async (owner: ReturnType<typeof client>, name: string, email: string, role: string) => {
  const m = await owner.post('/members/invite', { name, email, role, hourlyCost: 30 });
  const tokenMatch = outbox.find((x) => x.to === email)!.text.match(/token=([\w-]+)/)!;
  const c = client();
  await c.post('/auth/accept-invite', { token: tokenMatch[1], password: 'field-password-1' });
  return { m, c };
};

/** Test-only: jump delete_after into the past, as if the 30-day window already elapsed, without waiting. */
const expireNow = (email: string) =>
  systemTx((c) => c.query(`update users set delete_after = current_date - 1 where lower(email) = lower($1)`, [email]));

beforeAll(async () => {
  await pool.query('drop schema public cascade; create schema public;');
  await migrate(() => {});
  app = await buildApp({ logger: false });
});
afterAll(async () => { await app?.close(); await pool.end(); });

describe('delete my account', () => {
  it('rejects the wrong password, and schedules deletion for 30 days out on the right one', async () => {
    const O = client();
    await O.post('/auth/register', signup('del-owner-1@test.dev'));
    const { c: F } = await invite(O, 'Fin Foreman', 'del-foreman-1@test.dev', 'Foreman');

    expect((await F.call('POST', '/account/delete', { password: 'nope-at-all' })).body).toMatchObject({ field: 'password' });
    const r1 = await F.post('/account/delete', { password: 'field-password-1' });
    const expected = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
    expect(r1).toMatchObject({ ok: true, deletionDate: expected });

    // Idempotent: calling it again while still scheduled returns the very same date. The HTTP session that made
    // the first call is gone by now (deleting every session is the whole point), so this is exercised at the
    // service layer directly rather than a second HTTP round trip with a cookie that no longer exists.
    const row = await systemTx((c) => c.query(`select m.id as member_id, m.company_id, m.user_id from members m where m.email = 'del-foreman-1@test.dev'`));
    const { member_id: memberId, company_id: companyId, user_id: userId } = row.rows[0] as { member_id: string; company_id: string; user_id: string };
    const r2 = await withCompany(companyId, (c) => account.deleteAccount(
      { c, companyId, userId, member: { id: memberId } as never, role: 'Foreman', field: true, actor: 'Fin Foreman', log: console as never },
      'field-password-1',
    ));
    expect(r2).toEqual(r1);
  });

  it('kills every session and push token immediately, but keeps the member and their records', async () => {
    const O = client();
    await O.post('/auth/register', signup('del-owner-2@test.dev'));
    const job = (await O.get('/jobs'))[0]; // sample-free signup has none; create one to attach a time entry to
    const client1 = (await O.post('/clients', { name: 'GC' })).id;
    const project = await O.post('/projects', { clientId: client1, name: 'Site', status: 'Active' });
    const realJob = job ?? await O.post('/jobs', { name: 'Site job', projectId: project.id, estimateIds: [], startDate: '2026-11-01', endDate: '2027-01-01', type: 'Commercial' });
    const { m, c: J } = await invite(O, 'Jo Journeyman', 'del-journey-2@test.dev', 'Journeyman');
    await O.post('/jobs', { memberIds: [m.id] }).catch(() => {}); // ignore if jobs schema differs; not required for this test
    const entry = await J.post('/time-entries', { memberId: m.id, jobId: realJob.id, date: '2026-11-05', start: '07:00', end: '15:00', status: 'Submitted' });

    await J.post('/push-tokens', { token: 'ExponentPushToken[deltest123]', platform: 'ios' });
    const hasToken = async () => !!(await systemTx((c) => c.query('select 1 from push_tokens where member_id = $1', [m.id]))).rowCount;
    expect(await hasToken()).toBe(true);

    const oldCookie = (J as unknown as { call: (...a: unknown[]) => unknown });
    await J.post('/account/delete', { password: 'field-password-1' });

    // The same cookie (old session) is now dead.
    expect((await J.call('GET', '/time-entries')).status).toBe(401);
    expect(await hasToken()).toBe(false);

    // The time entry they created is untouched, owner-side.
    const stillThere = (await O.get('/time-entries')).find((t: { id: string }) => t.id === entry.id);
    expect(stillThere).toBeTruthy();
    expect(stillThere.memberId).toBe(m.id);
    void oldCookie;
  });

  it('restores the account on sign-in within 30 days; fails like an unknown email once delete_after has passed', async () => {
    const O = client();
    await O.post('/auth/register', signup('del-owner-3@test.dev'));
    const { m, c: F } = await invite(O, 'Fin Restore', 'del-restore-3@test.dev', 'Foreman');
    await F.post('/account/delete', { password: 'field-password-1' });

    const back = client();
    const loginRes = await back.ok('POST', '/auth/login', { email: 'del-restore-3@test.dev', password: 'field-password-1' });
    expect(loginRes.restored).toBe(true);
    expect(outbox.some((x) => x.to === 'del-restore-3@test.dev' && /restored/i.test(x.subject))).toBe(true);
    // Restored means a real, working sign-in: they're on the team as before.
    expect((await back.get('/account')).user.name).toBe('Fin Restore');

    // A second account, scheduled then expired without anyone signing back in: treated as unknown.
    const { c: F2 } = await invite(O, 'Gus Gone', 'del-expired-3@test.dev', 'Apprentice');
    await F2.post('/account/delete', { password: 'field-password-1' });
    await expireNow('del-expired-3@test.dev');
    const tryBack = client();
    const res = await tryBack.call('POST', '/auth/login', { email: 'del-expired-3@test.dev', password: 'field-password-1' });
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('email');
    void m;
  });

  it('keeps the email reserved while pending: email-available is false, register is refused', async () => {
    const O = client();
    await O.post('/auth/register', signup('del-owner-4@test.dev'));
    const { c: F } = await invite(O, 'Fin Reserved', 'del-reserved-4@test.dev', 'Foreman');
    await F.post('/account/delete', { password: 'field-password-1' });

    expect(await O.get('/auth/email-available?email=del-reserved-4@test.dev')).toBe(false);
    const dupe = await client().call('POST', '/auth/register', signup('del-reserved-4@test.dev'));
    expect(dupe.status).toBe(400);
    expect(dupe.body.error).toMatch(/already exists/i);
  });

  it('refuses an Owner with teammates, schedules the whole company for a sole Owner, and lets a field role delete themselves', async () => {
    const O = client();
    await O.post('/auth/register', signup('del-owner-5@test.dev'));
    await invite(O, 'Someone Else', 'del-else-5@test.dev', 'Admin');
    const refused = await O.call('POST', '/account/delete', { password: 'correct-horse-1' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/transfer ownership/i);

    // A sole Owner (no teammates) scheduling deletion takes the whole workspace with it.
    const Solo = client();
    await Solo.post('/auth/register', signup('del-solo-5@test.dev'));
    const r = await Solo.post('/account/delete', { password: 'correct-horse-1' });
    expect(r.ok).toBe(true);
    const co = await systemTx((c) => c.query(`select co.deleted_at, co.sub_status from companies co join users u on u.company_id = co.id where lower(u.email) = lower($1)`, ['del-solo-5@test.dev']));
    expect(co.rows[0].deleted_at).toBeTruthy();
    expect(co.rows[0].sub_status).toBe('canceled');

    // A field role can always delete themselves (not subject to the Owner rule at all).
    const { c: Ap } = await invite(O, 'App Rentice', 'del-apprentice-5@test.dev', 'Apprentice');
    const ok = await Ap.post('/account/delete', { password: 'field-password-1' });
    expect(ok.ok).toBe(true);
  });

  it('frees the seat of a pending-deletion member so a replacement can be invited', async () => {
    const O = client();
    await O.post('/auth/register', { ...signup('del-owner-6@test.dev'), planSeats: { growth: 2 } });
    const { c: F } = await invite(O, 'Fin Seat', 'del-seat-6@test.dev', 'Foreman');
    // Seats: 2 total, Owner + Foreman already uses both.
    expect((await O.call('POST', '/members/invite', { name: 'Too Many', email: 'del-toomany-6@test.dev', role: 'Admin', hourlyCost: 30 })).status).toBe(400);
    await F.post('/account/delete', { password: 'field-password-1' });
    // The Foreman's seat is now free even though the member row still exists.
    const invited = await O.post('/members/invite', { name: 'Replacement', email: 'del-replacement-6@test.dev', role: 'Admin', hourlyCost: 30 });
    expect(invited.status).toBe('Invited');
  });

  it('purges expired accounts and companies, leaving everyone else untouched (RLS respected)', async () => {
    const O = client();
    await O.post('/auth/register', signup('del-owner-7@test.dev'));
    await O.post('/clients', { name: 'Still here too' });
    const { c: F } = await invite(O, 'Fin Purge', 'del-purge-7@test.dev', 'Foreman');
    await F.post('/account/delete', { password: 'field-password-1' });
    await expireNow('del-purge-7@test.dev');

    const Solo = client();
    await Solo.post('/auth/register', signup('del-solopurge-7@test.dev'));
    await Solo.post('/account/delete', { password: 'correct-horse-1' });
    await systemTx((c) => c.query(`update companies set delete_after = current_date - 1 where id = (select company_id from users where lower(email) = lower($1))`, ['del-solopurge-7@test.dev']));

    // An untouched company, elsewhere, to prove the purge doesn't cross RLS boundaries.
    const Safe = client();
    await Safe.post('/auth/register', signup('del-untouched-7@test.dev'));
    await Safe.post('/clients', { name: 'Still here' });

    const result = await purgeDeletedAccounts();
    expect(result.companies).toBeGreaterThanOrEqual(1);
    expect(result.users).toBeGreaterThanOrEqual(1);

    // The purged individual: users row gone, member anonymized, company (and its other member) intact.
    const purgedUser = await systemTx((c) => c.query('select 1 from users where lower(email) = lower($1)', ['del-purge-7@test.dev']));
    expect(purgedUser.rowCount).toBe(0);
    const anonMember = await systemTx((c) => c.query(`select name, email from members where email like 'deleted+%@invalid'`));
    expect(anonMember.rows.some((r) => r.name === 'Deleted user')).toBe(true);
    expect(await O.get('/clients')).toHaveLength(1); // the Owner's own company and data are unaffected

    // The purged whole company: gone entirely.
    const purgedCo = await systemTx((c) => c.query('select 1 from companies where id = (select company_id from members where email = $1)', ['del-solopurge-7@test.dev']));
    expect(purgedCo.rowCount).toBe(0);

    // Untouched company: still fully there.
    expect(await Safe.get('/clients')).toHaveLength(1);

    // Running it again purges nothing new.
    const again = await purgeDeletedAccounts();
    expect(again.companies).toBe(0);
  });
});
