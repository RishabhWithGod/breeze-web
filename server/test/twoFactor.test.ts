// Two-step sign-in, end to end against a real Postgres (same setup as api.test.ts), plus the TOTP math.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? 'postgres://breeze:breeze@localhost:5432/breeze_test';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), 'breeze-test-'));
process.env.API_URL = 'http://test';
process.env.SIGNUP = 'on';
delete process.env.SMTP_URL;

const { buildApp } = await import('../src/app');
const { pool } = await import('../src/db/pool');
const { migrate } = await import('../src/db/migrate');
const { outbox } = await import('../src/lib/mail');
const { base32Decode, base32Encode, hotp, stepAt, verifyTotp } = await import('../src/lib/totp');
const { maskEmail } = await import('../src/services/twoFactor');

let app: Awaited<ReturnType<typeof buildApp>>;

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
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, setCookie: !!set };
  };
  const ok = async (method: string, url: string, body?: unknown) => {
    const r = await call(method, url, body);
    if (r.status >= 400) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return { call, get: (u: string) => ok('GET', u), post: (u: string, b?: unknown) => ok('POST', u, b ?? {}) };
}

const signup = (email: string) => ({
  planSeats: { growth: 3 }, cycle: 'monthly', sampleData: false,
  user: { name: 'Sam Secure', email, password: 'correct-horse-1', title: 'Owner' },
  company: { name: `Co ${email}`, phone: '555', email, address: '1 Main', city: 'Columbus', state: 'OH', zip: '43215', licenseNo: '' },
  termsSigner: 'Sam Secure', card: { last4: '4242', brand: 'Visa' },
});
const lastCode = (to: string) => outbox.find((m) => m.to === to)!.text.match(/code is (\d{6})/)![1];

beforeAll(async () => {
  await pool.query('drop schema public cascade; create schema public;');
  await migrate(() => {});
  app = await buildApp({ logger: false });
});
afterAll(async () => { await app?.close(); await pool.end(); });

describe('TOTP math', () => {
  it('matches the RFC 6238 test vector and round-trips base32', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
    expect(hotp(secret, Math.floor(59 / 30))).toBe('287082');
    expect(hotp(secret, Math.floor(1111111109 / 30))).toBe('081804');
  });
  it('accepts one step of clock drift and refuses replays', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    const now = 1_700_000_000_000;
    const s = stepAt(now);
    expect(verifyTotp(secret, hotp(secret, s - 1), null, now)).toBe(s - 1);
    expect(verifyTotp(secret, hotp(secret, s + 1), null, now)).toBe(s + 1);
    expect(verifyTotp(secret, hotp(secret, s - 2), null, now)).toBeNull();
    expect(verifyTotp(secret, hotp(secret, s), s, now)).toBeNull();
    expect(verifyTotp(secret, 'abcdef', null, now)).toBeNull();
  });
  it('masks the email it hints at', () => expect(maskEmail('john@abcelectric.com')).toBe('jo•••@abcelectric.com'));
});

