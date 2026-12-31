# Browser tests

Every role signs in and walks every module of the web app in four browsers: Chromium (Chrome, Edge), Firefox,
WebKit (Safari's engine) and an iPhone 14-sized WebKit. They run against the real API (`server/`) and a throwaway
Postgres database, using the production build with `VITE_API_URL=/api`, so they see exactly what a live user sees.

They run on every pull request and every push to main (`.github/workflows/e2e.yml`, one job per browser). When one
fails, the run's **Artifacts** hold a screenshot and a trace of the failing step (open a trace with
`npx playwright show-trace trace.zip`).

## What they check

| File | What |
| --- | --- |
| `auth.spec.ts` | Sign-in page (no demo box on a live build), wrong and right password, sign out, locked pages send you to sign in |
| `roles.spec.ts` | Owner, Admin, Project Manager and Estimator open every module and the sample records' detail pages. Foreman, Journeyman and Apprentice see the field menu, never a price, and every money page (and money API) is closed to them. Nobody gets "Preview the app as" |
| `flows.spec.ts` | Time submitted by a journeyman, approved by the office, and the journeyman's notice; the field New menu per role, and a permission turned off by the office disappearing; the first-run setup wizard; two-step sign-in on, used, off |
| `golive.spec.ts` | Changing your password (wrong password refused, other devices signed out), erasing a workspace for sample data only after typing the company name (owner only), QuickBooks exports and the JSON backup matching the server's data, and sending an invoice when email isn't set up (marked sent, link to send by hand) |

On every screen: no console errors or crashes, and no AI-vendor wording (Claude, Anthropic, OpenAI, GPT…) in the
text, tooltips or labels.

## Run them on your computer

You need Postgres (a `breeze` role with password `breeze`) and a database called `breeze_e2e`. **The tests wipe it.**

```bash
createdb -O breeze breeze_e2e && psql -d breeze_e2e -c 'create extension if not exists pgcrypto'
npm ci && (cd server && npm ci)
npx playwright install chromium firefox webkit
npm run test:e2e                         # all four browsers (about 10 minutes each)
npx playwright test --project=chromium   # one browser
npx playwright test --project=iphone --headed e2e/roles.spec.ts   # watch it
```

Playwright starts the API on port 4100 (after `server/src/scripts/seedE2e.ts` wipes and seeds the database) and the
web app on port 4173. Another database: `E2E_DATABASE_URL=postgres://.../something_e2e`.

The sample sign-ins (password `Breeze2026!`): john@ (Owner), admin@ (Admin), pm@ (Project Manager), sarah@
(Estimator), matt@ (Foreman), adam@ (Journeyman) and brian@ (Apprentice), all `@abcelectric.com`;
owner@newstart.test (a new company that hasn't done the setup wizard), owner@twostep.test (two-step sign-in) and
owner@newpass.test (changing a password).
