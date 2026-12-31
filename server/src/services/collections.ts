// Plain collections: team, price list, assemblies, clients and projects. Same rules as the browser mock in src/api/index.ts.
import type { Assembly, Client, Commodity, Member, Project, Team } from '@shared/types';
import { today } from '@/lib/format';
import * as repo from '../db/repo';
import { LABELS, type Coll } from '../db/tables';
import { bad, forbidden, notFound } from '../lib/errors';
import { type Ctx, isAdmin, log, requireAdmin, requireOffice } from './ctx';
import { canSee, presentList, presentOne } from './present';
import { emailAvailable, sendInvite } from './account';
import { hashPassword } from '../lib/crypto';

type Perm = 'office' | 'admin';
const check = (ctx: Ctx, p: Perm) => (p === 'admin' ? requireAdmin(ctx) : requireOffice(ctx));

export function collection<T extends { id: string }>(coll: Coll, opts: {
  describe: (x: T) => string;
  write: Perm;
  beforeDelete?: (ctx: Ctx, x: T) => Promise<void>;
  beforeSave?: (ctx: Ctx, x: T, isNew: boolean) => Promise<void>;
  createExcept?: string[];
}) {
  const label = LABELS[coll];
  return {
    list: async (ctx: Ctx) => presentList(ctx, coll, await repo.list<T>(ctx.c, coll)),
    get: async (ctx: Ctx, id: string) => {
      if (!canSee(ctx, coll)) throw notFound(label);
      return presentOne(ctx, coll, await repo.get<T>(ctx.c, coll, id));
    },
    create: async (ctx: Ctx, data: unknown) => {
      check(ctx, opts.write);
      const x = repo.clean<T>(coll, data, { require: repo.requiredKeys(coll, opts.createExcept) }) as T;
      await opts.beforeSave?.(ctx, x, true);
      const saved = await repo.insert(ctx.c, coll, x);
      await log(ctx, `Added ${label.toLowerCase()} ${opts.describe(saved)}`);
      return presentOne(ctx, coll, saved);
    },
    update: async (ctx: Ctx, id: string, patch: unknown) => {
      check(ctx, opts.write);
      const x = await repo.get<T>(ctx.c, coll, id, { lock: true });
      Object.assign(x, repo.clean<T>(coll, patch));
      await opts.beforeSave?.(ctx, x, false);
      return presentOne(ctx, coll, await repo.save(ctx.c, coll, x));
    },
    remove: async (ctx: Ctx, id: string) => {
      check(ctx, opts.write);
      const x = await repo.get<T>(ctx.c, coll, id, { lock: true });
      await opts.beforeDelete?.(ctx, x);
      await repo.remove(ctx.c, coll, id);
      await log(ctx, `Removed ${label.toLowerCase()} ${opts.describe(x)}`);
      return true;
    },
  };
}

const exists = async (ctx: Ctx, sql: string, params: unknown[]) => !!(await ctx.c.query(sql, params)).rowCount;
async function seatsLeft(ctx: Ctx) {
  // A member whose sign-in is scheduled for deletion (services/account.ts deleteAccount) doesn't hold a seat while
  // pending: they can't sign in, so counting them would block inviting a replacement during the 30-day window.
  const r = (await ctx.c.query(`select (select seats from companies where id = my_company()) seats,
    (select count(*)::int from members m where m.company_id = my_company()
      and not exists (select 1 from users u where u.id = m.user_id and u.deleted_at is not null)) used`)).rows[0];
  return { seats: r.seats as number, used: r.used as number };
}

