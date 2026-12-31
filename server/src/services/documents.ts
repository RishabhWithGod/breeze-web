// Document management: folders and files for the company, a project or a job. Every upload is kept as a numbered
// version (restoring an old one adds a new version that points at the same stored file), and office roles can hand
// out expiring, revocable share links. Field roles read documents marked "everyone"; only the office changes them.
import { Transform, type Readable } from 'node:stream';
import type {
  DocDetail, DocFolder, DocItem, DocListing, DocPatch, DocScope, DocShare, DocVersion, DocVisibility,
} from '@shared/documentTypes';
import { DOC_NAME_MAX, DOC_SHARE_DAYS, FOLDER_NAME_MAX, docContentType, docDefaultName, docOpensInline } from '@shared/documentTypes';
import { config } from '../config';
import { sign, verify } from '../lib/crypto';
import { bad, isUuid, notFound } from '../lib/errors';
import { fileUrl, storage } from '../lib/storage';
import { withCompany } from '../db/pool';
import { log, requireOffice, type Ctx } from './ctx';

type Row = Record<string, unknown>;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

const folderOut = (r: Row): DocFolder => ({
  id: r.id as string, name: r.name as string, parentId: (r.parent_id as string) ?? null, projectId: (r.project_id as string) ?? null,
  jobId: (r.job_id as string) ?? null, createdBy: r.created_by as string, createdAt: iso(r.created_at)!,
});
const versionOut = (r: Row): DocVersion => ({
  version: r.version as number, fileName: r.file_name as string, contentType: r.content_type as string, sizeBytes: Number(r.size_bytes),
  note: r.note as string, uploadedBy: r.uploaded_by as string, uploadedAt: iso(r.uploaded_at)!,
});
const shareOut = (r: Row): DocShare => ({
  id: r.id as string, createdBy: r.created_by as string, createdAt: iso(r.created_at)!, expiresAt: iso(r.expires_at)!,
  revokedAt: iso(r.revoked_at), openCount: r.open_count as number, lastOpenedAt: iso(r.last_opened_at),
});
const itemOut = (r: Row): DocItem => ({
  id: r.id as string, name: r.name as string, folderId: (r.folder_id as string) ?? null, projectId: (r.project_id as string) ?? null,
  jobId: (r.job_id as string) ?? null, visibility: r.visibility as DocVisibility, currentVersion: r.current_version as number,
  fileName: (r.file_name as string) ?? '', contentType: (r.content_type as string) ?? 'application/octet-stream', sizeBytes: Number(r.size_bytes ?? 0),
  createdBy: r.created_by as string, createdAt: iso(r.created_at)!, updatedBy: r.updated_by as string, updatedAt: iso(r.updated_at)!,
});

/** Documents with their current version's file details. */
const DOC_SELECT = `select d.*, v.file_name, v.content_type, v.size_bytes from documents d
  left join document_versions v on v.document_id = d.id and v.version = d.current_version`;

/* ------------------------------------------------------------------ scope */
interface Scope { projectId: string | null; jobId: string | null }

/** Validate a scope from the client. A job pins its project, so a job's documents also belong to its project. */
async function resolveScope(ctx: Ctx, s: DocScope): Promise<Scope> {
  const jobId = s.jobId || null, projectId = s.projectId || null;
  if (jobId) {
    if (!isUuid(jobId)) throw notFound('Job');
    const j = (await ctx.c.query('select project_id from jobs where id = $1', [jobId])).rows[0];
    if (!j) throw notFound('Job');
    if (projectId && projectId !== j.project_id) throw bad('That job belongs to a different project');
    return { projectId: j.project_id, jobId };
  }
  if (projectId) {
    if (!isUuid(projectId)) throw notFound('Project');
    if (!(await ctx.c.query('select 1 from projects where id = $1', [projectId])).rowCount) throw notFound('Project');
    return { projectId, jobId: null };
  }
  return { projectId: null, jobId: null };
}
/** SQL that matches rows in exactly this scope (a job's own documents, a project's own, or company-wide). */
function scopeWhere(s: Scope, alias: string, params: unknown[]) {
  if (s.jobId) { params.push(s.jobId); return `${alias}.job_id = $${params.length}`; }
  if (s.projectId) { params.push(s.projectId); return `${alias}.project_id = $${params.length} and ${alias}.job_id is null`; }
  return `${alias}.project_id is null and ${alias}.job_id is null`;
}
const sameScope = (a: Scope, b: { projectId: string | null; jobId: string | null }) => a.projectId === b.projectId && a.jobId === b.jobId;

