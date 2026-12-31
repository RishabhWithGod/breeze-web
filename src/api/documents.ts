// Document management for the web app. With the Node API (VITE_API_URL) everything goes to the server; otherwise
// folders and document details are kept in localStorage and the files themselves in IndexedDB on this device.
import type {
  DocDetail, DocFolder, DocItem, DocListing, DocPatch, DocScope, DocShare, DocUploadInput, DocVersion,
} from './documentTypes';
import { DOC_NAME_MAX, FOLDER_NAME_MAX, docContentType, docDefaultName } from './documentTypes';
import { ApiError } from './errors';
import { API_URL, request, useServer } from './http';
import { loadDb } from './store';
import { uid } from '@/lib/format';

export interface DocumentsApi {
  list(q: DocScope & { folderId?: string | null; q?: string }): Promise<DocListing>;
  folders(scope: DocScope): Promise<DocFolder[]>;
  createFolder(input: DocScope & { name: string; parentId?: string | null }): Promise<DocFolder>;
  updateFolder(id: string, p: { name?: string; parentId?: string | null }): Promise<DocFolder>;
  removeFolder(id: string): Promise<boolean>;
  upload(input: DocUploadInput): Promise<DocDetail>;
  get(id: string): Promise<DocDetail>;
  update(id: string, p: DocPatch): Promise<DocDetail>;
  remove(id: string): Promise<boolean>;
  addVersion(id: string, file: Blob, fileName: string, note?: string): Promise<DocDetail>;
  restore(id: string, version: number): Promise<DocDetail>;
  /** Opens (PDFs, images) or downloads the file. */
  open(id: string, version?: number): Promise<void>;
  /** The file's bytes (the current version), for files the app reads itself, like 3D models. */
  blob(id: string): Promise<Blob>;
  share(id: string, days: number): Promise<DocShare>;
  revokeShare(id: string, shareId: string): Promise<boolean>;
  /** Share links need the online workspace; the on-device version can't hand out public links. */
  canShare: boolean;
}

const qs = (o: Record<string, string | null | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
};

/* ------------------------------------------------------------------ server */
async function sendFile<T>(path: string, file: Blob): Promise<T> {
  let res: Response;
  try {
    res = await fetch(API_URL + path, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
  } catch {
    throw new ApiError("Can't reach Breeze. Check your connection and try again.");
  }
  const text = await res.text();
  let data: { error?: string; field?: string } | null = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new ApiError(data?.error ?? (res.status === 413 ? 'That file is too large to upload' : `Upload failed (${res.status})`), data?.field, res.status);
  return data as T;
}

const remote: DocumentsApi = {
  list: (q) => request('GET', `/documents${qs({ projectId: q.projectId, jobId: q.jobId, folderId: q.folderId, q: q.q })}`),
  folders: (s) => request('GET', `/doc-folders${qs({ projectId: s.projectId, jobId: s.jobId })}`),
  createFolder: (input) => request('POST', '/doc-folders', input),
  updateFolder: (id, p) => request('PATCH', `/doc-folders/${id}`, p),
  removeFolder: (id) => request('DELETE', `/doc-folders/${id}`),
  upload: (i) => sendFile(`/documents/upload${qs({
    fileName: i.fileName, name: i.name, folderId: i.folderId, projectId: i.projectId, jobId: i.jobId, note: i.note, visibility: i.visibility, type: i.file.type,
  })}`, i.file),
  get: (id) => request('GET', `/documents/${id}`),
  update: (id, p) => request('PATCH', `/documents/${id}`, p),
  remove: (id) => request('DELETE', `/documents/${id}`),
  addVersion: (id, file, fileName, note) => sendFile(`/documents/${id}/versions${qs({ fileName, note, type: file.type })}`, file),
  restore: (id, v) => request('POST', `/documents/${id}/versions/${v}/restore`),
  async open(id, version) {
    // Open the tab first (synchronously, inside the click) so pop-up blockers allow it, then point it at the file.
    const w = window.open('', '_blank');
    try {
      const { url } = await request<{ url: string }>('GET', `/documents/${id}/download${qs({ redirect: '0', version: version ? String(version) : undefined })}`);
      if (w) w.location.href = url; else window.location.href = url;
    } catch (e) { w?.close(); throw e; }
  },
  async blob(id) {
    const { url } = await request<{ url: string }>('GET', `/documents/${id}/download?redirect=0`);
    const res = await fetch(url, { credentials: url.startsWith(API_URL) ? 'include' : 'omit' });
    if (!res.ok) throw new ApiError(`Couldn't download the file (${res.status})`);
    return res.blob();
  },
  share: (id, days) => request('POST', `/documents/${id}/shares`, { days }),
  revokeShare: (id, shareId) => request('DELETE', `/documents/${id}/shares/${shareId}`),
  canShare: true,
};

/* ------------------------------------------------------------------ on this device */
interface LocalVersion extends DocVersion { blobKey: string }
interface LocalDoc extends Omit<DocItem, 'fileName' | 'contentType' | 'sizeBytes'> { versions: LocalVersion[] }
interface LocalStore { folders: DocFolder[]; docs: LocalDoc[] }

const KEY = 'breeze.documents';
let mem: LocalStore | null = null;
const loadStore = (): LocalStore => {
  if (mem) return mem;
  try { const raw = localStorage.getItem(KEY); if (raw) return (mem = JSON.parse(raw) as LocalStore); } catch { /* fresh */ }
  return (mem = { folders: [], docs: [] });
};
const saveStore = (s: LocalStore) => { mem = s; try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* memory only */ } };

