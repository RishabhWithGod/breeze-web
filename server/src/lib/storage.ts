// Object storage for drawings, photos and signatures: MinIO (S3 API) on the VPS, or a local folder in development.
// Files are never public. The API hands out short-lived signed links to /api/files/<token>, which streams them.
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command, HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { config } from '../config';
import { sign } from './crypto';

export type Bucket = 'drawings' | 'field';
const bucketName = (b: Bucket) => (b === 'drawings' ? config.storage.bucketDrawings : config.storage.bucketField);

export interface StoredFile { stream: Readable; size?: number; contentType?: string }

interface Driver {
  put(bucket: Bucket, key: string, body: Buffer | Readable, contentType: string): Promise<void>;
  get(bucket: Bucket, key: string): Promise<StoredFile | null>;
  remove(bucket: Bucket, key: string): Promise<void>;
  /** Every key is written as `${companyId}/...` (see pdfKey, documents.ts, files.ts), so this is how a company's
   *  whole bucket of files is removed together when its account is purged, regardless of which table referenced
   *  them. */
  removeByPrefix(bucket: Bucket, prefix: string): Promise<void>;
  ensure(): Promise<void>;
}

const local = (): Driver => {
  const root = resolve(config.storage.localDir);
  const path = (b: Bucket, key: string) => {
    const p = resolve(join(root, bucketName(b), key));
    if (!p.startsWith(root)) throw new Error('bad storage key');
    return p;
  };
  return {
    async put(b, key, body, contentType) {
      const p = path(b, key);
      await mkdir(dirname(p), { recursive: true });
      if (Buffer.isBuffer(body)) await writeFile(p, body); else await pipeline(body, createWriteStream(p));
      await writeFile(p + '.type', contentType);
    },
    async get(b, key) {
      const p = path(b, key);
      try {
        const s = await stat(p);
        const type = await readFile(p + '.type', 'utf8').catch(() => 'application/octet-stream');
        return { stream: createReadStream(p), size: s.size, contentType: type };
      } catch { return null; }
    },
    async remove(b, key) { const p = path(b, key); await rm(p, { force: true }); await rm(p + '.type', { force: true }); },
    async removeByPrefix(b, prefix) { await rm(path(b, prefix.replace(/\/$/, '')), { recursive: true, force: true }); },
    async ensure() { await mkdir(root, { recursive: true }); },
  };
};

const s3 = (): Driver => {
  // Same client for MinIO (custom endpoint, path-style URLs) and Amazon S3 (no endpoint; credentials may also come
  // from the instance role or AWS_* env vars when S3_ACCESS_KEY is unset).
  const client = new S3Client({
    region: config.storage.region,
    ...(config.storage.endpoint ? { endpoint: config.storage.endpoint, forcePathStyle: true } : {}),
    ...(config.storage.accessKey ? { credentials: { accessKeyId: config.storage.accessKey, secretAccessKey: config.storage.secretKey } } : {}),
  });
  return {
    async put(b, key, body, contentType) {
      if (Buffer.isBuffer(body)) { await client.send(new PutObjectCommand({ Bucket: bucketName(b), Key: key, Body: body, ContentType: contentType })); return; }
      await new Upload({ client, params: { Bucket: bucketName(b), Key: key, Body: body, ContentType: contentType } }).done();
    },
    async get(b, key) {
      try {
        const r = await client.send(new GetObjectCommand({ Bucket: bucketName(b), Key: key }));
        return { stream: r.Body as Readable, size: r.ContentLength, contentType: r.ContentType };
      } catch (e) {
        if ((e as { name?: string }).name === 'NoSuchKey') return null;
        throw e;
      }
    },
    async remove(b, key) { await client.send(new DeleteObjectCommand({ Bucket: bucketName(b), Key: key })); },
    async removeByPrefix(b, prefix) {
      let token: string | undefined;
      do {
        const page = await client.send(new ListObjectsV2Command({ Bucket: bucketName(b), Prefix: prefix, ContinuationToken: token }));
        const keys = (page.Contents ?? []).map((o) => o.Key).filter((k): k is string => !!k);
        if (keys.length) await client.send(new DeleteObjectsCommand({ Bucket: bucketName(b), Delete: { Objects: keys.map((Key) => ({ Key })) } }));
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    },
    async ensure() {
      for (const b of ['drawings', 'field'] as Bucket[]) {
        try { await client.send(new HeadBucketCommand({ Bucket: bucketName(b) })); }
        catch {
          // MinIO: create on first run. On AWS the buckets are created ahead of time (with their region and policies).
          if (config.storage.endpoint) await client.send(new CreateBucketCommand({ Bucket: bucketName(b) }));
        }
      }
    },
  };
};

export const storage: Driver = config.storage.driver === 's3' ? s3() : local();

export async function readAll(f: StoredFile) {
  const chunks: Buffer[] = [];
  for await (const c of f.stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

/** A link the browser can use directly (img src, PDF fetch) without the session cookie. */
export const fileUrl = (bucket: Bucket, key: string, ttlSec = 6 * 3600, download?: string) =>
  `${config.apiUrl.replace(/\/$/, '')}/api/files/${sign({ b: bucket, k: key, ...(download ? { d: download } : {}) }, ttlSec)}`;

/** Decode a data: URL (photos and signatures from the app). */
export function parseDataUrl(s: string): { buffer: Buffer; contentType: string } | null {
  const m = s.match(/^data:([^;,]+)?((?:;[^;,]+)*?)(;base64)?,(.*)$/s);
  if (!m) return null;
  const type = m[1] || 'application/octet-stream';
  const buffer = m[3] ? Buffer.from(m[4], 'base64') : Buffer.from(decodeURIComponent(m[4]), 'utf8');
  return { buffer, contentType: type };
}
export const extFor = (type: string) => ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/heic': 'heic', 'application/pdf': 'pdf' } as Record<string, string>)[type] ?? 'bin';

export { Readable };
