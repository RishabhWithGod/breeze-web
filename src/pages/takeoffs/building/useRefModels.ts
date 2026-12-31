// Loads the models from other trades for the Building view: downloads each file once per session, reads it (web-ifc for
// IFC, three.js for glTF/GLB, a plain reader for OBJ) and places it in the building's feet. Placement changes are cheap:
// only the reading is cached.
import { useEffect, useMemo, useState } from 'react';
import documentsApi from '@/api/documents';
import type { RefModel } from '@/api/types';
import { place, readGltf, readIfc, readObj, type IfcApiLike, type PlacedMesh, type RawMesh } from './refModels';

const cache = new Map<string, Promise<RawMesh[]>>();
let ifcApi: Promise<IfcApiLike> | null = null;

async function ifc(): Promise<IfcApiLike> {
  ifcApi ??= (async () => {
    const [{ IfcAPI }, wasm] = await Promise.all([import('web-ifc'), import('web-ifc/web-ifc.wasm?url')]);
    const api = new IfcAPI();
    // Single-threaded: the multi-threaded build needs cross-origin isolation headers the app doesn't send.
    await api.Init(() => wasm.default, true);
    return api as unknown as IfcApiLike;
  })();
  return ifcApi;
}

/** Reads a model file (already downloaded or just picked) into meshes. */
export async function readModelFile(format: RefModel['format'], blob: Blob): Promise<RawMesh[]> {
  if (format === 'ifc') return readIfc(await ifc(), new Uint8Array(await blob.arrayBuffer()));
  if (format === 'obj') return readObj(await blob.text());
  return readGltf(format === 'gltf' ? await blob.text() : await blob.arrayBuffer());
}

const load = (m: RefModel) => {
  const key = `${m.documentId}|${m.format}`;
  let p = cache.get(key);
  if (!p) {
    p = documentsApi.blob(m.documentId).then((b) => readModelFile(m.format, b));
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
};
/** Keeps what was just read from a picked file, so adding a model doesn't download it straight back. */
export const primeModel = (documentId: string, format: RefModel['format'], raw: RawMesh[]) => { cache.set(`${documentId}|${format}`, Promise.resolve(raw)); };

export interface RefState { status: 'loading' | 'ready' | 'error'; error?: string; objects: number }

export function useRefModels(models: RefModel[]) {
  const [raw, setRaw] = useState<Record<string, RawMesh[]>>({});
  const [state, setState] = useState<Record<string, RefState>>({});
  const ids = models.map((m) => `${m.id}|${m.documentId}|${m.format}`).join(',');
  useEffect(() => {
    let live = true;
    for (const m of models) {
      if (raw[m.id]) continue;
      setState((s) => ({ ...s, [m.id]: { status: 'loading', objects: 0 } }));
      load(m).then(
        (r) => { if (!live) return; setRaw((x) => ({ ...x, [m.id]: r })); setState((s) => ({ ...s, [m.id]: { status: 'ready', objects: r.length } })); },
        (e: unknown) => { if (live) setState((s) => ({ ...s, [m.id]: { status: 'error', error: e instanceof Error ? e.message : 'Could not read the file', objects: 0 } })); },
      );
    }
    return () => { live = false; };
  }, [ids]); // eslint-disable-line react-hooks/exhaustive-deps
  const placed = useMemo<PlacedMesh[]>(() => models.filter((m) => m.visible && raw[m.id]).flatMap((m) => place(m, raw[m.id])), [models, raw]);
  return { placed, state };
}
