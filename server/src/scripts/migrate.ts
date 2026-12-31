// `npm run migrate`: apply pending migrations (uses DATABASE_URL) and exit.
import { migrate } from '../db/migrate';
import { pool } from '../db/pool';

try {
  await migrate();
  console.log('migrations up to date');
} finally {
  await pool.end();
}
