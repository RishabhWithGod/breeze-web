// `npm run purge:deleted`: permanently remove accounts/companies whose 30-day recovery window has passed, then exit.
// Safe to run by hand or from a systemd timer/cron alongside the in-process daily run in src/index.ts.
import { purgeDeletedAccounts } from '../services/purge';
import { pool } from '../db/pool';

try {
  const r = await purgeDeletedAccounts();
  console.log(`purged ${r.companies} company workspace(s) and ${r.users} individual account(s)`);
} finally {
  await pool.end();
}
