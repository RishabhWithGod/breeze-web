// Starts the API: migrations, storage buckets, background loops (AI queue upkeep, QuickBooks outbox), HTTP server.
import { buildApp } from './app';
import { config } from './config';
import { migrate } from './db/migrate';
import { COMPANY_TZ, pool } from './db/pool';
import { storage } from './lib/storage';
import { requeueStale } from './ai/jobs';
import { purgeDeletedAccounts } from './services/purge';
import { startSimulator } from './ai/simulator';
import { startCustomApiRunner } from './ai/customApi';
import { checkWaiting } from './services/onlinePay';
import { processOutbox } from './integrations/quickbooks';

// Server-side "today" (estimate created/sent dates, invoices…) is the company's day, not UTC's, which turns over at 7-8 PM in Ohio.
process.env.TZ ||= COMPANY_TZ;

const app = await buildApp();
if (process.env.MIGRATE_ON_START !== 'false') await migrate((s) => app.log.info(s));
await storage.ensure();

// Superusers and BYPASSRLS roles skip row-level security, which is what keeps companies apart. Never serve as one.
const role = (await pool.query('select current_user as name, rolsuper or rolbypassrls as bypass from pg_roles where rolname = current_user')).rows[0];
if (role?.bypass) {
  const msg = `Database role ${role.name} bypasses row-level security, so companies could see each other's data. Connect as breeze_app (deploy/roles.sql).`;
  if (config.isProd) { app.log.fatal(msg); process.exit(1); }
  app.log.warn(msg);
}

const timers: NodeJS.Timeout[] = [];
const every = (ms: number, name: string, fn: () => Promise<unknown>) =>
  timers.push(setInterval(() => { fn().catch((e) => app.log.error({ err: e }, `${name} failed`)); }, ms));
every(60_000, 'requeue stale AI jobs', requeueStale);
every(5 * 60_000, 'online payments', () => checkWaiting(app.log));
every(5 * 60_000, 'QuickBooks outbox', () => processOutbox());
every(24 * 60 * 60_000, 'purge deleted accounts', async () => {
  const r = await purgeDeletedAccounts();
  if (r.companies || r.users) app.log.info(r, 'purged deleted accounts');
});
const stopSim = config.ai.simulator ? startSimulator(app.log) : null;
if (stopSim) app.log.warn('AI_SIMULATOR is on: takeoffs are analyzed by the built-in simulator, not the Python service');

const stopCustom = config.ai.customApiUrl ? startCustomApiRunner(app.log) : null;
if (stopCustom) app.log.info('Custom AI jobs run against AI_CUSTOM_API_URL (stop the services/custom-ai worker so the two do not compete)');

await app.listen({ port: config.port, host: config.host });

const shutdown = async () => {
  timers.forEach(clearInterval);
  stopSim?.();
  stopCustom?.();
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
