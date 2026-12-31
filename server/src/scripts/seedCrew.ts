// Gives the demo workspace's field crew a sign-in (password DEMO_CREW_PASSWORD, default Field2026!).
// Does nothing when there is no demo workspace. Safe to run again.
import { pool } from '../db/pool';
import { CREW_PASSWORD, seedDemoCrew } from '../services/demoCrew';

const added = await seedDemoCrew();
console.log(added.length ? `Field App sign-ins added (password ${CREW_PASSWORD}): ${added.join(', ')}` : 'No new Field App sign-ins needed.');
await pool.end();
