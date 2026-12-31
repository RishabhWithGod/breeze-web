// Fresh database for the browser tests in e2e/ (npm run test:e2e at the repo root). It WIPES the database it points at,
// so it refuses to run unless DATABASE_URL names a test database (its name contains "e2e" or "test").
//
// Creates:
//   ABC Electric CO (sample data) with a sign-in for every role, password E2E_PASSWORD (default Breeze2026!):
//     john@abcelectric.com (Owner), admin@abcelectric.com (Admin), pm@abcelectric.com (Project Manager),
//     sarah@abcelectric.com (Estimator), matt@abcelectric.com (Foreman), adam@abcelectric.com (Journeyman),
//     brian@abcelectric.com (Apprentice)
//   New Start Electric (empty, first-run setup not done) for the onboarding wizard: owner@newstart.test
//   Two Step Electric (sample-free, set up) for two-step sign-in: owner@twostep.test
//   New Pass Electric (sample-free, set up) for changing a password: owner@newpass.test
import { pool, tx } from '../db/pool';
import { migrate } from '../db/migrate';
import { register } from '../services/account';
import { storage } from '../lib/storage';
import { hashPassword } from '../lib/crypto';

const url = process.env.DATABASE_URL ?? '';
const dbName = url.split('/').pop()?.split('?')[0] ?? '';
if (!/e2e|test/i.test(dbName)) {
  console.error(`seedE2e wipes the database. DATABASE_URL must name a test database (got "${dbName}").`);
  process.exit(2);
}
const PASSWORD = process.env.E2E_PASSWORD ?? 'Breeze2026!';

await pool.query('drop schema public cascade; create schema public; create extension if not exists pgcrypto;');
await migrate(() => {});
await storage.ensure();

const company = (name: string, email: string) => ({ name, phone: '(614) 555-0100', email, address: '1 Main St', city: 'Columbus', state: 'OH', zip: '43215', licenseNo: 'EC-1' });
await register({
  plan: 'growth', seats: 25, cycle: 'annual', sampleData: true,
  user: { name: 'John Smith', email: 'john@abcelectric.com', password: PASSWORD, title: 'Owner' },
  company: company('ABC Electric CO', 'office@abcelectric.com'), termsSigner: 'John Smith', card: { last4: '4242', brand: 'Visa' },
}, {});
const companyId = (await pool.query(`select company_id from users where email = 'john@abcelectric.com'`)).rows[0].company_id as string;

// A sign-in for every role. The sample data has an owner, an estimator and field crew; add an admin and a project manager.
const hash = await hashPassword(PASSWORD);
await tx(async (c) => {
  for (const [name, email, role] of [['Alex Admin', 'admin@abcelectric.com', 'Admin'], ['Pat Manager', 'pm@abcelectric.com', 'Project Manager']]) {
    await c.query(`insert into members (company_id, name, email, role, hourly_cost, status) values (my_company(), $1, $2, $3, 50, 'Active')`, [name, email, role]);
  }
  const people = (await c.query(`select id, email from members where user_id is null and email = any($1)`,
    [['admin@abcelectric.com', 'pm@abcelectric.com', 'sarah@abcelectric.com', 'matt@abcelectric.com', 'adam@abcelectric.com', 'brian@abcelectric.com']])).rows;
  for (const m of people) {
    const userId = (await c.query('insert into users (company_id, email, password_hash) values (my_company(), lower($1), $2) returning id', [m.email, hash])).rows[0].id;
    await c.query(`update members set user_id = $2, status = 'Active' where id = $1`, [m.id, userId]);
  }
}, companyId);

await register({
  plan: 'growth', seats: 5, cycle: 'monthly', sampleData: false,
  user: { name: 'Nina Start', email: 'owner@newstart.test', password: PASSWORD, title: 'Owner' },
  company: company('New Start Electric', 'office@newstart.test'), termsSigner: 'Nina Start', card: { last4: '4242', brand: 'Visa' },
}, {});
await register({
  plan: 'growth', seats: 5, cycle: 'monthly', sampleData: false,
  user: { name: 'Tess Step', email: 'owner@twostep.test', password: PASSWORD, title: 'Owner' },
  company: company('Two Step Electric', 'office@twostep.test'), termsSigner: 'Tess Step', card: { last4: '4242', brand: 'Visa' },
}, {});
await register({
  plan: 'growth', seats: 5, cycle: 'monthly', sampleData: false,
  user: { name: 'Pia Pass', email: 'owner@newpass.test', password: PASSWORD, title: 'Owner' },
  company: company('New Pass Electric', 'office@newpass.test'), termsSigner: 'Pia Pass', card: { last4: '4242', brand: 'Visa' },
}, {});
// Row security hides every company unless the transaction names one.
for (const email of ['owner@twostep.test', 'owner@newpass.test']) {
  const co = (await pool.query(`select company_id from users where email = $1`, [email])).rows[0].company_id as string;
  await tx((c) => c.query('update companies set onboarded_at = now() where id = $1', [co]), co);
}

console.log(`E2E database ready (${dbName}): ABC Electric CO (every role), New Start Electric, Two Step Electric, New Pass Electric, password ${PASSWORD}`);
await pool.end();
