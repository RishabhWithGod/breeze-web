// Calls from the Python AI service. Every request carries X-Breeze-Signature: hex HMAC-SHA256 of the raw body,
// keyed with AI_INTERNAL_SECRET. Keep /internal off the public internet (Nginx: allow 127.0.0.1 only).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from '../config';
import { hmacHex, safeEqualHex } from '../lib/crypto';
import { unauthorized } from '../lib/errors';
import { reportComplete, reportFailure, reportProgress } from '../ai/jobs';

declare module 'fastify' { interface FastifyRequest { rawBody?: Buffer } }

export async function internalRoutes(app: FastifyInstance) {
  // Keep the exact bytes for the signature check.
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 5 * 1024 * 1024 }, (req, body, done) => {
    (req as FastifyRequest).rawBody = body as Buffer;
    try { done(null, (body as Buffer).length ? JSON.parse((body as Buffer).toString('utf8')) : {}); } catch (e) { done(e as Error, undefined); }
  });
  app.addHook('preHandler', async (req) => {
    const sig = String(req.headers['x-breeze-signature'] ?? '');
    const want = hmacHex(config.internalSecret, req.rawBody ?? Buffer.alloc(0));
    if (!safeEqualHex(sig, want)) throw unauthorized('Bad signature');
  });
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  app.post('/ai-jobs/:id/progress', async (req) => reportProgress(id(req), req.body as never));
  app.post('/ai-jobs/:id/complete', async (req) => reportComplete(id(req), req.body as never, req.log));
  app.post('/ai-jobs/:id/fail', async (req) => reportFailure(id(req), req.body as never, req.log));
}