async function loadFolder(ctx: Ctx, id: string, lock = false): Promise<DocFolder> {
  if (!isUuid(id)) throw notFound('Folder');
  const r = (await ctx.c.query(`select * from doc_folders where id = $1${lock ? ' for update' : ''}`, [id])).rows[0];
  if (!r) throw notFound('Folder');
  return folderOut(r);
}

async function loadDoc(ctx: Ctx, id: string, lock = false): Promise<DocItem> {
  if (!isUuid(id)) throw notFound('Document');
  if (lock) await ctx.c.query('select 1 from documents where id = $1 for update', [id]);
  const r = (await ctx.c.query(`${DOC_SELECT} where d.id = $1`, [id])).rows[0];
  if (!r || (ctx.field && r.visibility !== 'everyone')) throw notFound('Document');
  return itemOut(r);
}

const cleanName = (v: unknown, max: number, label: string) => {
  const s = typeof v === 'string' ? v.trim().replace(/[\u0000-\u001f]/g, '') : '';
  if (!s) throw bad(`Enter a ${label} name`, 'name');
  if (s.length > max) throw bad(`Keep the ${label} name under ${max} characters`, 'name');
  return s;
};
const visibilityOf = (v: unknown): DocVisibility => {
  if (v === undefined || v === null || v === '') return 'everyone';
  if (v !== 'everyone' && v !== 'office') throw bad('Choose who can see this document', 'visibility');
  return v;
};

async function folderNameTaken(ctx: Ctx, s: Scope, parentId: string | null, name: string, exceptId?: string) {
  const params: unknown[] = [];
  const where = scopeWhere(s, 'f', params);
  params.push(parentId, name, exceptId ?? null);
  const n = params.length;
  return !!(await ctx.c.query(
    `select 1 from doc_folders f where ${where} and f.parent_id is not distinct from $${n - 2} and lower(f.name) = lower($${n - 1}) and f.id is distinct from $${n}`, params,
  )).rowCount;
}

/** Breadcrumb from the top of the scope down to this folder. */
async function pathTo(ctx: Ctx, folderId: string): Promise<DocFolder[]> {
  const rows = (await ctx.c.query(
    `with recursive up as (select *, 0 as depth from doc_folders where id = $1
       union all select f.*, up.depth + 1 from doc_folders f join up on f.id = up.parent_id where up.depth < 50)
     select * from up order by depth desc`, [folderId],
  )).rows;
  return rows.map(folderOut);
}

