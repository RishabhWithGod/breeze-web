// The REST API under /api. Each group matches a group in src/api/index.ts (the web app's data layer).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Transform } from 'node:stream';
import type { Client, Company, Invoice, Job, PayApp, Project } from '@shared/types';
import { config } from '../config';
import * as repo from '../db/repo';
import { pool } from '../db/pool';
import { ApiError, bad, notFound } from '../lib/errors';
import { verify } from '../lib/crypto';
import { opsAlert } from '../lib/opsAlert';
import { invoicePdf, payAppPdf } from '../lib/pdf';
import { storage, type Bucket } from '../lib/storage';
import { withCompany } from '../db/pool';
import {
  account, acceptInvite, buildAccount, changePassword, createSignupCheckout, emailAvailable, inviteInfo, login, register, requestReset, resetPassword, destroySession, resolveSession,
} from '../services/account';
import { assemblies, clients, commodities, members, projects, teams } from '../services/collections';
import { takeoffs } from '../services/takeoffs';
import { changeOrders, clockIns, crewAlerts, estimates, jobs, tasks, time } from '../services/work';
import { pushTokens, storedToken } from '../services/push';
import { invoices, listPayments, payAppTotals, payApps, shareLink } from '../services/billing';
import { onlinePay, openPayPage, payPageHtml, payView, settle } from '../services/onlinePay';
import { activity, bills, calcs, dailyReports, permits, purchaseOrders, snapshot, tmTickets } from '../services/field';
import * as qbo from '../integrations/quickbooks';
import { ask } from '../services/assistant';
import { notifications } from '../services/notifications';
import { serviceCalls, serviceSites, serviceTemplates } from '../services/service';
import { fieldQuestions } from '../services/rfi';
import { fieldPlans } from '../services/plans';
import { failures } from '../services/failures';
import { requireAdmin, type Ctx } from '../services/ctx';
import { twoFactorRoutes } from './twoFactor';
import { authed, B, clearSessionCookie, currentUser, P, Q, sessionToken, setSessionCookie, ua } from './http';

/** Field roles don't need the company's card receipts. */
const accountFor = async (ctx: Ctx) => {
  const a = await buildAccount(ctx.c, ctx.userId!);
  return ctx.field ? { ...a, receipts: [], subscription: { ...a.subscription, cardLast4: '', cardBrand: '' } } : a;
};

type Crud = {
  list: (ctx: Ctx) => Promise<unknown>; get?: (ctx: Ctx, id: string) => Promise<unknown>;
  create?: (ctx: Ctx, data: unknown) => Promise<unknown>; update?: (ctx: Ctx, id: string, patch: unknown) => Promise<unknown>;
  remove?: (ctx: Ctx, id: string) => Promise<unknown>;
};
function crud(app: FastifyInstance, path: string, s: Crud) {
  app.get(path, authed((ctx) => s.list(ctx)));
  if (s.get) app.get(`${path}/:id`, authed((ctx, req) => s.get!(ctx, P(req).id)));
  if (s.create) app.post(path, authed((ctx, req) => s.create!(ctx, req.body)));
  if (s.update) app.patch(`${path}/:id`, authed((ctx, req) => s.update!(ctx, P(req).id, req.body)));
  if (s.remove) app.delete(`${path}/:id`, authed((ctx, req) => s.remove!(ctx, P(req).id)));
}

