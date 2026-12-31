// Permanently removes accounts and companies whose 30-day recovery window (services/account.ts deleteAccount) has
// passed. Runs daily from src/index.ts, and standalone via `npm run purge:deleted` (src/scripts/purgeDeletedAccounts.ts).
// Crosses company boundaries, so it runs as the system (systemTx sets app.system = 'on', which is.system() lets
// row-level security allow) rather than needing a separate, RLS-bypassing database role.
import { systemTx, withCompany } from '../db/pool';
import { storage } from '../lib/storage';

async function purgeCompanyFiles(companyId: string) {
  // Every storage key is written as `${companyId}/...` (pdfKey, documents.ts storageKey, files.ts putDataUrl), in
  // both buckets, so this reaches drawings, documents and photos/signatures together regardless of which table
  // referenced them.
  await storage.removeByPrefix('drawings', `${companyId}/`);
  await storage.removeByPrefix('field', `${companyId}/`);
}

export interface PurgeResult { companies: number; users: number }

/** Deletes whole companies first (the sole-owner-deleted-themselves case): this also removes every user, member,
 *  session and business record in them via `on delete cascade`, so none of those users are double-processed below. */
async function purgeDueCompanies(): Promise<number> {
  const due = await systemTx((c) => c.query<{ id: string }>(
    `select id from companies where delete_after is not null and delete_after < current_date`,
  ));
  for (const { id: companyId } of due.rows) {
    await purgeCompanyFiles(companyId);
    await systemTx((c) => c.query('delete from companies where id = $1', [companyId]));
  }
  return due.rowCount ?? 0;
}

/** Deletes individual users past their delete_after (their company stays: a normal member deleting themselves must
 *  never touch company data). The member row is kept, anonymized, for record integrity (time entries, reports,
 *  activity still reference it); `on delete set null` clears members.user_id when the users row goes. */
async function purgeDueUsers(): Promise<number> {
  const due = await systemTx((c) => c.query<{ id: string; company_id: string }>(
    `select id, company_id from users where delete_after is not null and delete_after < current_date`,
  ));
  for (const { id: userId, company_id: companyId } of due.rows) {
    await withCompany(companyId, async (c) => {
      const m = (await c.query('select id from members where user_id = $1', [userId])).rows[0];
      if (m) {
        await c.query('delete from push_tokens where company_id = my_company() and member_id = $1', [m.id]);
        await c.query(`update members set name = 'Deleted user', email = $2, phone = '' where id = $1`, [m.id, `deleted+${m.id}@invalid`]);
      }
      // Cascades sessions and password_resets (both `references users on delete cascade`).
      await c.query('delete from users where id = $1', [userId]);
    });
  }
  return due.rowCount ?? 0;
}

export async function purgeDeletedAccounts(): Promise<PurgeResult> {
  const companies = await purgeDueCompanies();
  const users = await purgeDueUsers();
  return { companies, users };
}