describe('two-step sign-in', () => {
  const U = client();
  const email = 'secure@test.dev';
  const login = () => U.call('POST', '/auth/login', { email, password: 'correct-horse-1' });
  let secret = '';
  let enrolledStep = 0;
  let backup: string[] = [];

  it('starts off, and turns on with an authenticator app', async () => {
    await U.post('/auth/register', signup(email));
    expect(await U.get('/account/2fa')).toMatchObject({ enabled: false, method: null, backupCodesLeft: 0 });
    const start = await U.post('/account/2fa/totp/start');
    expect(start.uri).toMatch(/^otpauth:\/\/totp\/Breeze:/);
    expect(start.qrSvg).toContain('<svg');
    secret = start.secret.replace(/\s/g, '');
    expect((await U.call('POST', '/account/2fa/totp/confirm', { code: '000000' })).body.field).toBe('code');
    enrolledStep = stepAt();
    const on = await U.post('/account/2fa/totp/confirm', { code: hotp(secret, enrolledStep) });
    backup = on.backupCodes;
    expect(backup).toHaveLength(10);
    expect(new Set(backup).size).toBe(10);
    expect(on.status).toMatchObject({ enabled: true, method: 'totp', backupCodesLeft: 10 });
    expect(outbox[0].subject).toMatch(/sign-in settings changed/);
  });

  it('asks for a code after the password, with no session until then', async () => {
    await U.post('/auth/logout');
    const r = await login();
    expect(r.status).toBe(200);
    expect(r.setCookie).toBe(false);
    expect(r.body).toMatchObject({ twoFactorRequired: true, method: 'totp', emailHint: 'se•••@test.dev' });
    expect(await U.get('/auth/session')).toBeNull();
    expect((await U.call('GET', '/members')).status).toBe(401);
    // The code used to turn it on can't be used again; the next one can.
    expect((await U.call('POST', '/auth/2fa/verify', { challenge: r.body.challenge, code: hotp(secret, enrolledStep) })).status).toBe(400);
    const acct = await U.post('/auth/2fa/verify', { challenge: r.body.challenge, code: hotp(secret, enrolledStep + 1) });
    expect(acct.user.email).toBe(email);
    expect((await U.get('/auth/session')).user.email).toBe(email);
    // A challenge is good for one sign-in only.
    expect((await U.call('POST', '/auth/2fa/verify', { challenge: r.body.challenge, code: '123456' })).status).toBe(400);
  });

  it('falls back to a code by email', async () => {
    await U.post('/auth/logout');
    const r = (await login()).body;
    const sent = await U.post('/auth/2fa/email', { challenge: r.challenge });
    expect(sent).toMatchObject({ sent: true });
    expect((await U.call('POST', '/auth/2fa/email', { challenge: r.challenge })).status).toBe(400); // too soon
    const acct = await U.post('/auth/2fa/verify', { challenge: r.challenge, code: ` ${lastCode(email)} ` });
    expect(acct.user.email).toBe(email);
  });

  it('takes each backup code once', async () => {
    await U.post('/auth/logout');
    let r = (await login()).body;
    await U.post('/auth/2fa/verify', { challenge: r.challenge, code: backup[0].toUpperCase() });
    expect((await U.get('/account/2fa')).backupCodesLeft).toBe(9);
    await U.post('/auth/logout');
    r = (await login()).body;
    expect((await U.call('POST', '/auth/2fa/verify', { challenge: r.challenge, code: backup[0] })).status).toBe(400);
    await U.post('/auth/2fa/verify', { challenge: r.challenge, code: backup[1].replace('-', '') });
  });

  it('locks a challenge after too many wrong codes', async () => {
    await U.post('/auth/logout');
    const r = (await login()).body;
    for (let i = 0; i < 5; i++) expect((await U.call('POST', '/auth/2fa/verify', { challenge: r.challenge, code: '999999' })).status).toBe(400);
    const last = await U.call('POST', '/auth/2fa/verify', { challenge: r.challenge, code: backup[2] });
    expect(last.status).toBe(400);
    expect(last.body.error).toMatch(/password again/);
    const ok = (await login()).body;
    await U.post('/auth/2fa/verify', { challenge: ok.challenge, code: backup[2] });
  });

  it('regenerates backup codes and turns off only with the password', async () => {
    expect((await U.call('POST', '/account/2fa/backup-codes', { password: 'nope' })).body.field).toBe('password');
    const fresh = await U.post('/account/2fa/backup-codes', { password: 'correct-horse-1' });
    expect(fresh.status.backupCodesLeft).toBe(10);
    expect((await U.call('POST', '/account/2fa/disable', { password: 'nope' })).status).toBe(400);
    expect(await U.post('/account/2fa/disable', { password: 'correct-horse-1' })).toMatchObject({ enabled: false });
    await U.post('/auth/logout');
    const r = await login();
    expect(r.body.user.email).toBe(email);
    expect(r.setCookie).toBe(true);
  });

  it('uses email codes as the main method', async () => {
    await U.post('/account/2fa/email/start');
    expect((await U.call('POST', '/account/2fa/email/confirm', { code: '000000' })).status).toBe(400);
    const on = await U.post('/account/2fa/email/confirm', { code: lastCode(email) });
    expect(on.status).toMatchObject({ enabled: true, method: 'email' });
    await U.post('/auth/logout');
    const r = (await login()).body;
    expect(r.method).toBe('email');
    const acct = await U.post('/auth/2fa/verify', { challenge: r.challenge, code: lastCode(email) });
    expect(acct.user.email).toBe(email);
  });

  it('turns away a missing or expired challenge', async () => {
    expect((await U.call('POST', '/auth/2fa/verify', { challenge: 'nope', code: '123456' })).body.error).toMatch(/timed out/);
    await U.post('/auth/logout');
    const r = (await login()).body;
    await pool.query(`update two_factor_challenges set expires_at = now() - interval '1 minute'`);
    expect((await U.call('POST', '/auth/2fa/verify', { challenge: r.challenge, code: lastCode(email) })).body.error).toMatch(/timed out/);
  });
});
