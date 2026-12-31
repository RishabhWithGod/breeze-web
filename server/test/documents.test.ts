// Document management end to end: folders, uploads, versions, downloads, share links, roles and company isolation.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATABASE_URL = process.env.DATABASE_URL_TEST ?? 'postgres://breeze:breeze@localhost:5432/breeze_test';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), 'breeze-docs-test-'));
process.env.API_URL = 'http://test';
process.env.SIGNUP = 'on';
process.env.MAX_UPLOAD_MB = '1';
delete process.env.SMTP_URL;

const { buildApp } = await import('../src/app');
const { pool, systemTx } = await import('../src/db/pool');
const { migrate } = await import('../src/db/migrate');
const { outbox } = await import('../src/lib/mail');
type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;

function client(cookie = '') {
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const isBuf = Buffer.isBuffer(body);
    const r = await app.inject({
      method: method as never, url: url.startsWith('http://test') ? url.replace('http://test', '') : '/api' + url,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': isBuf ? 'application/octet-stream' : 'application/json' } : {}), ...headers },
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
type Client = ReturnType<typeof client>;

const signup = (email: string) => ({
  planSeats: { platinum: 12 }, cycle: 'monthly', sampleData: false,
  user: { name: 'Pat Owner', email, password: 'correct-horse-1', title: 'Owner' },
  company: { name: `Co ${email}`, phone: '555', email, address: '1 Main', city: 'Columbus', state: 'OH', zip: '43215', licenseNo: 'EC-1' },
  termsSigner: 'Pat Owner', card: { last4: '4242', brand: 'Visa' },
});
const qs = (o: Record<string, string | undefined>) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined) as [string, string][]).toString();
const PDF1 = Buffer.from('%PDF-1.4 first version');
const PDF2 = Buffer.from('%PDF-1.4 second version, revised');

beforeAll(async () => {
  await pool.query('drop schema public cascade; create schema public;');
  await migrate(() => {});
  app = await buildApp({ logger: false });
});
afterAll(async () => { await app?.close(); await pool.end(); });

const O = client();
const Other = client();
let projectId = '', jobId = '', folderId = '', subId = '', docId = '';

describe('documents', () => {
  it('sets up a company with a project and a job', async () => {
    await O.post('/auth/register', signup('docs@test.dev'));
    const clientId = (await O.post('/clients', { name: 'GC' })).id;
    projectId = (await O.post('/projects', { clientId, name: 'Clinic', status: 'Active' })).id;
    jobId = (await O.post('/jobs', { name: 'Clinic build', projectId, estimateIds: [], startDate: '2026-11-01', endDate: '2027-02-01', type: 'Commercial' })).id;
  });

  it('creates folders per project, refuses duplicates and nests', async () => {
    const f = await O.post('/doc-folders', { name: 'Drawings', projectId });
    expect(f.projectId).toBe(projectId);
    expect(f.jobId).toBeNull();
    folderId = f.id;
    expect((await O.call('POST', '/doc-folders', { name: 'drawings', projectId })).status).toBe(400);
    // Same name is fine in a different scope.
    expect((await O.post('/doc-folders', { name: 'Drawings', jobId })).projectId).toBe(projectId);
    const sub = await O.post('/doc-folders', { name: 'Electrical', parentId: folderId });
    expect(sub.projectId).toBe(projectId);
    subId = sub.id;
    expect((await O.call('POST', '/doc-folders', { name: '   ', projectId })).status).toBe(400);
    // A folder can't move inside itself.
    expect((await O.call('PATCH', `/doc-folders/${folderId}`, { parentId: subId })).status).toBe(400);
  });

  it('uploads a document into a folder and lists it with a breadcrumb', async () => {
    const d = await O.ok('POST', `/documents/upload?${qs({ fileName: 'E-101 Power Plan.pdf', folderId: subId, note: 'Bid set' })}`, PDF1);
    docId = d.id;
    expect(d.name).toBe('E-101 Power Plan');
    expect(d.projectId).toBe(projectId);
    expect(d.contentType).toBe('application/pdf');
    expect(d.sizeBytes).toBe(PDF1.length);
    expect(d.versions).toHaveLength(1);
    expect(d.versions[0].note).toBe('Bid set');

    const top = await O.get(`/documents?${qs({ projectId })}`);
    expect(top.folders.map((x: { name: string }) => x.name)).toEqual(['Drawings']);
    expect(top.documents).toHaveLength(0);
    const inside = await O.get(`/documents?${qs({ folderId: subId })}`);
    expect(inside.documents.map((x: { id: string }) => x.id)).toEqual([docId]);
    expect(inside.path.map((x: { name: string }) => x.name)).toEqual(['Drawings', 'Electrical']);
    // Search covers the whole scope.
    expect((await O.get(`/documents?${qs({ projectId, q: 'power' })}`)).documents).toHaveLength(1);
    expect((await O.get(`/documents?${qs({ projectId, q: 'nothing-like-this' })}`)).documents).toHaveLength(0);
    // Company level and the job are separate scopes.
    expect((await O.get('/documents')).documents).toHaveLength(0);
    expect((await O.get(`/documents?${qs({ jobId })}`)).documents).toHaveLength(0);
  });

  it('refuses empty and oversize files', async () => {
    expect((await O.call('POST', `/documents/upload?${qs({ fileName: 'empty.pdf', projectId })}`, Buffer.alloc(0))).status).toBe(400);
    const big = await O.call('POST', `/documents/upload?${qs({ fileName: 'big.pdf', projectId })}`, Buffer.alloc(1024 * 1024 + 10, 1));
    expect([400, 413]).toContain(big.status);
    expect((await O.get(`/documents?${qs({ projectId })}`)).documents).toHaveLength(0);
  });

  it('keeps every version and restores an old one as a new version', async () => {
    const v2 = await O.ok('POST', `/documents/${docId}/versions?${qs({ fileName: 'E-101 rev A.pdf', note: 'Addendum 1' })}`, PDF2);
    expect(v2.currentVersion).toBe(2);
    expect(v2.fileName).toBe('E-101 rev A.pdf');
    expect(v2.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);

    const dl = await O.get(`/documents/${docId}/download?redirect=0`);
    expect((await app.inject({ method: 'GET', url: dl.url.replace('http://test', '') })).body).toBe(PDF2.toString());
    const old = await O.get(`/documents/${docId}/download?redirect=0&version=1`);
    expect((await app.inject({ method: 'GET', url: old.url.replace('http://test', '') })).body).toBe(PDF1.toString());

    const r = await O.post(`/documents/${docId}/versions/1/restore`);
    expect(r.currentVersion).toBe(3);
    expect(r.versions[0].note).toBe('Restored version 1');
    expect(r.sizeBytes).toBe(PDF1.length);
    expect((await O.call('POST', `/documents/${docId}/versions/3/restore`)).status).toBe(400);
    expect((await O.call('POST', `/documents/${docId}/versions/9/restore`)).status).toBe(404);
  });

  it('renames, moves within the scope only, and blocks deleting a folder that is not empty', async () => {
    const moved = await O.patch(`/documents/${docId}`, { name: 'Power plan', folderId });
    expect(moved.name).toBe('Power plan');
    expect(moved.folderId).toBe(folderId);
    const jobFolder = await O.post('/doc-folders', { name: 'Field copies', jobId });
    expect((await O.call('PATCH', `/documents/${docId}`, { folderId: jobFolder.id })).status).toBe(400);
    expect((await O.call('DELETE', `/doc-folders/${folderId}`)).status).toBe(400);
    await O.del(`/doc-folders/${subId}`);
  });

  it('shares by link, counts opens, and turns links off', async () => {
    expect((await O.call('POST', `/documents/${docId}/shares`, { days: 365 })).status).toBe(400);
    const s = await O.post(`/documents/${docId}/shares`, { days: 7 });
    expect(s.url).toMatch(/^http:\/\/test\/api\/shared\//);
    const pub = await app.inject({ method: 'GET', url: s.url.replace('http://test', '') });
    expect(pub.statusCode).toBe(200);
    expect(pub.body).toBe(PDF1.toString());
    expect(pub.headers['content-disposition']).toContain('inline');
    const d = await O.get(`/documents/${docId}`);
    expect(d.shares[0].openCount).toBe(1);
    expect(d.shares[0].url).toBeUndefined();

    await O.del(`/documents/${docId}/shares/${s.id}`);
    expect((await app.inject({ method: 'GET', url: s.url.replace('http://test', '') })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/shared/not-a-token' })).statusCode).toBe(404);
  });

  it('lets field roles read shared-with-everyone documents only, and change nothing', async () => {
    const office = await O.ok('POST', `/documents/upload?${qs({ fileName: 'Budget.xlsx', projectId, visibility: 'office' })}`, Buffer.from('xlsx-bytes'));
    expect(office.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await O.post('/members/invite', { name: 'Jo Crew', email: 'jo-docs@test.dev', role: 'Journeyman', hourlyCost: 30 });
    const token = outbox.find((x) => x.to === 'jo-docs@test.dev')!.text.match(/token=([\w-]+)/)![1];
    const J: Client = client();
    await J.post('/auth/accept-invite', { token, password: 'crew-password-1' });

    const top = await J.get(`/documents?${qs({ projectId })}`);
    expect(top.documents).toHaveLength(0); // the budget is office-only
    expect((await J.call('GET', `/documents/${office.id}`)).status).toBe(404);
    const d = await J.get(`/documents/${docId}`);
    expect(d.shares).toEqual([]);
    expect((await J.get(`/documents/${docId}/download?redirect=0`)).url).toBeTruthy();
    expect((await J.call('POST', '/doc-folders', { name: 'Mine', projectId })).status).toBe(403);
    expect((await J.call('POST', `/documents/upload?${qs({ fileName: 'x.pdf', projectId })}`, PDF1)).status).toBe(403);
    expect((await J.call('PATCH', `/documents/${docId}`, { name: 'x' })).status).toBe(403);
    expect((await J.call('DELETE', `/documents/${docId}`)).status).toBe(403);
    expect((await J.call('POST', `/documents/${docId}/shares`, { days: 1 })).status).toBe(403);
  });

  it('keeps companies apart', async () => {
    await Other.post('/auth/register', signup('other-docs@test.dev'));
    expect((await Other.call('GET', `/documents/${docId}`)).status).toBe(404);
    expect((await Other.call('GET', `/documents?${qs({ projectId })}`)).status).toBe(404);
    expect((await Other.call('POST', '/doc-folders', { name: 'Sneaky', parentId: folderId })).status).toBe(404);
    expect((await Other.call('DELETE', `/documents/${docId}`)).status).toBe(404);
  });

  it('deletes a document with all its versions and links', async () => {
    const s = await O.post(`/documents/${docId}/shares`, { days: 1 });
    await O.del(`/documents/${docId}`);
    expect((await O.call('GET', `/documents/${docId}`)).status).toBe(404);
    expect((await app.inject({ method: 'GET', url: s.url.replace('http://test', '') })).statusCode).toBe(404);
    expect(await systemTx(async (c) => Number((await c.query('select count(*) from document_versions where document_id = $1', [docId])).rows[0].count))).toBe(0);
    await O.del(`/doc-folders/${folderId}`);
  });
});