export async function apiRoutes(app: FastifyInstance) {
  app.get('/health', async () => { await pool.query('select 1'); return { ok: true, time: new Date().toISOString() }; });

  /* ---------------------------------------------------------------- auth */
  // AUTH_RATE_LIMIT raises it only for the browser tests, which sign in many times a minute from one address.
  const limited = { config: { rateLimit: { max: Number(process.env.AUTH_RATE_LIMIT) || 20, timeWindow: '1 minute' } } };
  app.get('/auth/session', async (req) => {
    const s = await currentUser(req);
    if (!s) return null;
    return withCompany(s.companyId, async (c) => {
      const m = (await c.query('select role from members where user_id = $1', [s.userId])).rows[0];
      if (!m) return null;
      const a = await buildAccount(c, s.userId);
      return ['Foreman', 'Journeyman', 'Apprentice'].includes(m.role) ? { ...a, receipts: [], subscription: { ...a.subscription, cardLast4: '', cardBrand: '' } } : a;
    });
  });
  app.post('/auth/login', limited, async (req, reply) => {
    const b = B(req);
    const r = await login(b.email as string, b.password as string, ua(req), req.log);
    if ('twoFactor' in r) return r.twoFactor; // no session until the second step (routes/twoFactor.ts)
    setSessionCookie(reply, r.token);
    return 'restored' in r ? { ...r.account, restored: true } : r.account;
  });
  await twoFactorRoutes(app);
  app.post('/auth/logout', async (req, reply) => {
    const t = sessionToken(req);
    if (t) {
      // A phone sends its own push token along so the device stops hearing crew alerts the moment it signs out,
      // instead of waiting for Firebase to eventually 404 it (see pushCrewAlert in services/push.ts). Logout must
      // never fail on this: any problem here is logged and swallowed, and the session is destroyed regardless.
      const b = B(req);
      const rawToken = typeof b.token === 'string' ? b.token.trim() : '';
      if (rawToken) {
        try {
          const s = await resolveSession(t);
          const platform = typeof b.platform === 'string' ? b.platform.slice(0, 20) : '';
          const token = storedToken(rawToken, platform);
          if (s && token) {
            await withCompany(s.companyId, async (c) => {
              const member = (await c.query('select id from members where user_id = $1', [s.userId])).rows[0];
              if (member) await c.query('delete from push_tokens where company_id = my_company() and token = $1 and member_id = $2', [token, member.id]);
            });
          }
        } catch (e) {
          req.log.warn({ err: e }, 'logout: failed to remove push token');
        }
      }
      await destroySession(t);
    }
    clearSessionCookie(reply);
    return true;
  });
  app.get('/auth/email-available', async (req) => emailAvailable(String(Q(req).email ?? '')));
  app.post('/auth/register', limited, async (req, reply) => {
    // SIGNUP=off closes self sign-up (production, where accounts are set up by hand); invites still work.
    if (process.env.SIGNUP === 'off') throw new ApiError('New sign-ups are closed. Ask your administrator for an invite.', 403);
    const r = await register(req.body, ua(req));
    setSessionCookie(reply, r.token);
    return r.account;
  });
  app.post('/auth/signup-checkout', limited, async (req) => {
    if (process.env.SIGNUP === 'off') throw new ApiError('New sign-ups are closed. Ask your administrator for an invite.', 403);
    return createSignupCheckout(req.body);
  });
  app.post('/auth/forgot-password', limited, async (req) => requestReset(B(req).email as string, req.log));
  app.post('/auth/reset-password', limited, async (req) => resetPassword(B(req).token as string, B(req).password as string));
  app.get('/auth/invite/:token', limited, async (req) => inviteInfo(P(req).token));
  app.post('/auth/accept-invite', limited, async (req, reply) => {
    const b = B(req);
    const r = await acceptInvite(b.token as string, b.password as string, b.name as string | undefined, ua(req));
    setSessionCookie(reply, r.token);
    return r.account;
  });
  app.post('/auth/change-password', limited, authed((ctx, req) => changePassword(ctx, B(req).current as string, B(req).password as string, sessionToken(req))));

  /* ---------------------------------------------------------------- problems the browser saw with an outside service */
  // The address lookup runs in the browser with its own key. When that key is refused, the field quietly becomes plain
  // text for the user, and the operator gets one email (opsAlert sends at most one per kind per hour).
  app.post('/ops/client-alert', limited, authed(async (_ctx, req) => {
    const b = B(req);
    if (b.kind !== 'address-lookup') throw bad('Unknown alert');
    const status = Number(b.status) || 0;
    const why = status === 429 ? 'Google refused it as over the daily quota (429).'
      : status === 403 || status === 401 ? `Google refused the key (${status}). The key may be wrong, restricted to other sites, or billing / the Places API (New) may be off in Google Cloud.`
      : `Google refused the request (${status || 'unknown status'}).`;
    await opsAlert('Address lookup', `The address suggestions on address fields stopped working. ${why}\nCheck VITE_GOOGLE_PLACES_KEY and the key's settings in Google Cloud, then rebuild the web app.`, req.log);
    return true;
  }));

  /* ---------------------------------------------------------------- account & settings */
  app.get('/account', authed(accountFor));
  app.patch('/account/company', authed((ctx, req) => account.updateCompany(ctx, req.body)));
  app.put('/account/permissions', authed((ctx, req) => account.setPermissions(ctx, req.body)));
  app.patch('/account/user', authed((ctx, req) => account.updateUser(ctx, req.body)));
  app.post('/account/plan', authed((ctx, req) => { const b = B(req); return account.changePlan(ctx, b.plan as never, b.seats as number, b.cycle as never); }));
  app.post('/account/activate', authed((ctx, req) => account.activate(ctx, B(req).card as never, B(req).paymentToken as string | undefined)));
  app.post('/account/checkout', authed((ctx) => account.checkout(ctx)));
  app.post('/account/onboarding/complete', authed((ctx) => account.completeOnboarding(ctx)));
  app.post('/account/reset-sample-data', authed((ctx, req) => account.resetSampleData(ctx, B(req).confirm)));
  app.post('/account/delete', limited, authed((ctx, req) => account.deleteAccount(ctx, B(req).password)));

  /* ---------------------------------------------------------------- team, price list, clients, projects */
  crud(app, '/members', members);
  app.post('/members/invite', authed((ctx, req) => members.invite(ctx, req.body)));
  app.post('/members/:id/resend', authed((ctx, req) => members.resend(ctx, P(req).id)));
  app.post('/members/:id/activate', authed((ctx, req) => members.activate(ctx, P(req).id, B(req).password as string)));
  crud(app, '/teams', teams);
  crud(app, '/commodities', commodities);
  app.post('/commodities/import', { bodyLimit: 20 * 1024 * 1024 }, authed((ctx, req) => commodities.importRows(ctx, B(req).rows, B(req).mode === 'replace' ? 'replace' : 'merge')));
  crud(app, '/assemblies', assemblies);
  crud(app, '/clients', clients);
  crud(app, '/projects', projects);

  /* ---------------------------------------------------------------- takeoffs */
  app.get('/takeoffs', authed((ctx) => takeoffs.list(ctx)));
  app.get('/takeoffs/:id', authed((ctx, req) => takeoffs.get(ctx, P(req).id)));
  app.post('/takeoffs', authed((ctx, req) => takeoffs.upload(ctx, req.body)));
  app.delete('/takeoffs/:id', authed((ctx, req) => takeoffs.remove(ctx, P(req).id)));
  app.put('/takeoffs/:id/file', { bodyLimit: config.maxUploadMb * 1024 * 1024 }, authed(async (ctx, req) => {
    const type = String(req.headers['content-type'] ?? '').split(';')[0];
    const max = config.maxUploadMb * 1024 * 1024;
    let size = 0;
    const counter = new Transform({ transform(chunk, _e, cb) { size += chunk.length; cb(size > max ? new Error(`Drawings must be under ${config.maxUploadMb} MB`) : null, chunk); } });
    const body = req.body as NodeJS.ReadableStream;
    if (!body || typeof (body as NodeJS.ReadableStream).pipe !== 'function') throw bad('Send the PDF as the request body');
    const declared = Number(req.headers['content-length'] ?? 0) || undefined;
    return takeoffs.putFile(ctx, P(req).id, (body as NodeJS.ReadableStream).pipe(counter), type, declared);
  }));
  app.get('/takeoffs/:id/file', authed(async (ctx, req, reply) => {
    const { url } = await takeoffs.fileLink(ctx, P(req).id);
    if (Q(req).redirect === '0') return { url };
    return reply.redirect(url);
  }));
  app.post('/takeoffs/:id/has-file', authed((ctx, req) => takeoffs.setHasFile(ctx, P(req).id, !!B(req).hasFile)));
  app.patch('/takeoffs/:id/detections/:detId', authed((ctx, req) => takeoffs.updateDetection(ctx, P(req).id, P(req).detId, req.body)));
  app.post('/takeoffs/:id/detections', authed((ctx, req) => takeoffs.addDetection(ctx, P(req).id, req.body)));
  app.post('/takeoffs/:id/detections/status', authed((ctx, req) => takeoffs.bulkStatus(ctx, P(req).id, B(req).ids as string[], B(req).status as never)));
  app.post('/takeoffs/:id/approve', authed((ctx, req) => takeoffs.approve(ctx, P(req).id, req.body)));
  app.get('/takeoffs/:id/exceptions', authed((ctx, req) => takeoffs.exceptions(ctx, P(req).id)));
  app.put('/takeoffs/:id/electrical', { bodyLimit: 20 * 1024 * 1024 }, authed((ctx, req) => takeoffs.saveElectrical(ctx, P(req).id, req.body)));
  app.get('/takeoffs/:id/panel-schedules', authed((ctx, req) => takeoffs.panelSchedules(ctx, P(req).id)));
  app.put('/takeoffs/:id/measures', { bodyLimit: 10 * 1024 * 1024 }, authed((ctx, req) => takeoffs.saveMeasures(ctx, P(req).id, B(req).measures, B(req).scales)));
  app.put('/takeoffs/:id/redlines', { bodyLimit: 5 * 1024 * 1024 }, authed((ctx, req) => takeoffs.saveRedlines(ctx, P(req).id, B(req).redlines)));
  app.put('/takeoffs/:id/building', { bodyLimit: 60 * 1024 * 1024 }, authed((ctx, req) => takeoffs.saveBuilding(ctx, P(req).id, req.body)));
  app.post('/takeoffs/:id/review-marks', authed((ctx, req) => takeoffs.reviewMarks(ctx, P(req).id, req.body)));
  app.post('/takeoffs/:id/measures/push', authed((ctx, req) => takeoffs.pushMeasures(ctx, P(req).id)));
  app.post('/takeoffs/:id/reanalyze', authed((ctx, req) => takeoffs.reanalyze(ctx, P(req).id, (req.body as Record<string, unknown> | undefined)?.aiEngine)));
  app.post('/takeoffs/:id/stop-ai', authed((ctx, req) => takeoffs.stopAi(ctx, P(req).id)));
  app.post('/takeoffs/:id/find-similar', authed((ctx, req) => takeoffs.findSimilar(ctx, P(req).id, B(req).page as number, B(req).bboxPt as number[], B(req).name)));
  app.post('/takeoffs/:id/measure', authed((ctx, req) => takeoffs.measure(ctx, P(req).id, req.body as never)));
  app.get('/takeoffs/:id/jobs', authed((ctx, req) => takeoffs.jobs(ctx, P(req).id)));
  app.get('/takeoffs/:id/marks', authed((ctx, req) => takeoffs.marks(ctx, P(req).id)));

  /* ---------------------------------------------------------------- estimates */
  crud(app, '/estimates', estimates);
  app.post('/estimates/:id/status', authed((ctx, req) => estimates.setStatus(ctx, P(req).id, B(req).status as never)));
  app.post('/estimates/:id/outcome', authed((ctx, req) => { const b = B(req); return estimates.setOutcome(ctx, P(req).id, !!b.won, b.reason as never, b.note as string | undefined); }));
  app.post('/estimates/:id/duplicate', authed((ctx, req) => estimates.duplicate(ctx, P(req).id)));
  app.post('/estimates/:id/versions', authed((ctx, req) => estimates.saveVersion(ctx, P(req).id, String(B(req).label ?? ''))));
  app.post('/estimates/:id/versions/:vid/restore', authed((ctx, req) => estimates.restoreVersion(ctx, P(req).id, P(req).vid)));

  /* ---------------------------------------------------------------- jobs, tasks, schedule */
  crud(app, '/jobs', jobs);
  app.post('/jobs/:id/sov', authed((ctx, req) => jobs.setupSOV(ctx, P(req).id, B(req).retainagePct as number, B(req).lines as never)));
  crud(app, '/tasks', tasks);

  /* ---------------------------------------------------------------- change orders */
  app.get('/change-orders', authed((ctx) => changeOrders.list(ctx)));
  app.get('/change-orders/:id', authed((ctx, req) => changeOrders.get(ctx, P(req).id)));
  app.post('/change-orders', authed((ctx, req) => changeOrders.create(ctx, B(req).data ?? req.body, !!B(req).submit)));
  app.patch('/change-orders/:id', authed((ctx, req) => changeOrders.update(ctx, P(req).id, req.body)));
  app.post('/change-orders/:id/status', authed((ctx, req) => changeOrders.setStatus(ctx, P(req).id, B(req).status as never, B(req).note as string | undefined)));
  app.delete('/change-orders/:id', authed((ctx, req) => changeOrders.remove(ctx, P(req).id)));

  /* ---------------------------------------------------------------- time & Field App */
  crud(app, '/time-entries', time);
  app.get('/time-entries/payroll', authed((ctx, req) => { const q = req.query as Record<string, string>; return time.payroll(ctx, q.from, q.to); }));
  app.post('/time-entries/:id/change-request', authed((ctx, req) => time.requestChange(ctx, P(req).id, B(req))));
  app.post('/time-entries/:id/change-request/decide', authed((ctx, req) => time.decideChange(ctx, P(req).id, !!B(req).approve, B(req).note as string | undefined)));
  app.post('/time-entries/status', authed((ctx, req) => time.setStatus(ctx, B(req).ids as string[], B(req).status as never, B(req).note as string | undefined)));
  app.get('/clock-ins', authed((ctx) => clockIns.list(ctx)));
  app.post('/clock-ins', authed((ctx, req) => clockIns.start(ctx, req.body)));
  app.post('/clock-ins/end', authed((ctx, req) => clockIns.end(ctx, req.body)));
  app.get('/crew-alerts', authed((ctx) => crewAlerts.list(ctx)));
  app.post('/push-tokens', authed((ctx, req) => pushTokens.register(ctx, req.body)));
  app.post('/field/geofence', authed((ctx, req) => time.checkGeofence(ctx, B(req).jobId as string, B(req).lat as number, B(req).lng as number)));

  /* ---------------------------------------------------------------- billing */
  app.get('/invoices', authed((ctx) => invoices.list(ctx)));
  app.get('/invoices/:id', authed((ctx, req) => invoices.get(ctx, P(req).id)));
  app.post('/invoices', authed((ctx, req) => invoices.create(ctx, B(req).data ?? req.body, (B(req).coIds as string[]) ?? [])));
  app.patch('/invoices/:id', authed((ctx, req) => invoices.update(ctx, P(req).id, req.body)));
  app.post('/invoices/:id/status', authed((ctx, req) => invoices.setStatus(ctx, P(req).id, B(req).status as never)));
  app.post('/invoices/:id/payments', authed((ctx, req) => invoices.addPayment(ctx, P(req).id, req.body)));
  app.post('/invoices/:id/send', authed((ctx, req) => invoices.send(ctx, P(req).id, B(req).to as string | undefined, B(req).message as string | undefined)));
  app.get('/invoices/:id/pay-link', authed((ctx, req) => invoices.payLink(ctx, P(req).id)));
  app.get('/invoices/:id/link', authed((ctx, req) => invoices.shareLink(ctx, P(req).id)));
  app.get('/invoices/:id/pdf', authed(async (ctx, req, reply) => { const pdf = await renderInvoice(ctx, P(req).id); return reply.type('application/pdf').header('Content-Disposition', `inline; filename="${pdf.name}"`).send(pdf.buffer); }));
  app.delete('/invoices/:id', authed((ctx, req) => invoices.remove(ctx, P(req).id)));

  app.get('/pay-apps', authed((ctx) => payApps.list(ctx)));
  app.get('/pay-apps/:id', authed((ctx, req) => payApps.get(ctx, P(req).id)));
  app.post('/pay-apps', authed((ctx, req) => payApps.create(ctx, B(req).jobId as string)));
  app.patch('/pay-apps/:id', authed((ctx, req) => payApps.update(ctx, P(req).id, req.body)));
  app.post('/pay-apps/:id/status', authed((ctx, req) => payApps.setStatus(ctx, P(req).id, B(req).status as never)));
  app.post('/pay-apps/:id/send', authed((ctx, req) => payApps.send(ctx, P(req).id, B(req).to as string | undefined, B(req).message as string | undefined)));
  app.get('/pay-apps/:id/link', authed((ctx, req) => payApps.shareLink(ctx, P(req).id)));
  app.get('/pay-apps/:id/pdf', authed(async (ctx, req, reply) => { const pdf = await renderPayApp(ctx, P(req).id); return reply.type('application/pdf').header('Content-Disposition', `inline; filename="${pdf.name}"`).send(pdf.buffer); }));
  app.delete('/pay-apps/:id', authed((ctx, req) => payApps.remove(ctx, P(req).id)));
  app.get('/payments', authed((ctx, req) => listPayments(ctx, Q(req).entityType, Q(req).entityId)));

  /* ---------------------------------------------------------------- purchasing */
  app.get('/purchase-orders', authed((ctx) => purchaseOrders.list(ctx)));
  app.get('/purchase-orders/:id', authed((ctx, req) => purchaseOrders.get(ctx, P(req).id)));
  app.post('/purchase-orders', authed((ctx, req) => purchaseOrders.create(ctx, B(req).data ?? req.body, !!B(req).send)));
  app.patch('/purchase-orders/:id', authed((ctx, req) => purchaseOrders.update(ctx, P(req).id, req.body)));
  app.post('/purchase-orders/:id/send', authed((ctx, req) => purchaseOrders.send(ctx, P(req).id)));
  app.post('/purchase-orders/:id/receive', authed((ctx, req) => purchaseOrders.receive(ctx, P(req).id, B(req).qty as never)));
  app.delete('/purchase-orders/:id', authed((ctx, req) => purchaseOrders.remove(ctx, P(req).id)));
  app.get('/bills', authed((ctx) => bills.list(ctx)));
  app.post('/bills', authed((ctx, req) => bills.create(ctx, req.body)));
  app.post('/bills/:id/status', authed((ctx, req) => bills.setStatus(ctx, P(req).id, B(req).status as never)));
  app.delete('/bills/:id', authed((ctx, req) => bills.remove(ctx, P(req).id)));

  /* ---------------------------------------------------------------- field */
  const photos = { bodyLimit: 60 * 1024 * 1024 };
  app.get('/daily-reports', authed((ctx) => dailyReports.list(ctx)));
  app.post('/daily-reports', photos, authed((ctx, req) => dailyReports.create(ctx, req.body)));
  app.patch('/daily-reports/:id', photos, authed((ctx, req) => dailyReports.update(ctx, P(req).id, req.body)));
  app.delete('/daily-reports/:id', authed((ctx, req) => dailyReports.remove(ctx, P(req).id)));
  app.get('/tm-tickets', authed((ctx) => tmTickets.list(ctx)));
  app.get('/tm-tickets/:id', authed((ctx, req) => tmTickets.get(ctx, P(req).id)));
  app.post('/tm-tickets', photos, authed((ctx, req) => tmTickets.create(ctx, req.body)));
  app.patch('/tm-tickets/:id', photos, authed((ctx, req) => tmTickets.update(ctx, P(req).id, req.body)));
  app.post('/tm-tickets/:id/sign', photos, authed((ctx, req) => tmTickets.sign(ctx, P(req).id, req.body as never)));
  app.post('/tm-tickets/:id/convert', authed((ctx, req) => tmTickets.convert(ctx, P(req).id)));
  app.delete('/tm-tickets/:id', authed((ctx, req) => tmTickets.remove(ctx, P(req).id)));
  app.get('/permits', authed((ctx) => permits.list(ctx)));
  app.post('/permits', authed((ctx, req) => permits.create(ctx, req.body)));
  app.patch('/permits/:id', authed((ctx, req) => permits.update(ctx, P(req).id, req.body)));
  app.patch('/permits/:id/inspections/:inspectionId', authed((ctx, req) => permits.updateInspection(ctx, P(req).id, P(req).inspectionId, req.body as never)));
  app.post('/permits/:id/inspections', authed((ctx, req) => permits.addInspection(ctx, P(req).id, B(req).kind as never)));
  app.delete('/permits/:id', authed((ctx, req) => permits.remove(ctx, P(req).id)));

  /* ---------------------------------------------------------------- service calls */
  app.get('/service/sites', authed((ctx) => serviceSites.list(ctx)));
  app.post('/service/sites', authed((ctx, req) => serviceSites.create(ctx, req.body)));
  app.patch('/service/sites/:id', authed((ctx, req) => serviceSites.update(ctx, P(req).id, req.body)));
  app.delete('/service/sites/:id', authed((ctx, req) => serviceSites.remove(ctx, P(req).id)));
  app.get('/service/templates', authed((ctx) => serviceTemplates.list(ctx)));
  app.post('/service/templates', authed((ctx, req) => serviceTemplates.create(ctx, req.body)));
  app.patch('/service/templates/:id', authed((ctx, req) => serviceTemplates.update(ctx, P(req).id, req.body)));
  app.delete('/service/templates/:id', authed((ctx, req) => serviceTemplates.remove(ctx, P(req).id)));
  app.get('/service/calls', authed((ctx) => serviceCalls.list(ctx)));
  app.post('/service/calls', authed((ctx, req) => serviceCalls.create(ctx, req.body)));
  app.post('/service/calls/invoice', authed((ctx, req) => serviceCalls.invoice(ctx, B(req).ids)));
  app.get('/service/calls/:id', authed((ctx, req) => serviceCalls.get(ctx, P(req).id)));
  app.patch('/service/calls/:id', authed((ctx, req) => serviceCalls.update(ctx, P(req).id, req.body)));
  app.post('/service/calls/:id/visits', authed((ctx, req) => serviceCalls.addVisit(ctx, P(req).id, req.body)));
  app.delete('/service/calls/:id/visits/:visitId', authed((ctx, req) => serviceCalls.removeVisit(ctx, P(req).id, P(req).visitId)));
  app.post('/service/calls/:id/status', authed((ctx, req) => serviceCalls.setStatus(ctx, P(req).id, B(req).status as never, B(req).note as string | undefined)));
  app.post('/service/calls/:id/review', authed((ctx, req) => serviceCalls.review(ctx, P(req).id, !!B(req).approve, B(req).note as string | undefined)));

  /* ---------------------------------------------------------------- field questions (RFIs) */
  app.get('/failures', authed((ctx) => failures.list(ctx)));
  app.post('/failures', { bodyLimit: 1024 * 1024 }, authed((ctx, req) => failures.report(ctx, req.body)));
  app.post('/failures/resolve', authed((ctx, req) => failures.resolve(ctx, req.body)));
  app.get('/plans', authed((ctx) => fieldPlans.list(ctx)));
  app.post('/plans', authed((ctx, req) => fieldPlans.issue(ctx, req.body)));
  app.get('/plans/:id/file', authed(async (ctx, req, reply) => {
    const l = await fieldPlans.link(ctx, P(req).id);
    if (Q(req).redirect === '0') return l;
    return reply.redirect(l.url);
  }));
  app.post('/plans/:id/withdraw', authed((ctx, req) => fieldPlans.withdraw(ctx, P(req).id)));
  app.post('/plans/:id/review', authed((ctx, req) => fieldPlans.review(ctx, P(req).id)));
  app.post('/plans/:id/notes', { bodyLimit: 30 * 1024 * 1024 }, authed((ctx, req) => fieldPlans.addNote(ctx, P(req).id, req.body)));
  app.post('/plans/:id/notes/:noteId/done', authed((ctx, req) => fieldPlans.noteDone(ctx, P(req).id, P(req).noteId, B(req).done !== false)));
  app.get('/questions', authed((ctx) => fieldQuestions.list(ctx)));
  app.post('/questions', authed((ctx, req) => fieldQuestions.create(ctx, req.body)));
  app.get('/questions/:id', authed((ctx, req) => fieldQuestions.get(ctx, P(req).id)));
  app.patch('/questions/:id', authed((ctx, req) => fieldQuestions.update(ctx, P(req).id, req.body)));
  app.post('/questions/:id/answer', authed((ctx, req) => fieldQuestions.answer(ctx, P(req).id, req.body)));
  app.post('/questions/:id/close', authed((ctx, req) => fieldQuestions.close(ctx, P(req).id, !!B(req).reopen)));
  app.delete('/questions/:id', authed((ctx, req) => fieldQuestions.remove(ctx, P(req).id)));

  /* ---------------------------------------------------------------- tools, activity, snapshot */
  app.get('/calcs', authed((ctx) => calcs.list(ctx)));
  app.post('/calcs', authed((ctx, req) => calcs.save(ctx, req.body)));
  app.delete('/calcs/:id', authed((ctx, req) => calcs.remove(ctx, P(req).id)));
  app.get('/activity', authed((ctx) => activity.list(ctx)));
  app.get('/notifications', authed((ctx) => notifications.feed(ctx)));
  app.post('/notifications/read', authed((ctx, req) => notifications.markRead(ctx, req.body)));
  app.post('/notifications/read-all', authed((ctx) => notifications.markAllRead(ctx)));
  app.put('/notifications/preferences', authed((ctx, req) => notifications.setPreferences(ctx, req.body)));
  app.get('/snapshot', authed((ctx) => snapshot(ctx)));
  app.post('/assistant', limited, authed((ctx, req) => ask(ctx, B(req))));

  /* ---------------------------------------------------------------- integrations (post-launch) */
  app.get('/integrations/payments', authed((ctx) => onlinePay.status(ctx)));
  app.post('/integrations/payments/connect', limited, authed((ctx) => onlinePay.start(ctx)));
  app.post('/integrations/payments/disconnect', authed((ctx) => onlinePay.stop(ctx)));
  app.get('/integrations/quickbooks', authed((ctx) => qbo.status(ctx)));
  app.post('/integrations/quickbooks/connect', authed(async (ctx) => { requireAdmin(ctx); return qbo.connectUrl(ctx); }));
  app.post('/integrations/quickbooks/disconnect', authed(async (ctx) => { requireAdmin(ctx); return qbo.disconnect(ctx); }));
  app.get('/integrations/quickbooks/callback', async (req, reply) => {
    const q = Q(req);
    try { await qbo.callback(String(q.code ?? ''), String(q.state ?? ''), String(q.realmId ?? '')); return reply.redirect(`${config.appUrl}/settings?tab=integrations&qbo=connected`); }
    catch (e) { req.log.warn(e); return reply.redirect(`${config.appUrl}/settings?tab=integrations&qbo=error`); }
  });

  /* ---------------------------------------------------------------- files and public links */
  app.get('/files/:token', async (req, reply) => {
    const t = verify<{ b: Bucket; k: string; d?: string }>(P(req).token);
    if (!t) throw notFound('File');
    const f = await storage.get(t.b, t.k);
    if (!f) throw notFound('File');
    reply.header('Cache-Control', 'private, max-age=3600').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    if (f.size) reply.header('Content-Length', f.size);
    if (t.d) reply.header('Content-Disposition', `attachment; filename="${t.d.replace(/"/g, '')}"`);
    return reply.type(f.contentType ?? 'application/octet-stream').send(f.stream);
  });
  // A client paying an invoice, without signing in: what is owed, then Stripe's page, then a thank you.
  const payToken = (req: FastifyRequest) => { const t = verify<{ c: string; t: string; id: string }>(P(req).token); if (!t || t.t !== 'pay') throw notFound('Invoice'); return t; };
  const payUrl = (req: FastifyRequest) => `${config.apiUrl.replace(/\/$/, '')}/api/public/pay/${P(req).token}`;
  const page = (reply: FastifyReply, html: string) => reply.type('text/html; charset=utf-8').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer')
    .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'").send(html);
  app.get('/public/pay/:token', limited, async (req, reply) => {
    const t = payToken(req);
    return page(reply, payPageHtml(await payView(t.c, t.id), { pay: `${payUrl(req)}/go`, pdf: shareLink(t.c, 'invoice', t.id) }));
  });
  app.get('/public/pay/:token/go', limited, async (req, reply) => {
    const t = payToken(req);
    try { return reply.header('Cache-Control', 'no-store').redirect((await openPayPage(t.c, t.id, payUrl(req), req.log)) ?? payUrl(req)); }
    // The client sees a page, not an error code.
    catch (e) { req.log.warn({ err: e }, 'payment page could not open'); return page(reply, payPageHtml(await payView(t.c, t.id), { pay: `${payUrl(req)}/go`, pdf: shareLink(t.c, 'invoice', t.id), busy: true })); }
  });
  app.get('/public/pay/:token/done', limited, async (req, reply) => {
    const t = payToken(req);
    // Not answered just now: the regular check records it, and the client still gets a page.
    try { await settle(t.c, String(Q(req).session_id ?? ''), req.log); } catch (e) { req.log.warn({ err: e }, 'payment check after return failed'); }
    return page(reply, payPageHtml(await payView(t.c, t.id), { thanks: true, pdf: shareLink(t.c, 'invoice', t.id) }));
  });
  app.get('/public/:type/:token', async (req, reply) => {
    const raw = P(req).token.replace(/\.pdf$/, '');
    const t = verify<{ c: string; t: string; id: string }>(raw);
    if (!t || t.t !== P(req).type) throw notFound('Document');
    const pdf = await withCompany(t.c, async (c) => {
      const ctx = { c, companyId: t.c, field: false, role: 'Owner' } as Ctx;
      return t.t === 'invoice' ? renderInvoice(ctx, t.id) : renderPayApp(ctx, t.id);
    });
    return reply.type('application/pdf').header('Content-Disposition', `inline; filename="${pdf.name}"`).header('Cache-Control', 'private, no-store').send(pdf.buffer);
  });
}

