// Photos and signatures arrive from the app as data: URLs. They're stored in the "field" bucket and the row keeps
// only the storage key; reads swap the key back for a signed link, so the app's `dataUrl` still works as an img src.
import type { Photo } from '@shared/types';
import { extFor, fileUrl, parseDataUrl, storage } from '../lib/storage';
import { bad } from '../lib/errors';
import type { Ctx } from './ctx';

export interface StoredPhoto { id: string; name: string; key: string }
export interface StoredSignature { name: string; title: string; key: string; at: string }

const MAX_IMAGE = 15 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml', 'image/heic', 'image/gif'];

export async function putDataUrl(ctx: Pick<Ctx, 'companyId'>, dataUrl: string, folder: string) {
  const f = parseDataUrl(dataUrl);
  if (!f) throw bad('That file could not be read');
  if (!IMAGE_TYPES.includes(f.contentType)) throw bad('Photos must be JPEG, PNG, WebP, HEIC or SVG');
  if (f.buffer.length > MAX_IMAGE) throw bad('Photos must be under 15 MB');
  const key = `${ctx.companyId}/${folder}/${crypto.randomUUID()}.${extFor(f.contentType)}`;
  await storage.put('field', key, f.buffer, f.contentType);
  return key;
}

/** Store new photos, keep the keys of ones the app sent back unchanged, drop the rest. */
export async function storePhotos(ctx: Pick<Ctx, 'companyId'>, incoming: unknown, existing: StoredPhoto[] = [], folder = 'photos'): Promise<StoredPhoto[]> {
  if (incoming === undefined) return existing;
  if (!Array.isArray(incoming)) throw bad('photos must be a list');
  const out: StoredPhoto[] = [];
  for (const p of incoming as Partial<Photo & StoredPhoto>[]) {
    const id = typeof p.id === 'string' && p.id ? p.id : crypto.randomUUID();
    const name = typeof p.name === 'string' ? p.name.slice(0, 200) : 'photo';
    if (typeof p.dataUrl === 'string' && p.dataUrl.startsWith('data:')) out.push({ id, name, key: await putDataUrl(ctx, p.dataUrl, folder) });
    else {
      const ex = existing.find((e) => e.id === id);
      if (ex) out.push({ ...ex, name });
    }
  }
  return out;
}

export const presentPhotos = (photos: unknown): Photo[] =>
  Array.isArray(photos) ? (photos as (StoredPhoto & Partial<Photo>)[]).map((p) => ({ id: p.id, name: p.name, dataUrl: p.key ? fileUrl('field', p.key) : p.dataUrl ?? '' })) : [];

export const presentSignature = (s: unknown) => {
  if (!s || typeof s !== 'object') return undefined;
  const x = s as StoredSignature & { dataUrl?: string };
  return { name: x.name, title: x.title, at: x.at, dataUrl: x.key ? fileUrl('field', x.key) : x.dataUrl ?? '' };
};
