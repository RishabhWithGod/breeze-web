// First-run setup: who sees it, that it is shown once per company, and the checks behind each step.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkFirstProject, checkInvites, needsOnboarding } from '@/lib/onboarding';
import type { Account } from '@shared/types';

process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? 'postgres://breeze:breeze@localhost:5432/breeze_test';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), 'breeze-onboarding-'));
process.env.API_URL = 'http://test';
process.env.AI_INTERNAL_SECRET = 'test-secret';
process.env.SIGNUP = 'on';
delete process.env.SMTP_URL;

const { buildApp } = await import('../src/app');
const { pool } = await import('../src/db/pool');
const { migrate } = await import('../src/db/migrate');
const { outbox } = await import('../src/lib/mail');
type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;

function client() {
  let cookie = '';
  const call = async (method: string, url: string, body?: unknown) => {
    const r = await app.inject({
      method: method as never, url: '/api' + url,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = r.headers['set-cookie'];
    if (set) cookie = String(Array.isArray(set) ? set[0] : set).split(';')[0];
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
  };
  const ok = async (method: string, url: string, body?: unknown) => {
    const r = await call(method, url, body);
    if (r.status >= 400) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return { call, get: (u: string) => ok('GET', u), post: (u: string, b?: unknown) => ok('POST', u, b ?? {}) };
}

const signup = (email: string, sampleData: boolean) => ({
  planSeats: { growth: 5 }, cycle: 'monthly', sampleData,
  user: { name: 'Pat Owner', email, password: 'correct-horse-1', title: 'Owner' },
  company: { name: `Co ${email}`, phone: '555', email, address: '1 Main', city: 'Columbus', state: 'OH', zip: '43215', licenseNo: '' },
  termsSigner: 'Pat Owner', card: { last4: '4242', brand: 'Visa' },
});

beforeAll(async () => {
  await pool.query('drop schema public cascade; create schema public;');
  await migrate(() => {});
  app = await buildApp({ logger: false });
});
afterAll(async () => { await app?.close(); await pool.end(); });

describe('first-run setup on the server', () => {
  it('is due for a new empty workspace and done once marked complete', async () => {
    const A = client();
    const acct = await A.post('/auth/register', signup('owner@onboard.dev', false));
    expect(acct.onboardedAt).toBeNull();
    expect((await A.get('/account')).onboardedAt).toBeNull();
    const done = await A.post('/account/onboarding/complete');
    expect(typeof done.onboardedAt).toBe('string');
    // Marking it again keeps the first time.
    const again = await A.post('/account/onboarding/complete');
    expect(again.onboardedAt).toBe(done.onboardedAt);
    expect((await A.get('/auth/session')).onboardedAt).toBe(done.onboardedAt);
  });

  it('skips the steps for a sample workspace', async () => {
    const S = client();
    const acct = await S.post('/auth/register', signup('sample@onboard.dev', true));
    expect(typeof acct.onboardedAt).toBe('string');
  });

  it('only lets an owner or admin finish it', async () => {
    const O = client();
    await O.post('/auth/register', signup('boss@onboard.dev', false));
    await O.post('/members/invite', { name: 'Field Fran', email: 'fran@onboard.dev', role: 'Journeyman' });
    const mail = outbox.find((m) => m.to === 'fran@onboard.dev');
    const token = /token=([\w-]+)/.exec(mail!.text)![1];
    const F = client();
    await F.post('/auth/accept-invite', { token, password: 'correct-horse-2' });
    const r = await F.call('POST', '/account/onboarding/complete');
    expect(r.status).toBe(403);
    expect((await O.get('/account')).onboardedAt).toBeNull();
  });

  it('marks workspaces that existed before the change as already set up', async () => {
    await pool.query(`delete from schema_migrations where name = '008_company_onboarding.sql'`);
    await pool.query('update companies set onboarded_at = null');
    await migrate(() => {});
    const left = (await pool.query('select count(*)::int n from companies where onboarded_at is null')).rows[0].n;
    expect(left).toBe(0);
  });
});

describe('first-run setup rules', () => {
  const acct = (onboardedAt: string | null | undefined) => ({ onboardedAt } as Account);
  it('shows to owners and admins of new workspaces only', () => {
    expect(needsOnboarding(acct(null), { role: 'Owner' })).toBe(true);
    expect(needsOnboarding(acct(null), { role: 'Admin' })).toBe(true);
    expect(needsOnboarding(acct(null), { role: 'Foreman' })).toBe(false);
    expect(needsOnboarding(acct(null), { role: 'Estimator' })).toBe(false);
    expect(needsOnboarding(acct(null), { role: 'Owner' }, true)).toBe(false);
    expect(needsOnboarding(acct(null), undefined)).toBe(false);
    expect(needsOnboarding(acct('2026-11-17T00:00:00Z'), { role: 'Owner' })).toBe(false);
    expect(needsOnboarding(acct(undefined), { role: 'Owner' })).toBe(false);
    expect(needsOnboarding(null, { role: 'Owner' })).toBe(false);
  });

  it('checks invite rows, ignoring blank ones', () => {
    const r = checkInvites([
      { name: 'Ann Lee', email: ' Ann@Co.com ', role: 'Foreman' },
      { name: '', email: '', role: 'Journeyman' },
      { name: 'B', email: 'not-an-email', role: 'Journeyman' },
      { name: 'Taken', email: 'owner@co.com', role: 'Admin' },
      { name: 'Ann Again', email: 'ann@co.com', role: 'Apprentice' },
    ], ['Owner@co.com'], 10);
    expect(r.ready).toEqual([{ name: 'Ann Lee', email: 'ann@co.com', role: 'Foreman' }]);
    expect(r.errors).toEqual({
      2: { name: 'Enter a name', email: 'Enter a valid email' },
      3: { email: 'Already on the team' },
      4: { email: 'Already on the team' },
    });
    expect(r.seatsError).toBeUndefined();
  });

  it('stops at the number of open seats', () => {
    const rows = [{ name: 'Al', email: 'a@x.co', role: 'Foreman' as const }, { name: 'Bo', email: 'b@x.co', role: 'Foreman' as const }];
    expect(checkInvites(rows, [], 1).seatsError).toMatch(/1 open seat\. Remove 1/);
    expect(checkInvites(rows, [], 0).seatsError).toMatch(/All seats/);
    expect(checkInvites(rows, [], 2).seatsError).toBeUndefined();
  });

  it('needs a project name and a client', () => {
    expect(checkFirstProject({ clientId: '', newClientName: '', name: '', address: '' })).toEqual({ name: 'Enter a project name', client: 'Enter the client or general contractor' });
    expect(checkFirstProject({ clientId: 'cl-1', newClientName: '', name: 'Main St', address: '' })).toEqual({});
    expect(checkFirstProject({ clientId: '', newClientName: 'Turner', name: 'Main St', address: '' })).toEqual({});
  });
});
