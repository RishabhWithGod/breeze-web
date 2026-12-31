// Route helpers: sign-in from the session cookie (or a Bearer token), one transaction per request, error shapes.
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import type { Member } from '@shared/types';
import { withCompany } from '../db/pool';
import * as repo from '../db/repo';
import { forbidden, unauthorized } from '../lib/errors';
import { config } from '../config';
import { resolveSession, SESSION_COOKIE, type SessionUser } from '../services/account';
import { type Ctx, fieldRole } from '../services/ctx';
import { cleanOverrides } from '@shared/calc';

export function sessionToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim() || null;
  return req.cookies?.[SESSION_COOKIE] ?? null;
}

export async function currentUser(req: FastifyRequest): Promise<SessionUser | null> {
  const t = sessionToken(req);
  return t ? resolveSession(t) : null;
}

export function setSessionCookie(reply: FastifyReply, token: string) {
  // The phone apps have no cookie jar they control; they ask for the token and send it back as a Bearer header.
  if (reply.request.headers['x-breeze-client'] === 'mobile') reply.header('X-Session-Token', token);
  reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/', maxAge: config.sessionDays * 86400 });
}
export const clearSessionCookie = (reply: FastifyReply) => reply.clearCookie(SESSION_COOKIE, { path: '/' });

async function buildCtx(c: Ctx['c'], s: SessionUser, log: FastifyBaseLogger): Promise<Ctx> {
  const row = (await c.query('select id from members where user_id = $1', [s.userId])).rows[0];
  if (!row) throw forbidden('This sign-in is no longer on a team');
  const member = await repo.get<Member>(c, 'members', row.id);
  const perms = cleanOverrides((await c.query('select permissions from companies where id = my_company()')).rows[0]?.permissions);
  return { c, companyId: s.companyId, userId: s.userId, member, role: member.role, field: fieldRole(member.role), actor: member.name, log, perms };
}

export type Handler<T = unknown> = (ctx: Ctx, req: FastifyRequest, reply: FastifyReply) => Promise<T>;

/** Wraps a handler: requires a signed-in member and runs it in one company-scoped transaction. */
export const authed = <T>(h: Handler<T>) => async (req: FastifyRequest, reply: FastifyReply) => {
  const s = await currentUser(req);
  if (!s) throw unauthorized();
  // A change sent again with the same Idempotency-Key (a phone resending from its offline queue after a lost answer)
  // gets the first answer back instead of being saved twice. Kept in the same transaction as the change itself.
  const key = req.method === 'POST' ? String(req.headers['idempotency-key'] ?? '').trim().slice(0, 120) : '';
  return withCompany(s.companyId, async (c) => {
    if (key) {
      const hit = await c.query('select response from idempotency_keys where company_id = my_company() and user_id = $1 and key = $2', [s.userId, key]);
      if (hit.rows[0]) { reply.header('Idempotent-Replay', 'true'); return hit.rows[0].response as T; }
    }
    const out = await h(await buildCtx(c, s, req.log), req, reply);
    if (key && !reply.sent) {
      await c.query(`insert into idempotency_keys (company_id, user_id, key, response) values (my_company(), $1, $2, $3::jsonb) on conflict do nothing`, [s.userId, key, JSON.stringify(out ?? null)]);
      if (Math.random() < 0.02) await c.query(`delete from idempotency_keys where company_id = my_company() and created_at < now() - interval '7 days'`);
    }
    return out;
  });
};

// Small accessors so handlers stay one line.
export const P = (req: FastifyRequest) => req.params as Record<string, string>;
export const B = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
export const Q = (req: FastifyRequest) => req.query as Record<string, string | undefined>;
export const ua = (req: FastifyRequest) => ({ ua: req.headers['user-agent'], ip: req.ip });