const IDB = 'breeze-documents', STORE = 'files';
const blobs = new Map<string, Blob>();
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(IDB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbDo<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  return new Promise((res, rej) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}
const putBlob = async (key: string, b: Blob) => { blobs.set(key, b); try { await idbDo('readwrite', (s) => s.put(b, key)); } catch { /* session only */ } };
const getBlob = async (key: string): Promise<Blob | null> => {
  if (blobs.has(key)) return blobs.get(key)!;
  try { return ((await idbDo('readonly', (s) => s.get(key))) as Blob | undefined) ?? null; } catch { return null; }
};
const dropBlob = async (key: string) => { blobs.delete(key); try { await idbDo('readwrite', (s) => s.delete(key)); } catch { /* ignore */ } };

const actor = () => loadDb().account?.user.name ?? 'You';
const now = () => new Date().toISOString();
const fail = (msg: string, field?: string): never => { throw new ApiError(msg, field); };
const clean = (v: unknown, max: number, label: string) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) fail(`Enter a ${label} name`, 'name');
  if (s.length > max) fail(`Keep the ${label} name under ${max} characters`, 'name');
  return s;
};
const scopeOf = (s: DocScope) => {
  const jobId = s.jobId || null;
  let projectId = s.projectId || null;
  if (jobId) projectId = loadDb().jobs.find((j) => j.id === jobId)?.projectId ?? projectId;
  return { projectId, jobId };
};
const inScope = (x: { projectId: string | null; jobId: string | null }, s: { projectId: string | null; jobId: string | null }) =>
  s.jobId ? x.jobId === s.jobId : s.projectId ? x.projectId === s.projectId && !x.jobId : !x.projectId && !x.jobId;
const toItem = (d: LocalDoc): DocItem => {
  const v = d.versions.find((x) => x.version === d.currentVersion) ?? d.versions[0];
  const { versions: _v, ...rest } = d;
  return { ...rest, fileName: v?.fileName ?? '', contentType: v?.contentType ?? 'application/octet-stream', sizeBytes: v?.sizeBytes ?? 0 };
};
const toDetail = (d: LocalDoc): DocDetail => ({
  ...toItem(d), shares: [],
  versions: [...d.versions].sort((a, b) => b.version - a.version).map(({ blobKey: _k, ...v }) => v),
});
const findFolder = (s: LocalStore, id: string) => s.folders.find((f) => f.id === id) ?? fail('Folder not found');
const findDoc = (s: LocalStore, id: string) => s.docs.find((d) => d.id === id) ?? fail('Document not found');
const pathOf = (s: LocalStore, id: string) => {
  const out: DocFolder[] = [];
  for (let f: DocFolder | undefined = s.folders.find((x) => x.id === id); f && out.length < 50; f = f.parentId ? s.folders.find((x) => x.id === f!.parentId) : undefined) out.unshift(f);
  return out;
};
const nameTaken = (s: LocalStore, sc: { projectId: string | null; jobId: string | null }, parentId: string | null, name: string, except?: string) =>
  s.folders.some((f) => f.id !== except && inScope(f, sc) && f.parentId === parentId && f.name.toLowerCase() === name.toLowerCase());