/* ------------------------------------------------------------------ team */
const memberBase = collection<Member>('members', {
  describe: (m) => m.name, write: 'admin', createExcept: ['phone', 'teamId'],
  beforeSave: async (ctx, m, isNew) => {
    if (!m.email?.includes('@')) throw bad('Enter a valid email', 'email');
    if (m.role === 'Owner' && ctx.role !== 'Owner') throw forbidden('Only the owner can make someone an owner');
    if (isNew) {
      const { seats, used } = await seatsLeft(ctx);
      if (used >= seats) throw bad(`All ${seats} seats are used. Add seats in Subscription.`);
    }
    if (await exists(ctx, 'select 1 from members where company_id = my_company() and lower(email) = lower($1) and id <> $2', [m.email, m.id ?? '00000000-0000-0000-0000-000000000000'])) {
      throw bad('Someone with this email is already on the team', 'email');
    }
    if (!isNew) {
      const before = (await ctx.c.query('select role, email, user_id from members where id = $1', [m.id])).rows[0];
      if (before.role === 'Owner' && m.role !== 'Owner' && !(await exists(ctx, `select 1 from members where company_id = my_company() and role = 'Owner' and id <> $1`, [m.id]))) {
        throw bad('The account needs an owner. Make someone else the owner first.', 'role');
      }
      if (before.user_id && before.email.toLowerCase() !== m.email.toLowerCase()) throw bad('This person signs in with that email. They can change it in their own settings.', 'email');
      // Permission history: a role change is what a person can do, so it is recorded like a permission change.
      if (before.role !== m.role) await log(ctx, `Changed ${m.name}'s role from ${before.role} to ${m.role}`);
    }
    m.phone ??= '';
    m.teamId ??= null;
  },
  beforeDelete: async (ctx, m) => {
    if (m.role === 'Owner') throw bad('The account owner cannot be removed');
    if (m.id === ctx.member.id) throw bad("You can't remove yourself");
    if (await exists(ctx, 'select 1 from time_entries where member_id = $1', [m.id])) throw bad(`${m.name} has time entries. Deactivate instead of deleting.`);
    await ctx.c.query('delete from users where id = (select user_id from members where id = $1)', [m.id]);
  },
});

export const members = {
  ...memberBase,
  async invite(ctx: Ctx, data: unknown) {
    requireAdmin(ctx);
    const x = repo.clean<Member>('members', data, { require: ['name', 'email', 'role'] }) as Member;
    const m = await memberBase.create(ctx, { phone: '', teamId: null, hourlyCost: 35, ...(x as Partial<Member>) });
    await ctx.c.query(`update members set status = 'Invited', invited_at = current_date where id = $1`, [m.id]);
    const saved = await repo.get<Member>(ctx.c, 'members', m.id);
    await sendInvite(ctx, saved);
    await log(ctx, `Invited ${saved.name} as ${saved.role}`);
    return presentOne(ctx, 'members', saved);
  },
  async resend(ctx: Ctx, id: string) {
    requireAdmin(ctx);
    const m = await repo.get<Member>(ctx.c, 'members', id, { lock: true });
    if (m.status === 'Active') throw bad(`${m.name} already joined`);
    await ctx.c.query('update members set invited_at = $2 where id = $1', [id, today()]);
    await sendInvite(ctx, m);
    return presentOne(ctx, 'members', { ...m, invitedAt: today() });
  },
  /** Give an invited member a password directly, skipping the email step (an admin setting up a crew phone, for example). */
  async activate(ctx: Ctx, id: string, password: string) {
    requireAdmin(ctx);
    if (typeof password !== 'string' || password.length < 8) throw bad('Use at least 8 characters', 'password');
    const m = await repo.get<Member>(ctx.c, 'members', id, { lock: true });
    if (!(await emailAvailable(m.email))) throw bad('This email already has a Breeze.Ai sign-in. Ask them to sign in with it instead.', 'email');
    const userId = (await ctx.c.query('insert into users (company_id, email, password_hash) values (my_company(), lower($1), $2) returning id', [m.email, await hashPassword(password)])).rows[0].id;
    await ctx.c.query(`update members set user_id = $2, status = 'Active' where id = $1`, [id, userId]);
    await ctx.c.query('delete from member_invites where member_id = $1', [id]);
    await log(ctx, `${m.name} accepted the invitation`, undefined, m.name);
    return presentOne(ctx, 'members', { ...m, status: 'Active' as const });
  },
};

export const teams = collection<Team>('teams', { describe: (t) => t.name, write: 'admin' });

