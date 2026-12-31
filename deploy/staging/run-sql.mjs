// Runs one .sql file against DATABASE_URL (used for deploy/grants.sql after migrations).
//   node run-sql.mjs file.sql
//   node run-sql.mjs --wait      waits up to 3 minutes for the database to accept connections, then exits
import { readFileSync } from 'node:fs';
import pg from 'pg';

const arg = process.argv[2];
if (arg === '--wait') {
  for (let i = 0; i < 90; i++) {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    try { await c.connect(); await c.end(); console.log('database is ready'); process.exit(0); }
    catch { await c.end().catch(() => {}); await new Promise((r) => setTimeout(r, 2000)); }
  }
  console.error('database did not become ready'); process.exit(1);
}
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query(readFileSync(arg, 'utf8'));
  console.log(`ran ${arg}`);
} finally {
  await client.end();
}
