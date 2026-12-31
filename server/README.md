# Breeze.Ai API

Node + TypeScript (Fastify), PostgreSQL, and MinIO or Amazon S3 for drawings and photos. It serves every screen in the
web app: the React app's data layer (`src/api/index.ts`) talks to it when built with `VITE_API_URL`, with the same
function names and return shapes it uses against browser storage.

## Run it locally

You need Node 20+ and PostgreSQL 15+ (MinIO is optional in development: files go to `./storage` by default).

```bash
# 1. Database (once)
createuser -P breeze            # password: breeze
createdb -O breeze breeze
psql -d breeze -c 'create extension if not exists pgcrypto'

# 2. API
cd server
cp .env.example .env            # set DATABASE_URL=postgres://breeze:breeze@localhost:5432/breeze
npm install
npm run seed:demo               # migrates, then creates john@abcelectric.com / Breeze2026! with the sample data
npm run dev                     # http://localhost:4000/api/health

# 3. Web app, pointed at the API (from the repo root, in a second terminal)
VITE_API_URL=/api npm run dev   # Vite forwards /api to localhost:4000
```

Without `VITE_API_URL` the web app keeps using browser storage, so the offline demo still works.

Tests run the whole flow against a real database (`breeze_test`, wiped each run):

```bash
createdb -O breeze breeze_test && psql -d breeze_test -c 'create extension if not exists pgcrypto'
npm test
```

## How it fits together

| Folder | What's there |
| --- | --- |
| `migrations/` | SQL schema, applied in order by `npm run migrate` (and on start unless `MIGRATE_ON_START=false`) |
| `src/routes/` | HTTP routes: `api.ts` (everything under `/api`), `internal.ts` (Python AI service), `webhooks.ts` |
| `src/services/` | Business rules per module, ported from the browser mock so totals and validations match |
| `src/db/` | Postgres pool, per-request transactions, the table map (`tables.ts`) and generic repository |
| `src/ai/` | AI job queue, result loading, and the built-in simulator |
| `src/integrations/` | QuickBooks Online (OAuth + sync outbox) and card payments (Stripe), both off until after launch |
| `deploy/` | Postgres roles and grants, Nginx site, systemd unit, nightly backup |

Shared code: `src/api/types.ts` (data contract), `src/api/calc.ts` (estimate, change order, G702/G703 and job cost math)
and the sample data are imported straight from the web app, so the API and the screens can't drift apart.

**Company isolation.** Every business table has forced row-level security. Each request runs in one transaction that
sets `app.company_id` from the signed-in session, so a query that forgets a `where` still can't see another company.

**Roles.** Owner and Admin manage the team, plan and company settings. Office roles (Project Manager, Estimator) work
everything else. Field roles (Foreman, Journeyman, Apprentice) never receive prices, costs, estimates, change orders,
billing or purchasing: those fields come back as 0 and those lists come back empty. Journeymen and apprentices see and
log only their own time and tasks. The Field App permission table in `src/api/calc.ts` (`FIELD_ACCESS`) is enforced
here too: only a foreman files daily reports, collects T&M signatures and records inspections (and can log and approve
crew time, add tasks and receive material); foremen and journeymen can complete tasks and write T&M tickets; apprentices
get none of the extras.

**Files.** Drawings go to the `S3_BUCKET` bucket at `{companyId}/takeoffs/{takeoffId}.pdf`; photos and signatures go to
`S3_BUCKET_FIELD`. Nothing is public: the API returns short-lived signed links (`/api/files/<token>`). The app still
sends photos as data URLs and still reads `photo.dataUrl`, which is now that link.

**Sessions.** httpOnly cookie (`breeze_session`, 30 days, sliding). A `Authorization: Bearer <token>` header works too,
for a future native Field App.

## AI takeoff (Python service)

1. "Upload drawings" creates the takeoff and an `ai_jobs` row (`waiting_file`); the PDF upload flips it to `queued`
   and fires `pg_notify('ai_jobs', id)`.