async function companyOf(ctx: Ctx): Promise<Company> {
  const r = (await ctx.c.query('select * from companies where id = my_company()')).rows[0];
  return { id: r.id, name: r.name, phone: r.phone, email: r.email, address: r.address, city: r.city, state: r.state, zip: r.zip, licenseNo: r.license_no,
    defaultLaborRate: r.default_labor_rate, defaultMarkupPct: r.default_markup_pct, defaultTaxPct: r.default_tax_pct };
}
async function renderInvoice(ctx: Ctx, id: string) {
  if (ctx.field) throw notFound('Invoice');
  const inv = await repo.get<Invoice>(ctx.c, 'invoices', id);
  const client = await repo.get<Client>(ctx.c, 'clients', inv.clientId);
  const job = inv.jobId ? await repo.find<Job>(ctx.c, 'jobs', inv.jobId) : null;
  return { name: `${inv.number}.pdf`, buffer: await invoicePdf(inv, await companyOf(ctx), client, job) };
}
async function renderPayApp(ctx: Ctx, id: string) {
  if (ctx.field) throw notFound('Pay application');
  const p = await repo.get<PayApp>(ctx.c, 'payApps', id);
  const { job, math } = await payAppTotals(ctx, p);
  const client = await repo.get<Client>(ctx.c, 'clients', p.clientId);
  const project = await repo.get<Project>(ctx.c, 'projects', job.projectId);
  return { name: `${p.number}.pdf`, buffer: await payAppPdf(p, math, await companyOf(ctx), client, job, project) };
}