/* ------------------------------------------------------------------ price list & assemblies */
export const commodities = {
  ...collection<Commodity>('commodities', { describe: (c) => c.name, write: 'office' }),
  async importRows(ctx: Ctx, rows: unknown, mode: 'merge' | 'replace') {
    requireOffice(ctx);
    if (!Array.isArray(rows)) throw bad('Expected a list of rows');
    if (rows.length > 20000) throw bad('Import up to 20,000 rows at a time');
    const clean = rows.map((r, i) => {
      try { return repo.clean<Commodity>('commodities', r, { require: ['category', 'name', 'unit'] }) as Commodity; }
      catch (e) { throw bad(`Row ${i + 1}: ${(e as Error).message.replace(/^Item: /, '')}`); }
    });
    if (mode === 'replace') await ctx.c.query('delete from commodities where company_id = my_company()');
    const existing = await repo.list<Commodity>(ctx.c, 'commodities');
    const byKey = new Map(existing.map((c) => [`${c.name.toLowerCase()}|${c.unit}`, c]));
    let added = 0, updated = 0;
    for (const r of clean) {
      const r2 = { unitCost: 0, laborHours: 0, ...(r as Partial<Commodity>) } as Commodity;
      const ex = byKey.get(`${r2.name.toLowerCase()}|${r2.unit}`);
      if (ex) { await repo.save(ctx.c, 'commodities', { ...ex, ...r2, id: ex.id }); updated++; }
      else { const n = await repo.insert(ctx.c, 'commodities', r2); byKey.set(`${n.name.toLowerCase()}|${n.unit}`, n); added++; }
    }
    await log(ctx, `Imported price list: ${added} added, ${updated} updated`);
    return { added, updated };
  },
};

export const assemblies = collection<Assembly>('assemblies', {
  describe: (a) => a.name, write: 'office',
  beforeSave: async (_ctx, a) => {
    a.parts ??= []; a.notes ??= '';
    if (!Array.isArray(a.parts) || a.parts.some((p) => typeof p?.commodityId !== 'string' || typeof p?.qty !== 'number')) throw bad('Each part needs an item and a quantity');
  },
  beforeDelete: async (ctx, a) => {
    const r = await ctx.c.query(`select 1 from estimates where company_id = my_company() and job_id is null and lines @> $1::jsonb limit 1`, [JSON.stringify([{ assemblyId: a.id }])]);
    if (r.rowCount) throw bad(`${a.name} is used on an open estimate. Remove those lines first.`);
  },
});

/* ------------------------------------------------------------------ clients & projects */
export const clients = collection<Client>('clients', {
  describe: (c) => c.name, write: 'office', createExcept: ['contactName', 'email', 'phone', 'address', 'notes', 'laborRate'],
  beforeSave: async (_ctx, c) => { c.contactName ??= ''; c.email ??= ''; c.phone ??= ''; c.address ??= ''; c.notes ??= ''; c.laborRate ??= 50; },
  beforeDelete: async (ctx, c) => {
    if (await exists(ctx, 'select 1 from projects where client_id = $1', [c.id])) throw bad(`${c.name} has projects. Remove those first.`);
    if (await exists(ctx, 'select 1 from service_sites where client_id = $1', [c.id])) throw bad(`${c.name} has service sites. Remove those first.`);
  },
});

export const projects = collection<Project>('projects', {
  describe: (p) => p.name, write: 'office', createExcept: ['address', 'startDate', 'endDate', 'memberIds', 'description', 'status'],
  beforeSave: async (ctx, p) => {
    if (!(await exists(ctx, 'select 1 from clients where id = $1', [p.clientId]))) throw bad('Pick a client', 'clientId');
    p.address ??= ''; p.memberIds ??= []; p.description ??= ''; p.status ??= 'Bidding';
    if (p.startDate && p.endDate && p.endDate < p.startDate) throw bad('End date must be after the start date', 'endDate');
  },
  beforeDelete: async (ctx, p) => {
    if (await exists(ctx, 'select 1 from jobs where project_id = $1', [p.id])) throw bad(`${p.name} has a job. Projects with jobs can't be removed.`);
    // Estimates and takeoffs belong to the project; they go with it (the browser mock left them orphaned).
    await ctx.c.query('delete from saved_calcs where project_id = $1', [p.id]);
    await ctx.c.query('delete from estimates where project_id = $1', [p.id]);
    await ctx.c.query('delete from takeoffs where project_id = $1', [p.id]);
  },
});

export { isAdmin };
