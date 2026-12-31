// Drawing files. With the Node API (VITE_API_URL) they're uploaded to MinIO through the server, keyed by takeoff id;
// otherwise they're kept on this device in IndexedDB (localStorage is far too small for PDFs).
import { useSyncExternalStore } from 'react';
import { API_URL, request, useServer } from '@/api/http';

const DB = 'breeze-files', STORE = 'files';
const memory = new Map<string, Blob>();

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((res, rej) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

export async function saveFile(key: string, blob: Blob) {
  memory.set(key, blob);
  if (useServer) { await request('PUT', `/takeoffs/${key}/file`, blob.type ? blob : new Blob([blob], { type: 'application/pdf' })); return; }
  try { await tx('readwrite', (s) => s.put(blob, key)); } catch { /* private mode: keep it for this session only */ }
}
/** `remote: false` skips asking the server when we already know it has no file (a takeoff with no drawing uploaded),
 *  so opening one doesn't log a failed request. */
export async function loadFile(key: string, { remote = true }: { remote?: boolean } = {}): Promise<Blob | null> {
  if (memory.has(key)) return memory.get(key)!;
  if (useServer) {
    // The demo takeoff lives only in this browser; the server has no drawing for it.
    if (!remote || key.startsWith('demo-')) return null;
    try {
      const { url } = await request<{ url: string }>('GET', `/takeoffs/${key}/file?redirect=0`);
      const r = await fetch(url);
      if (!r.ok) return null;
      const b = await r.blob();
      memory.set(key, b);
      return b;
    } catch { return null; }
  }
  try { return ((await tx('readonly', (s) => s.get(key))) as Blob | undefined) ?? null; } catch { return null; }
}

// ---- Background drawing uploads -------------------------------------------------------------------------------
// Starting a takeoff goes straight to its progress screen; the PDF keeps uploading here and reports its progress.

export type UploadState = { pct: number; error?: string };
const uploads = new Map<string, UploadState & { file: Blob; onDone: () => void }>();
const subs = new Set<() => void>();
let version = 0;
const emit = () => { version++; subs.forEach((f) => f()); };

function send(key: string) {
  const u = uploads.get(key);
  if (!u) return;
  u.error = undefined; u.pct = 0; emit();
  const xhr = new XMLHttpRequest();
  xhr.open('PUT', `${API_URL}/takeoffs/${key}/file`);
  xhr.withCredentials = true;
  xhr.setRequestHeader('Content-Type', u.file.type || 'application/pdf');
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) { u.pct = Math.min(99, Math.round((e.loaded / e.total) * 100)); emit(); } };
  xhr.onload = () => {
    if (xhr.status >= 200 && xhr.status < 300) { uploads.delete(key); emit(); u.onDone(); return; }
    let msg = '';
    try { msg = JSON.parse(xhr.responseText)?.error ?? ''; } catch { /* gateway page */ }
    u.error = msg || "The drawing didn't finish uploading. Please try again."; emit();
  };
  xhr.onerror = () => { u.error = "The drawing didn't finish uploading. Check your connection and try again."; emit(); };
  xhr.send(u.file);
}

/** Upload a takeoff's PDF in the background; `onDone` runs once the server has it. */
export function uploadInBackground(key: string, blob: Blob, onDone: () => void): Promise<void> {
  memory.set(key, blob); // the progress screen shows the drawing right away
  if (!useServer) return saveFile(key, blob).then(onDone);
  return new Promise<void>((resolve) => {
    uploads.set(key, { pct: 0, file: blob, onDone: () => { onDone(); resolve(); } });
    send(key);
  });
}
export const retryUpload = (key: string) => send(key);

export function useUpload(key: string | undefined): UploadState | undefined {
  useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => version);
  const u = key ? uploads.get(key) : undefined;
  return u ? { pct: u.pct, error: u.error } : undefined;
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if ([...uploads.values()].some((u) => !u.error)) { e.preventDefault(); e.returnValue = ''; }
  });
}