2. The Python worker claims it (`update ... for update skip locked`), reads `input.pdfKey` from the bucket, and posts
   progress to `POST /internal/ai-jobs/:id/progress`.
3. It writes `results/{takeoffId}/{jobId}.json` (sheets, legend, items, runs, panelSchedules) and calls
   `/internal/ai-jobs/:id/complete` with `{resultKey}`. The API stores the full result in `takeoff_results` and turns
   its `lines[]` into the review list (lines under 0.6 confidence start rejected; anyone can approve them). Repeat
   calls are ignored. The worker sets `ai_jobs.status` itself; on `/fail` with `retryable: true` it has already requeued.
   Schemas: `contracts/` at the repo root. The worker's settings: `services/ai/.env.example` (`NODE_INTERNAL_URL`
   points at this API, e.g. `http://127.0.0.1:4000`).
4. Every `/internal` call carries `X-Breeze-Signature`: hex HMAC-SHA256 of the raw body with `AI_INTERNAL_SECRET`.

Until the Python service is live, `AI_SIMULATOR=true` runs a stand-in that claims jobs the same way and completes them
with the sample detections, so upload, review and sign-off work end to end. Turn it off when the real worker starts, and set `AI_SERVICE_URL=http://127.0.0.1:8090` for server-side measuring.

## Delete my account

`POST /account/delete { password }` is a soft delete with a 30-day recovery window (Apple App Review requires every
app that supports account creation to offer in-app deletion, for every role). Re-enter the current password; on
success it schedules deletion and returns `{ ok: true, deletionDate }`, destroys every session and push token for
that user right away, and emails a confirmation. The `members` row and everything the person created (time entries,
reports, photos...) stay untouched, so company history isn't broken — only `users.deleted_at`/`delete_after` are set.
Calling it again while already scheduled is idempotent (same `deletionDate`). An Owner with other teammates is
refused (409); a sole Owner scheduling themselves schedules the whole company workspace on the same window and marks
the subscription `canceled` (no further payment is taken — there's no automatic renewal charge in this codebase to
begin with). A pending member doesn't count toward seats used (`collections.ts` `seatsLeft`), so their replacement
can be invited during the window.

