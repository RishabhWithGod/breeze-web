// Creates the demo workspace (john@abcelectric.com / Breeze2026!, the login the web app's sign-in page offers)
// with the ABC Electric sample data. Safe to run again: it does nothing if the demo sign-in exists.
import { pool } from '../db/pool';
import { migrate } from '../db/migrate';
import { register } from '../services/account';
import { storage } from '../lib/storage';
import { CREW_PASSWORD, seedDemoCrew } from '../services/demoCrew';

const DEMO = { email: process.env.DEMO_EMAIL ?? 'john@abcelectric.com', password: process.env.DEMO_PASSWORD ?? 'Breeze2026!' };

await migrate();
await storage.ensure();
const exists = (await pool.query('select 1 from users where lower(email) = lower($1)', [DEMO.email])).rowCount;
if (exists) console.log(`${DEMO.email} already exists`);
else {
  await register({
    planSeats: { growth: 25 }, cycle: 'annual',
    user: { name: 'John Smith', email: DEMO.email, password: DEMO.password, title: 'Project Manager' },
    company: { name: 'ABC Electric CO', phone: '(614) 555-0142', email: 'office@abcelectric.com', address: '1200 E Main St', city: 'Columbus', state: 'OH', zip: '43205', licenseNo: 'EC-48213' },
    termsSigner: 'John Smith', card: { last4: '4242', brand: 'Visa' }, sampleData: true,
  }, {});
  console.log(`Demo workspace ready: ${DEMO.email} / ${DEMO.password}`);
}
const crew = await seedDemoCrew();
if (crew.length) console.log(`Field App sign-ins (password ${CREW_PASSWORD}): ${crew.join(', ')}`);
await pool.end();
