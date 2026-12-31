// Sign-ins for the sample field crew in the demo workspace, so the Field App can be tried as each role.
// Only touches the demo company (the one DEMO_EMAIL belongs to); crew who already have a sign-in are left alone.
import { pool, tx } from '../db/pool';
import { hashPassword } from '../lib/crypto';

export const DEMO_EMAIL = process.env.DEMO_EMAIL ?? 'john@abcelectric.com';
export const CREW_PASSWORD = process.env.DEMO_CREW_PASSWORD ?? 'Field2026!';
const FIELD_ROLES = ['Foreman', 'Journeyman', 'Apprentice'];

export async function seedDemoCrew(): Promise<string[]> {
  const owner = (await pool.query('select company_id from users where lower(email) = lower($1)', [DEMO_EMAIL])).rows[0];
  if (!owner) return [];
  return tx(async (c) => {
    const crew = (await c.query(`select id, email, role from members where role = any($1) and user_id is null and email <> '' order by name`, [FIELD_ROLES])).rows;
    const hash = await hashPassword(CREW_PASSWORD);
    const added: string[] = [];
    for (const m of crew) {
      if ((await c.query('select 1 from users where lower(email) = lower($1)', [m.email])).rowCount) continue;
      const userId = (await c.query('insert into users (company_id, email, password_hash) values (my_company(), lower($1), $2) returning id', [m.email, hash])).rows[0].id;
      await c.query(`update members set user_id = $2, status = 'Active' where id = $1`, [m.id, userId]);
      added.push(`${m.email} (${m.role})`);
    }
    return added;
  }, owner.company_id);
}
