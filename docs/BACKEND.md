# Moving Breeze to a real backend

The Node API is built: [`server/`](../server/README.md) covers every module the app has, and the app switches to it when built with `VITE_API_URL=/api` (without it, the app keeps using browser storage for the offline demo). The server README has local setup, the VPS deployment steps and the API reference. This page is the original plan, kept for the launch checklist.

## Stack (decided)

| Piece | What | Where |
| --- | --- | --- |
| API | Node + TypeScript (Fastify or Express), `pg` for queries | Liquid Web VPS, run with pm2 or systemd behind Nginx (HTTPS via Let's Encrypt) |
| Database | PostgreSQL 15+ | Same VPS; nightly `pg_dump` copied off the server |
| Files: drawings, photos, signatures | MinIO (S3-compatible) | Same VPS; buckets `drawings` and `field`, private, served through signed URLs |
| AI takeoff | Python service (FastAPI) | Same VPS, called only by the Node API |
| Web app | This repo's `npm run build` output | Served by Nginx from the VPS |
| Email: invites, invoices, pay apps, password reset | Any SMTP provider (Postmark, SES, or the host's mail) via `nodemailer` | Needs a sending domain with SPF/DKIM |

## What is ready

- **One API file.** Every screen talks to `src/api/index.ts` through async functions (`api.jobs.list()`, `api.payApps.setStatus(...)`, and so on). `src/api/remote.ts` implements the same functions with `fetch()` calls to the Node API, type-checked against the browser version, so no page changed.
- **Shared types.** `src/api/types.ts` is the data contract; the Node API can import it directly. [`server/migrations/001_init.sql`](../server/migrations/001_init.sql) mirrors it table for table.
- **Business rules in one place.** `src/api/calc.ts` (estimate totals, labor factors, G702/G703 math, job cost) has no browser code, so the API imports it and totals match the screen to the cent.
- **Company isolation.** The schema has row-level security on every table. The API sets `app.company_id` from the signed-in session at the start of each request's transaction, so one company can never read another's rows even if a query forgets a `where`.
- **Exports.** Settings > Integrations already produces QuickBooks Online import files for customers, invoices, pay apps and supplier bills, so QuickBooks live sync can wait until after launch.

## Two-week plan

**Week 1: data on the server**

1. Day 1: VPS setup: Node, Postgres, MinIO, Nginx, HTTPS, a `breeze_app` database role. Run the migrations (`server/deploy/roles.sql`, then `npm run migrate:prod`).
2. Day 2: Auth in the API: sign-up (creates company, owner member, 14-day trial), sign-in, sessions in an httpOnly cookie, sign-out, password reset email.
3. Days 3–5: Re-implement `src/api/index.ts` group by group against REST routes: read lists first, then writes. Order: clients, projects, estimates, jobs, tasks, time, change orders, invoices, pay apps, purchasing, field. The app works at each step.

**Week 2: files, roles, launch**

4. Day 6: Uploads to MinIO: drawings (replace the IndexedDB copy in `src/lib/files.ts`), photos and signatures (today data URLs inside records; on the server, storage keys with signed URLs).
5. Day 7: Enforce roles on the server: field roles get no money columns and no access to pay apps, bills, purchase orders or estimate pricing.
6. Day 8: Email: invites, send invoice or pay app as a PDF link.
7. Day 9: Hook the Python takeoff service into "Upload drawing" (keep the `Takeoff`/`Detection` shapes; add sheet coordinates).
8. Days 10–11: Test with real data, backups, error logging, then launch.

**After launch:** QuickBooks live sync (Intuit developer app, OAuth tokens stored on the server, push invoices, payments and bills, store `qbo_id` on each row), and Stripe for card payments if wanted.

## What needs your accounts

- Liquid Web VPS access (you have this)
- A sending domain and SMTP provider for email
- Intuit developer account, only for QuickBooks live sync after launch
- Stripe, only if Breeze should take card payments
