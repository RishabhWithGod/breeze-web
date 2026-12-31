// Document management routes under /api: folders, uploads, versions, downloads and share links.
// Uploads stream the raw file as the request body; the file name and options travel in the query string.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { config } from '../config';
import { ApiError, bad, notFound } from '../lib/errors';
import { storage } from '../lib/storage';
import { docOpensInline } from '@shared/documentTypes';
import { documents, openShared } from '../services/documents';
import { authed, B, P, Q } from './http';

const streamOf = (req: FastifyRequest): Readable => {
  const body = req.body as Readable | undefined;
  if (!body || typeof body.pipe !== 'function') throw bad('Send the file as the request body');
  return body;
};
const versionParam = (v: string | undefined) => {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw bad('Unknown version');
  return n;
};

export async function documentRoutes(app: FastifyInstance) {
  // Any file type can be uploaded (Word, Excel, photos, CAD...): keep the body as a stream for this plugin's routes.
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
  const upload = { bodyLimit: config.maxUploadMb * 1024 * 1024 };

  app.get('/documents', authed((ctx, req) => documents.list(ctx, Q(req) as never)));
  app.get('/doc-folders', authed((ctx, req) => documents.folders(ctx, Q(req))));
  app.post('/doc-folders', authed((ctx, req) => documents.createFolder(ctx, B(req))));
  app.patch('/doc-folders/:id', authed((ctx, req) => documents.updateFolder(ctx, P(req).id, B(req))));
  app.delete('/doc-folders/:id', authed((ctx, req) => documents.removeFolder(ctx, P(req).id)));

  app.post('/documents/upload', upload, authed((ctx, req) => documents.upload(ctx, Q(req) as never, streamOf(req))));
  app.get('/documents/:id', authed((ctx, req) => documents.get(ctx, P(req).id)));
  app.patch('/documents/:id', authed((ctx, req) => documents.update(ctx, P(req).id, B(req))));
  app.delete('/documents/:id', authed((ctx, req) => documents.remove(ctx, P(req).id)));
  app.post('/documents/:id/versions', upload, authed((ctx, req) => documents.addVersion(ctx, P(req).id, Q(req) as never, streamOf(req))));
  app.post('/documents/:id/versions/:version/restore', authed((ctx, req) => documents.restore(ctx, P(req).id, versionParam(P(req).version)!)));
  app.get('/documents/:id/download', authed(async (ctx, req, reply) => {
    const r = await documents.download(ctx, P(req).id, versionParam(Q(req).version));
    if (Q(req).redirect === '0') return r;
    return reply.redirect(r.url);
  }));
  app.post('/documents/:id/shares', authed((ctx, req) => documents.share(ctx, P(req).id, B(req).days)));
  app.delete('/documents/:id/shares/:shareId', authed((ctx, req) => documents.revokeShare(ctx, P(req).id, P(req).shareId)));

  // Public: anyone with an unexpired, un-revoked link gets the document's current file.
  app.get('/shared/:token', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const s = await openShared(P(req).token);
    if (!s) throw new ApiError('This link has expired or was turned off. Ask the sender for a new one.', 404);
    const f = await storage.get('drawings', s.key);
    if (!f) throw notFound('Document');
    const name = s.fileName.replace(/["\\\r\n]/g, '');
    reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('Content-Disposition', `${docOpensInline(s.contentType) ? 'inline' : 'attachment'}; filename="${name}"`);
    if (f.size) reply.header('Content-Length', f.size);
    return reply.type(s.contentType).send(f.stream);
  });
}
