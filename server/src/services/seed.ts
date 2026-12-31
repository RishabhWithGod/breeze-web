// Loads the ABC Electric sample workspace (src/api/seed.ts, the same data the browser demo uses) into a company.
// Sample ids like 'p-1' are swapped for fresh uuids so many companies can load the sample side by side.
import type { Activity, Database, DailyReport, TMTicket } from '@shared/types';
import * as repo from '../db/repo';
import { isUuid } from '../lib/errors';
import type { Coll } from '../db/tables';
import { ALL_COLLS, type Ctx } from './ctx';
import { putDataUrl, storePhotos } from './files';

/** Insert order respects foreign keys. */
const ORDER: Coll[] = ['teams', 'members', 'commodities', 'assemblies', 'clients', 'projects', 'takeoffs', 'estimates', 'jobs', 'tasks', 'changeOrders',
  'timeEntries', 'invoices', 'payApps', 'purchaseOrders', 'bills', 'dailyReports', 'tmTickets', 'permits', 'calcs',
  'serviceSites', 'serviceTemplates', 'serviceCalls', 'fieldQuestions'];

function remapIds(db: Database, fixed: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(fixed));
  for (const k of ALL_COLLS) for (const x of db[k] as { id: string }[]) if (!map.has(x.id)) map.set(x.id, crypto.randomUUID());
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (map.has(v)) return map.get(v);
      if (v.startsWith('co:') && map.has(v.slice(3))) return 'co:' + map.get(v.slice(3));
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(db) as Database;
}

export interface SeedOwner { userId: string; name: string; email: string; title: string; phone: string; keepMemberId?: string }

export async function importSeed(ctx: Pick<Ctx, 'c' | 'companyId'>, seed: Database, owner: SeedOwner) {
  const seedOwner = seed.members.find((m) => m.role === 'Owner')!;
  const db = remapIds(seed, owner.keepMemberId ? { [seedOwner.id]: owner.keepMemberId } : {});
  const ownerId = db.members.find((m) => m.role === 'Owner')!.id;
  const rename = (s: string) => (s === seedOwner.name ? owner.name : s);
  const c = ctx.c;

  for (const coll of ORDER) {
    for (const raw of db[coll] as unknown as Record<string, unknown>[]) {
      const x = { ...raw };
      if (coll === 'members' && x.id === ownerId) {
        Object.assign(x, { name: owner.name, email: owner.email, phone: owner.phone || x.phone, status: 'Active' });
        if (owner.keepMemberId) {
          await c.query('update members set team_id = null where id = $1', [ownerId]);
          continue;
        }
      }
      if (coll === 'dailyReports' || coll === 'tmTickets' || coll === 'serviceCalls' || coll === 'fieldQuestions') x.photos = await storePhotos(ctx, x.photos, [], 'photos');
      if (coll === 'tmTickets') {
        const sig = (x as unknown as TMTicket).signature;
        if (sig?.dataUrl) x.signature = { name: sig.name, title: sig.title, at: sig.at, key: await putDataUrl(ctx, sig.dataUrl, 'signatures') };
        x.createdBy = rename(x.createdBy as string);
      }
      if (coll === 'changeOrders' || coll === 'payApps' || coll === 'purchaseOrders') {
        x.history = (x.history as { by: string }[]).map((h) => ({ ...h, by: rename(h.by) }));
        if (coll === 'changeOrders') x.requestedBy = rename(x.requestedBy as string);
      }
      if (coll === 'timeEntries' || coll === 'serviceCalls' || coll === 'fieldQuestions') x.history = (x.history as { by: string }[]).map((h) => ({ ...h, by: rename(h.by) }));
      await repo.insert(c, coll, x as never);
    }
  }
  await c.query(`update members set user_id = $2, title = $3 where id = $1`, [ownerId, owner.userId, owner.title]);
  for (const a of [...db.activity].reverse() as Activity[]) {
    await c.query('insert into activity (company_id, at, by, text, entity_type, entity_id) values (my_company(), $1, $2, $3, $4, $5)',
      [a.at, rename(a.by), a.text, a.entity?.type ?? null, isUuid(a.entity?.id) ? a.entity!.id : null]);
  }
  for (const [key, value] of Object.entries(db.counters)) {
    await c.query('insert into counters (company_id, key, value) values (my_company(), $1, $2) on conflict (company_id, key) do update set value = excluded.value', [key, value]);
  }
  return { ownerId, reports: (db.dailyReports as DailyReport[]).length };
}

/** Delete a company's working data, keeping its settings, subscription and the given member. */
export async function wipeCompany(ctx: Pick<Ctx, 'c' | 'userId'>, keepMemberId: string) {
  const c = ctx.c;
  for (const t of ['activity', 'clock_ins', 'saved_calcs', 'service_calls', 'service_templates', 'service_sites', 'permits', 'tm_tickets', 'daily_reports', 'bills', 'purchase_orders', 'pay_apps', 'payments', 'invoices',
    'time_entries', 'change_orders', 'tasks', 'jobs', 'estimates', 'takeoffs', 'projects', 'clients', 'assemblies', 'commodities', 'counters', 'sync_outbox']) {
    await c.query(`delete from ${t} where company_id = my_company()`);
  }
  await c.query('delete from member_invites where company_id = my_company()');
  await c.query('delete from users where company_id = my_company() and id <> $1', [ctx.userId]);
  await c.query('delete from members where company_id = my_company() and id <> $1', [keepMemberId]);
  await c.query('delete from teams where company_id = my_company()');
}