/* ------------------------------------------------------------------ storage */
const MAX_BYTES = () => config.maxUploadMb * 1024 * 1024;
const storageKey = (ctx: Ctx, docId: string, fileName: string) => {
  const ext = (fileName.toLowerCase().match(/\.([a-z0-9]{1,8})$/)?.[1]) ?? 'bin';
  return `${ctx.companyId}/documents/${docId}/${crypto.randomUUID()}.${ext}`;
};
const safeFileName = (s: unknown) => {
  const n = typeof s === 'string' ? s.replace(/[\u0000-\u001f"\\/]/g, '').trim().slice(0, 200) : '';
  if (!n) throw bad('The file needs a name');
  return n;
};

/** Store an upload's bytes; counts them on the way so oversize files are refused. */
async function putBytes(ctx: Ctx, docId: string, fileName: string, body: Readable, contentType: string) {
  const key = storageKey(ctx, docId, fileName);
  let size = 0;
  const max = MAX_BYTES();
  const counter = new Transform({
    transform(chunk, _e, cb) { size += chunk.length; cb(size > max ? Object.assign(new Error(`Files must be under ${config.maxUploadMb} MB`), { tooBig: true }) : null, chunk); },
  });
  // The storage driver may attach its own listeners a tick later; a too-big error before then must not crash the API.
  counter.on('error', () => {});
  body.on('error', (e) => counter.destroy(e));
  try {
    await storage.put('drawings', key, body.pipe(counter), contentType);
  } catch (e) {
    await storage.remove('drawings', key).catch(() => {});
    if ((e as { tooBig?: boolean }).tooBig || size > max) throw bad(`Files must be under ${config.maxUploadMb} MB`);
    throw e;
  }
  if (!size) { await storage.remove('drawings', key).catch(() => {}); throw bad('That file is empty'); }
  return { key, size };
}

/* ------------------------------------------------------------------ service */
export interface UploadMeta extends DocScope { fileName: unknown; name?: unknown; folderId?: unknown; note?: unknown; visibility?: unknown; type?: unknown }

export const documents = {
  /** One folder level of a scope (or a search across the whole scope when q is given). */
  async list(ctx: Ctx, q: { projectId?: string; jobId?: string; folderId?: string; q?: string }): Promise<DocListing> {
    let scope: Scope;
    let folderId: string | null = null;
    let path: DocFolder[] = [];
    if (q.folderId) {
      const f = await loadFolder(ctx, q.folderId);
      scope = { projectId: f.projectId, jobId: f.jobId };
      folderId = f.id;
      path = await pathTo(ctx, f.id);
    } else scope = await resolveScope(ctx, q);
    const search = (q.q ?? '').trim().slice(0, 100);
    const fp: unknown[] = [];
    const dp: unknown[] = [];
    let fWhere = scopeWhere(scope, 'f', fp);
    let dWhere = scopeWhere(scope, 'd', dp);
    if (search) {
      fp.push(`%${search.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
      fWhere += ` and f.name ilike $${fp.length}`;
      dp.push(`%${search.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
      dWhere += ` and (d.name ilike $${dp.length} or v.file_name ilike $${dp.length})`;
    } else {
      fp.push(folderId); fWhere += ` and f.parent_id is not distinct from $${fp.length}`;
      dp.push(folderId); dWhere += ` and d.folder_id is not distinct from $${dp.length}`;
    }
    if (ctx.field) dWhere += ` and d.visibility = 'everyone'`;
    const folders = (await ctx.c.query(`select * from doc_folders f where ${fWhere} order by lower(f.name)`, fp)).rows.map(folderOut);
    const docs = (await ctx.c.query(`${DOC_SELECT} where ${dWhere} order by lower(d.name) limit 1000`, dp)).rows.map(itemOut);
    return { folders, documents: docs, path };
  },

  /** Every folder in a scope, for the "move to" picker. */
  async folders(ctx: Ctx, q: DocScope): Promise<DocFolder[]> {
    const s = await resolveScope(ctx, q);
    const p: unknown[] = [];
    return (await ctx.c.query(`select * from doc_folders f where ${scopeWhere(s, 'f', p)} order by lower(f.name)`, p)).rows.map(folderOut);
  },

  async createFolder(ctx: Ctx, body: Record<string, unknown>): Promise<DocFolder> {
    requireOffice(ctx);
    const name = cleanName(body.name, FOLDER_NAME_MAX, 'folder');
    let scope: Scope;
    let parentId: string | null = null;
    if (body.parentId) {
      const parent = await loadFolder(ctx, String(body.parentId));
      scope = { projectId: parent.projectId, jobId: parent.jobId };
      parentId = parent.id;
    } else scope = await resolveScope(ctx, body as DocScope);
    if (await folderNameTaken(ctx, scope, parentId, name)) throw bad(`There's already a folder called ${name} here`, 'name');
    const r = (await ctx.c.query(
      `insert into doc_folders (company_id, project_id, job_id, parent_id, name, created_by) values (my_company(), $1, $2, $3, $4, $5) returning *`,
      [scope.projectId, scope.jobId, parentId, name, ctx.actor],
    )).rows[0];
    return folderOut(r);
  },

  async updateFolder(ctx: Ctx, id: string, body: Record<string, unknown>): Promise<DocFolder> {
    requireOffice(ctx);
    const f = await loadFolder(ctx, id, true);
    const scope = { projectId: f.projectId, jobId: f.jobId };
    const name = body.name !== undefined ? cleanName(body.name, FOLDER_NAME_MAX, 'folder') : f.name;
    let parentId = f.parentId;
    if (body.parentId !== undefined) {
      parentId = body.parentId ? String(body.parentId) : null;
      if (parentId) {
        const parent = await loadFolder(ctx, parentId);
        if (!sameScope(scope, parent)) throw bad('Folders can only move within the same project or job');
        if ((await pathTo(ctx, parentId)).some((x) => x.id === f.id)) throw bad("A folder can't go inside itself");
      }
    }
    if (await folderNameTaken(ctx, scope, parentId, name, f.id)) throw bad(`There's already a folder called ${name} here`, 'name');
    const r = (await ctx.c.query('update doc_folders set name = $2, parent_id = $3 where id = $1 returning *', [f.id, name, parentId])).rows[0];
    return folderOut(r);
  },

  async removeFolder(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const f = await loadFolder(ctx, id, true);
    const inside = (await ctx.c.query(
      `select (select count(*) from doc_folders where parent_id = $1) + (select count(*) from documents where folder_id = $1) as n`, [f.id],
    )).rows[0].n as number;
    if (Number(inside) > 0) throw bad(`${f.name} isn't empty. Move or delete what's inside first.`);
    await ctx.c.query('delete from doc_folders where id = $1', [f.id]);
    return true;
  },

  /** A new document from an upload streamed in the request body. */
  async upload(ctx: Ctx, meta: UploadMeta, body: Readable): Promise<DocDetail> {
    requireOffice(ctx);
    const fileName = safeFileName(meta.fileName);
    let scope: Scope;
    let folderId: string | null = null;
    if (meta.folderId) {
      const f = await loadFolder(ctx, String(meta.folderId));
      scope = { projectId: f.projectId, jobId: f.jobId };
      folderId = f.id;
    } else scope = await resolveScope(ctx, meta);
    const name = meta.name ? cleanName(meta.name, DOC_NAME_MAX, 'document') : docDefaultName(fileName);
    const visibility = visibilityOf(meta.visibility);
    const note = typeof meta.note === 'string' ? meta.note.trim().slice(0, 500) : '';
    const contentType = docContentType(fileName, typeof meta.type === 'string' ? meta.type : undefined);
    const id = crypto.randomUUID();
    const { key, size } = await putBytes(ctx, id, fileName, body, contentType);
    await ctx.c.query(
      `insert into documents (id, company_id, project_id, job_id, folder_id, name, visibility, current_version, created_by, updated_by)
       values ($1, my_company(), $2, $3, $4, $5, $6, 1, $7, $7)`,
      [id, scope.projectId, scope.jobId, folderId, name, visibility, ctx.actor],
    );
    await ctx.c.query(
      `insert into document_versions (company_id, document_id, version, storage_key, file_name, content_type, size_bytes, note, uploaded_by)
       values (my_company(), $1, 1, $2, $3, $4, $5, $6, $7)`,
      [id, key, fileName, contentType, size, note || 'First upload', ctx.actor],
    );
    await log(ctx, `Uploaded ${name}`, scope.jobId ? { type: 'job', id: scope.jobId } : undefined);
    return documents.get(ctx, id);
  },

  async get(ctx: Ctx, id: string): Promise<DocDetail> {
    const d = await loadDoc(ctx, id);
    const versions = (await ctx.c.query('select * from document_versions where document_id = $1 order by version desc', [id])).rows.map(versionOut);
    const shares = ctx.field ? [] : (await ctx.c.query('select * from document_shares where document_id = $1 order by created_at desc', [id])).rows.map(shareOut);
    return { ...d, versions, shares };
  },

  async update(ctx: Ctx, id: string, patch: DocPatch): Promise<DocDetail> {
    requireOffice(ctx);
    const d = await loadDoc(ctx, id, true);
    const name = patch.name !== undefined ? cleanName(patch.name, DOC_NAME_MAX, 'document') : d.name;
    const visibility = patch.visibility !== undefined ? visibilityOf(patch.visibility) : d.visibility;
    let folderId = d.folderId;
    if (patch.folderId !== undefined) {
      folderId = patch.folderId || null;
      if (folderId) {
        const f = await loadFolder(ctx, folderId);
        if (!sameScope({ projectId: d.projectId, jobId: d.jobId }, f)) throw bad('Documents can only move to folders in the same project or job');
      }
    }
    await ctx.c.query('update documents set name = $2, visibility = $3, folder_id = $4, updated_by = $5, updated_at = now() where id = $1',
      [id, name, visibility, folderId, ctx.actor]);
    return documents.get(ctx, id);
  },

  async remove(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const d = await loadDoc(ctx, id, true);
    const keys = (await ctx.c.query('select distinct storage_key from document_versions where document_id = $1', [id])).rows.map((r) => r.storage_key as string);
    await ctx.c.query('delete from documents where id = $1', [id]);
    await log(ctx, `Deleted document ${d.name}`, d.jobId ? { type: 'job', id: d.jobId } : undefined);
    // Files go once the rows are gone; a failure here only leaves an unreferenced file behind.
    for (const k of keys) await storage.remove('drawings', k).catch((e) => ctx.log.warn({ err: e, key: k }, 'document file not removed'));
    return true;
  },

  /** Upload a new version of an existing document. */
  async addVersion(ctx: Ctx, id: string, meta: { fileName: unknown; note?: unknown; type?: unknown }, body: Readable): Promise<DocDetail> {
    requireOffice(ctx);
    const d = await loadDoc(ctx, id, true);
    const fileName = safeFileName(meta.fileName);
    const contentType = docContentType(fileName, typeof meta.type === 'string' ? meta.type : undefined);
    const note = typeof meta.note === 'string' ? meta.note.trim().slice(0, 500) : '';
    const { key, size } = await putBytes(ctx, id, fileName, body, contentType);
    const v = await nextVersion(ctx, id);
    await ctx.c.query(
      `insert into document_versions (company_id, document_id, version, storage_key, file_name, content_type, size_bytes, note, uploaded_by)
       values (my_company(), $1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, v, key, fileName, contentType, size, note, ctx.actor],
    );
    await ctx.c.query('update documents set current_version = $2, updated_by = $3, updated_at = now() where id = $1', [id, v, ctx.actor]);
    await log(ctx, `Uploaded version ${v} of ${d.name}`, d.jobId ? { type: 'job', id: d.jobId } : undefined);
    return documents.get(ctx, id);
  },

  /** Make an older version current again. History is kept: the restore is a new version pointing at the same file. */
  async restore(ctx: Ctx, id: string, version: number): Promise<DocDetail> {
    requireOffice(ctx);
    const d = await loadDoc(ctx, id, true);
    const old = (await ctx.c.query('select * from document_versions where document_id = $1 and version = $2', [id, version])).rows[0];
    if (!old) throw notFound('Version');
    if (version === d.currentVersion) throw bad('That version is already the current one');
    const v = await nextVersion(ctx, id);
    await ctx.c.query(
      `insert into document_versions (company_id, document_id, version, storage_key, file_name, content_type, size_bytes, note, uploaded_by)
       values (my_company(), $1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, v, old.storage_key, old.file_name, old.content_type, old.size_bytes, `Restored version ${version}`, ctx.actor],
    );
    await ctx.c.query('update documents set current_version = $2, updated_by = $3, updated_at = now() where id = $1', [id, v, ctx.actor]);
    await log(ctx, `Restored version ${version} of ${d.name}`, d.jobId ? { type: 'job', id: d.jobId } : undefined);
    return documents.get(ctx, id);
  },

  /** A short-lived link to the file (current version unless one is named). */
  async download(ctx: Ctx, id: string, version?: number): Promise<{ url: string; fileName: string; contentType: string }> {
    const d = await loadDoc(ctx, id);
    const v = version ?? d.currentVersion;
    const r = (await ctx.c.query('select storage_key, file_name, content_type from document_versions where document_id = $1 and version = $2', [id, v])).rows[0];
    if (!r) throw notFound('Version');
    const inline = docOpensInline(r.content_type);
    return { url: fileUrl('drawings', r.storage_key, 3600, inline ? undefined : r.file_name), fileName: r.file_name, contentType: r.content_type };
  },

  async share(ctx: Ctx, id: string, days: unknown): Promise<DocShare> {
    requireOffice(ctx);
    const d = await loadDoc(ctx, id);
    const n = Number(days ?? 7);
    if (!(DOC_SHARE_DAYS as readonly number[]).includes(n)) throw bad(`Links can last ${DOC_SHARE_DAYS.join(', ')} days`, 'days');
    const r = (await ctx.c.query(
      `insert into document_shares (company_id, document_id, created_by, expires_at) values (my_company(), $1, $2, now() + make_interval(days => $3::int)) returning *`,
      [id, ctx.actor, n],
    )).rows[0];
    await log(ctx, `Shared ${d.name} by link (${n} day${n === 1 ? '' : 's'})`, d.jobId ? { type: 'job', id: d.jobId } : undefined);
    return { ...shareOut(r), url: shareUrl(ctx.companyId, r.id as string, n) };
  },

  async revokeShare(ctx: Ctx, id: string, shareId: string) {
    requireOffice(ctx);
    const d = await loadDoc(ctx, id);
    if (!isUuid(shareId)) throw notFound('Share link');
    const r = await ctx.c.query('update document_shares set revoked_at = coalesce(revoked_at, now()) where id = $1 and document_id = $2', [shareId, id]);
    if (!r.rowCount) throw notFound('Share link');
    await log(ctx, `Turned off a share link for ${d.name}`, d.jobId ? { type: 'job', id: d.jobId } : undefined);
    return true;
  },
};

async function nextVersion(ctx: Ctx, id: string) {
  return ((await ctx.c.query('select coalesce(max(version), 0) + 1 as v from document_versions where document_id = $1', [id])).rows[0].v) as number;
}

/* ------------------------------------------------------------------ public share links */
const shareUrl = (companyId: string, shareId: string, days: number) =>
  `${config.apiUrl.replace(/\/$/, '')}/api/shared/${sign({ t: 'doc', c: companyId, s: shareId }, days * 86400)}`;

/** Resolve a share link to the document's current file, or null when it's unknown, expired or turned off. */
export async function openShared(token: string) {
  const t = verify<{ t: string; c: string; s: string }>(token);
  if (!t || t.t !== 'doc' || !isUuid(t.c) || !isUuid(t.s)) return null;
  return withCompany(t.c, async (c) => {
    const r = (await c.query(
      `select v.storage_key, v.file_name, v.content_type from document_shares s
       join documents d on d.id = s.document_id
       join document_versions v on v.document_id = d.id and v.version = d.current_version
       where s.id = $1 and s.revoked_at is null and s.expires_at > now()`, [t.s],
    )).rows[0];
    if (!r) return null;
    await c.query('update document_shares set open_count = open_count + 1, last_opened_at = now() where id = $1', [t.s]);
    return { key: r.storage_key as string, fileName: r.file_name as string, contentType: r.content_type as string };
  });
}
