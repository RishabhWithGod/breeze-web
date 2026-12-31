// Builds the Fastify app. index.ts starts it; tests build it in-process.
import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { config } from './config';
import { ApiError } from './lib/errors';
import { registerCountryGate } from './lib/geo';
import { apiRoutes } from './routes/api';
import { documentRoutes } from './routes/documents';
import { internalRoutes } from './routes/internal';
import { webhookRoutes } from './routes/webhooks';

/** Postgres error codes worth explaining to a person. */
const PG_ERRORS: Record<string, [number, string]> = {
  '23503': [400, 'That record is linked to something else, or something it points to no longer exists'],
  '23505': [409, 'That already exists'],
  '23514': [400, 'One of the values is not allowed'],
  '22P02': [400, 'One of the values is not valid'],
  '22007': [400, 'One of the dates is not valid'],
  '22008': [400, 'One of the dates is not valid'],
  '40001': [409, 'Someone else changed this at the same time. Try again.'],
};

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel, ...(config.isProd ? {} : { transport: undefined }) },
    trustProxy: true,
    routerOptions: { maxParamLength: 2000 }, // signed file and share-link tokens travel in the path
    bodyLimit: 2 * 1024 * 1024,
    genReqId: () => crypto.randomUUID(),
  });

  await app.register(cookie);
  await app.register(cors, { origin: config.corsOrigins, credentials: true, exposedHeaders: ['X-Session-Token'] });
  await app.register(rateLimit, { global: false });

  // Answers depend on who is signed in, so no browser or proxy (e.g. a control panel's caching Nginx) may keep them.
  // A route that wants caching sets its own Cache-Control.
  app.addHook('onSend', async (_req, reply, payload) => {
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'private, no-store');
    return payload;
  });

  // PDFs are uploaded as the raw request body and streamed straight to storage.
  app.addContentTypeParser(['application/pdf', 'application/octet-stream'], (_req, payload, done) => done(null, payload));

  app.setErrorHandler((err: FastifyError & { code?: string }, req, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send({ error: err.message, ...(err.field ? { field: err.field } : {}) });
    const pg = err.code ? PG_ERRORS[err.code] : undefined;
    if (pg) { req.log.info({ err }, 'database refused'); return reply.status(pg[0]).send({ error: pg[1] }); }
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
    req.log.error({ err }, 'request failed');
    return reply.status(500).send({ error: 'Something went wrong on our side. Try again in a moment.' });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'Not found' }));

  registerCountryGate(app);

  await app.register(apiRoutes, { prefix: '/api' });
  await app.register(documentRoutes, { prefix: '/api' });
  await app.register(internalRoutes, { prefix: '/internal' });
  await app.register(webhookRoutes, { prefix: '/api/webhooks' });
  return app;
}