const delay = <T,>(v: T) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), 80));

const local: DocumentsApi = {
  async list(q) {
    const s = loadStore();
    let sc = scopeOf(q), folderId: string | null = null, path: DocFolder[] = [];
    if (q.folderId) { const f = findFolder(s, q.folderId); sc = { projectId: f.projectId, jobId: f.jobId }; folderId = f.id; path = pathOf(s, f.id); }
    const term = (q.q ?? '').trim().toLowerCase();
    const folders = s.folders.filter((f) => inScope(f, sc) && (term ? f.name.toLowerCase().includes(term) : f.parentId === folderId));
    const docs = s.docs.filter((d) => inScope(d, sc)).map(toItem)
      .filter((d) => (term ? d.name.toLowerCase().includes(term) || d.fileName.toLowerCase().includes(term) : d.folderId === folderId));
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    return delay({ folders: folders.sort(byName), documents: docs.sort(byName), path });
  },
  async folders(scope) {
    const sc = scopeOf(scope);
    return delay(loadStore().folders.filter((f) => inScope(f, sc)).sort((a, b) => a.name.localeCompare(b.name)));
  },
  async createFolder(input) {
    const s = structuredClone(loadStore());
    const name = clean(input.name, FOLDER_NAME_MAX, 'folder');
    let sc = scopeOf(input), parentId: string | null = null;
    if (input.parentId) { const p = findFolder(s, input.parentId); sc = { projectId: p.projectId, jobId: p.jobId }; parentId = p.id; }
    if (nameTaken(s, sc, parentId, name)) fail(`There's already a folder called ${name} here`, 'name');
    const f: DocFolder = { id: uid('fd-'), name, parentId, ...sc, createdBy: actor(), createdAt: now() };
    s.folders.push(f);
    saveStore(s);
    return delay(f);
  },
  async updateFolder(id, p) {
    const s = structuredClone(loadStore());
    const f = findFolder(s, id);
    const name = p.name !== undefined ? clean(p.name, FOLDER_NAME_MAX, 'folder') : f.name;
    const parentId = p.parentId !== undefined ? p.parentId || null : f.parentId;
    if (parentId && pathOf(s, parentId).some((x) => x.id === f.id)) fail("A folder can't go inside itself");
    if (nameTaken(s, f, parentId, name, f.id)) fail(`There's already a folder called ${name} here`, 'name');
    Object.assign(f, { name, parentId });
    saveStore(s);
    return delay(f);
  },
  async removeFolder(id) {
    const s = structuredClone(loadStore());
    const f = findFolder(s, id);
    if (s.folders.some((x) => x.parentId === id) || s.docs.some((d) => d.folderId === id)) fail(`${f.name} isn't empty. Move or delete what's inside first.`);
    s.folders = s.folders.filter((x) => x.id !== id);
    saveStore(s);
    return delay(true);
  },
  async upload(i) {
    if (!i.file.size) fail('That file is empty');
    const s = structuredClone(loadStore());
    let sc = scopeOf(i), folderId: string | null = null;
    if (i.folderId) { const f = findFolder(s, i.folderId); sc = { projectId: f.projectId, jobId: f.jobId }; folderId = f.id; }
    const name = i.name ? clean(i.name, DOC_NAME_MAX, 'document') : docDefaultName(i.fileName);
    const blobKey = uid('blob-');
    await putBlob(blobKey, i.file);
    const at = now(), by = actor();
    const d: LocalDoc = {
      id: uid('doc-'), name, folderId, ...sc, visibility: i.visibility ?? 'everyone', currentVersion: 1, createdBy: by, createdAt: at, updatedBy: by, updatedAt: at,
      versions: [{ version: 1, fileName: i.fileName, contentType: docContentType(i.fileName, i.file.type), sizeBytes: i.file.size, note: i.note?.trim() || 'First upload', uploadedBy: by, uploadedAt: at, blobKey }],
    };
    s.docs.push(d);
    saveStore(s);
    return delay(toDetail(d));
  },
  get: async (id) => delay(toDetail(findDoc(loadStore(), id))),
  async blob(id) {
    const d = findDoc(loadStore(), id);
    const v = d.versions.find((x) => x.version === d.currentVersion) ?? d.versions[d.versions.length - 1];
    const b = await getBlob(v.blobKey);
    if (!b) fail('That file is no longer stored in this browser');
    return b!;
  },
  async update(id, p) {
    const s = structuredClone(loadStore());
    const d = findDoc(s, id);
    if (p.name !== undefined) d.name = clean(p.name, DOC_NAME_MAX, 'document');
    if (p.visibility) d.visibility = p.visibility;
    if (p.folderId !== undefined) {
      if (p.folderId && !inScope(findFolder(s, p.folderId), d)) fail('Documents can only move to folders in the same project or job');
      d.folderId = p.folderId || null;
    }
    d.updatedBy = actor(); d.updatedAt = now();
    saveStore(s);
    return delay(toDetail(d));
  },
  async remove(id) {
    const s = structuredClone(loadStore());
    const d = findDoc(s, id);
    s.docs = s.docs.filter((x) => x.id !== id);
    saveStore(s);
    for (const k of new Set(d.versions.map((v) => v.blobKey))) await dropBlob(k);
    return delay(true);
  },
  async addVersion(id, file, fileName, note) {
    if (!file.size) fail('That file is empty');
    const s = structuredClone(loadStore());
    const d = findDoc(s, id);
    const blobKey = uid('blob-');
    await putBlob(blobKey, file);
    const v = Math.max(...d.versions.map((x) => x.version)) + 1;
    const at = now(), by = actor();
    d.versions.push({ version: v, fileName, contentType: docContentType(fileName, file.type), sizeBytes: file.size, note: note?.trim() ?? '', uploadedBy: by, uploadedAt: at, blobKey });
    Object.assign(d, { currentVersion: v, updatedBy: by, updatedAt: at });
    saveStore(s);
    return delay(toDetail(d));
  },
  async restore(id, version) {
    const s = structuredClone(loadStore());
    const d = findDoc(s, id);
    const old = d.versions.find((x) => x.version === version) ?? fail('Version not found');
    if (version === d.currentVersion) fail('That version is already the current one');
    const v = Math.max(...d.versions.map((x) => x.version)) + 1;
    const at = now(), by = actor();
    d.versions.push({ ...old, version: v, note: `Restored version ${version}`, uploadedBy: by, uploadedAt: at });
    Object.assign(d, { currentVersion: v, updatedBy: by, updatedAt: at });
    saveStore(s);
    return delay(toDetail(d));
  },
  async open(id, version) {
    const d = findDoc(loadStore(), id);
    const v = d.versions.find((x) => x.version === (version ?? d.currentVersion)) ?? fail('Version not found');
    const b = await getBlob(v.blobKey);
    if (!b) fail('This file is no longer on this device');
    const url = URL.createObjectURL(new Blob([b!], { type: v.contentType }));
    const a = document.createElement('a');
    a.href = url;
    if (v.contentType === 'application/pdf' || v.contentType.startsWith('image/')) a.target = '_blank'; else a.download = v.fileName;
    a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  },
  share: async () => fail('Share links are available in the online workspace.'),
  revokeShare: async () => fail('Share links are available in the online workspace.'),
  canShare: false,
};

export const documentsApi: DocumentsApi = useServer ? remote : local;
export default documentsApi;