Signing in again with the right password before `delete_after` restores the account automatically (and the
company's, if it was scheduled for this reason) — the login response gets an extra `restored: true` field so the
apps can show a message — and emails a "restored" confirmation. After `delete_after`, sign-in behaves exactly like
an unknown email. The email stays reserved the whole time (`emailAvailable`/`register` just check for the `users`
row, which isn't gone until the purge runs).

**Purge job** (`src/services/purge.ts`, `purgeDeletedAccounts`): runs daily from `src/index.ts` (same `every(...)`
loop as the AI-job and QuickBooks sweeps) and permanently removes anything past `delete_after` — whole companies
first (cascades every row via `on delete cascade`, plus their storage files), then individual users (their `users`
row, which cascades sessions/password resets; the `members` row is kept but anonymized for record integrity). It
crosses company boundaries, so it runs under `systemTx` (`app.system = 'on'`, which `is_system()` lets row-level
security allow) rather than needing a separate RLS-bypassing database role. Run it by hand with `npm run
purge:deleted` (`npm run purge:deleted:prod` against the built `dist/`), or wire `node dist/scripts/
purgeDeletedAccounts.js` into a systemd timer/cron if you'd rather not rely on the in-process daily loop.

## Subscribe after the free trial

`POST /account/checkout` (Owner/Admin only) sends the company to a Stripe-hosted Checkout page (`mode=subscription`)
for its current plan(s), seats and cycle — including a mix-and-match signup's `plan_seats`, billed as one recurring
line item per tier. No card ever reaches our server or apps. A Stripe Customer is created once per company and
reused (`companies.payment_customer_id`). Refused with 400 if the subscription is already active. Replaces the old
`POST /account/activate` (removed): it required a Stripe `paymentToken` no client ever sent, and its direct-charge
`payments.charge()` call also didn't check the resulting PaymentIntent's status, so a card needing 3-D Secure
(`requires_action`) was still recorded as paid.

The subscription only actually goes live once **Stripe's webhook** confirms it — the Checkout redirect back to the
app (`/settings?tab=subscription&checkout=done`) doesn't itself activate anything; by the time the buyer lands back
on that page the webhook has normally already run. `POST /api/webhooks/stripe` needs `STRIPE_WEBHOOK_SECRET` set and
the endpoint registered in the Stripe dashboard (Developers > Webhooks) for these events:

- `checkout.session.completed` — marks the company active, clears the trial, records the card and renewal date (all
  read back from Stripe's own API via `payments.getSubscription`, never trusted off the webhook body), and adds a
  receipt.
- `invoice.paid` — extends `renews_at` and adds a receipt for the renewal amount.
- `invoice.payment_failed` — sets `companies.payment_past_due = true` and emails the Owner; the subscription is
  **not** locked out immediately.
- `customer.subscription.updated` — keeps `plan`/`seats`/`plan_seats`/`cycle`/status in sync with whatever Stripe
  actually has (a plan changed by hand in the Stripe dashboard, for example).
- `customer.subscription.deleted` — `sub_status = 'canceled'`.

Every event is deduped by `event.id` (`stripe_events` table — a replay is accepted with `200` but is a no-op), and
the signature is verified before anything else runs. Each ad-hoc Stripe Price created for a line item carries the
PlanKey in its product metadata (`product_data.metadata.plan`), which is how subscription items get mapped back to
our plans on sync — there's no separate Stripe Price catalog to keep in sync by hand.

Env vars: `PAYMENT_PROVIDER=stripe`, `STRIPE_SECRET_KEY` (a restricted key needs Customers/Checkout
Sessions/Subscriptions/Invoices write+read and Webhook Endpoints), `STRIPE_WEBHOOK_SECRET` (from the dashboard once
the endpoint is registered, or from `POST /v1/webhook_endpoints` if you register it via the API instead).

## Deploying on the VPS

1. `psql -f deploy/roles.sql` as postgres, then `DATABASE_URL=<breeze_owner url> npm run migrate:prod`, then
   `psql -f deploy/grants.sql` as breeze_owner. Run the API as `breeze_app` with `MIGRATE_ON_START=false`.
2. MinIO: create an access key for the API and set `STORAGE_DRIVER=s3`, `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`.
   (For Amazon S3, leave `S3_ENDPOINT` unset, set `S3_REGION`, and create both buckets first.)
3. `npm ci && npm run build`, copy `.env`, install `deploy/breeze-api.service`, and the Nginx site in `deploy/nginx.conf`.
4. Build the web app with `VITE_API_URL=/api npm run build` and serve `dist/` from Nginx.
5. Set `SMTP_URL` and `MAIL_FROM` (sending domain with SPF/DKIM), and schedule `deploy/backup.sh`.

## API reference

All under `/api`, JSON in and out, errors as `{ "error": "...", "field"?: "..." }`.

| Area | Routes |
| --- | --- |
| Auth | `GET auth/session`, `POST auth/login`, `POST auth/logout`, `POST auth/register`, `GET auth/email-available`, `POST auth/forgot-password`, `POST auth/reset-password`, `GET auth/invite/:token`, `POST auth/accept-invite`, `POST auth/change-password`, `POST auth/2fa/verify`, `POST auth/2fa/email` |
| Two-step sign-in | `GET account/2fa`, `POST account/2fa/totp/start`, `POST account/2fa/totp/confirm`, `POST account/2fa/email/start`, `POST account/2fa/email/confirm`, `POST account/2fa/backup-codes`, `POST account/2fa/disable`. With it on, `POST auth/login` answers `{twoFactorRequired, challenge, method, emailHint}` instead of the account, and sets no session until `auth/2fa/verify` gets a code from the authenticator app, an emailed code, or a one-time backup code. |
| Account | `GET account`, `PATCH account/company`, `PATCH account/user`, `POST account/plan`, `POST account/checkout` (Stripe subscription Checkout — see "Subscribe after the free trial" below), `POST account/reset-sample-data`, `POST account/delete {password}` (soft delete, 30-day recovery — see "Delete my account" below) |
| Collections | `GET/POST /:c`, `GET/PATCH/DELETE /:c/:id` for `members`, `teams`, `commodities`, `assemblies`, `clients`, `projects`, `estimates`, `jobs`, `tasks`, `time-entries` |
| Team | `POST members/invite`, `POST members/:id/resend`, `POST members/:id/activate` |
| Price list | `POST commodities/import {rows, mode}` |
| Takeoffs | `GET/POST takeoffs`, `GET/DELETE takeoffs/:id`, `PUT/GET takeoffs/:id/file`, `POST takeoffs/:id/has-file`, `PATCH takeoffs/:id/detections/:detId`, `POST takeoffs/:id/detections`, `POST takeoffs/:id/detections/status`, `POST takeoffs/:id/approve`, `PUT takeoffs/:id/measures`, `POST takeoffs/:id/measures/push`, `POST takeoffs/:id/reanalyze`, `POST takeoffs/:id/find-similar`, `POST takeoffs/:id/measure`, `GET takeoffs/:id/jobs` |
| Estimates | `POST estimates/:id/status`, `POST estimates/:id/outcome`, `POST estimates/:id/duplicate` |
| Jobs | `POST jobs/:id/sov {retainagePct, lines?}` |
| Change orders | `GET/POST change-orders`, `GET/PATCH/DELETE change-orders/:id`, `POST change-orders/:id/status` |
| Time & Field App | `POST time-entries/status {ids, status}`, `POST field/geofence {jobId, lat, lng}` |
| Invoices | `GET/POST invoices`, `GET/PATCH/DELETE invoices/:id`, `POST invoices/:id/status`, `POST invoices/:id/send`, `GET invoices/:id/pdf`, `GET invoices/:id/link` |
| Pay apps | `GET/POST pay-apps`, `GET/PATCH/DELETE pay-apps/:id`, `POST pay-apps/:id/status`, `POST pay-apps/:id/send`, `GET pay-apps/:id/pdf`, `GET pay-apps/:id/link` |
| Payments | `GET payments?entityType=&entityId=` |
| Purchasing | `GET/POST purchase-orders`, `GET/PATCH/DELETE purchase-orders/:id`, `POST purchase-orders/:id/send`, `POST purchase-orders/:id/receive`, `GET/POST bills`, `POST bills/:id/status`, `DELETE bills/:id` |
| Field | `daily-reports`, `tm-tickets` (+ `/:id/sign`, `/:id/convert`), `permits` (+ `PATCH /:id/inspections/:inspectionId`, `POST /:id/inspections`) |
| Tools & feed | `GET/POST calcs`, `DELETE calcs/:id`, `GET activity`, `GET snapshot` |
| Integrations | `GET integrations/quickbooks`, `POST integrations/quickbooks/connect`, `GET integrations/quickbooks/callback`, `POST integrations/quickbooks/disconnect`, `POST webhooks/stripe` |
| Files | `GET files/:token` (signed), `GET public/invoice/:token.pdf`, `GET public/payapp/:token.pdf` (client links) |

## After launch

- **QuickBooks live sync.** Changes are already queued in `sync_outbox`. Add the Intuit app keys, then write the
  pushers in `src/integrations/quickbooks.ts` (customer, invoice, payment, bill) and store `qbo_id` on each row.
- **Card payments.** `src/integrations/payments.ts` takes Stripe PaymentIntents when `PAYMENT_PROVIDER=stripe`; the
  sign-up and activate screens then need Stripe Elements to send a `paymentToken` instead of the demo card fields.
