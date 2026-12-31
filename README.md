# Breeze.Ai — web app

A working React app for Breeze.Ai, the electrical estimating and job management platform. It covers the whole flow from the sales demo, rebuilt as a real application: sign up and pay, invite the crew, load a price list, run an AI takeoff, review it, price an estimate, turn it into a job, schedule tasks, run the Field App on site, approve time, handle change orders and invoice the client.

## Set up on your own computer

You need **Git**, **Node 20+** and **PostgreSQL 15+** (Postgres.app or Homebrew on a Mac, or Docker Desktop running
`postgres:16`). **Python 3.12+** (3.13 matches the server) only if you work on the takeoff AIs in `services/`. No keys are needed to start:
the API's built-in AI simulator stands in for the takeoff AI, and emails are printed to the API log instead of sent.

1. Clone this repository.
2. Start the API with a sample workspace: follow **Run it locally** in [`server/README.md`](server/README.md)
   (database, `npm install`, `npm run seed:demo`, `npm run dev`).
3. In a second terminal, from the repo root: `npm install`, then `VITE_API_URL=/api npm run dev`, and open
   http://localhost:5173. Sign in as **john@abcelectric.com / Breeze2026!**. For the crew's Field App sign-ins
   (password **Field2026!**), also run `npm run seed:crew` in `server/`.

The phone apps (Field and Admin) now live outside this repo, in `../mobile/flutter` (next to `breeze/`); see its README.

To try the real takeoff AI, use your own AI provider with a low monthly spend limit (never a server's key):
see [`services/ai/AI_PROVIDER.md`](services/ai/AI_PROVIDER.md).

## Run it

```bash
npm install
npm run dev            # http://localhost:5173
npm run build          # production build in dist/
npm run build:preview  # one self-contained HTML file in dist-preview/ (hash routing)
npm run typecheck
```

Address fields (clients, projects, jobs, company profile, sign-up) suggest real addresses as you type when the app is built with `VITE_GOOGLE_PLACES_KEY` set to a Google Cloud browser key with the Places API (New) turned on (restrict it to your site's address). Without the key they are plain text fields. On the staging/live servers, put `GOOGLE_PLACES_KEY=...` in `.env` and rebuild the web app.

Sign in with the demo account (**john@abcelectric.com / Breeze2026!**) or click **Open the demo workspace** on the login page. Or sign up from scratch; the sign-up wizard can start you with sample data or an empty workspace.

`breeze-app-offline.html` in this folder is the whole app in one file: open it in a browser to try it without installing anything.

## Marketing site

The public site for breezeestimating.ai lives in `site/`: static pages (Home, Features, How it works, Pricing, Mobile app, About, Contact, Terms, Privacy) that import the app's own `global.css` and `theme.css`, so they share its colors, fonts, cards and buttons. Plan prices and the trial length come from `PLANS` and `TRIAL_DAYS` in `src/api/calc.ts`, so the site always matches sign-up.

```bash
npm run site:dev            # http://localhost:5174
npm run site:build          # static files in dist-site/, ready for any web server
npm run site:build:preview  # a copy with relative links in dist-site-preview/, for sharing a preview
```

Screenshots in `site/public/shots/` are taken from the demo workspace (ABC Electric CO sample data).

## Stack

- Vite, React 18, TypeScript (strict)
- React Router 6 for navigation
- TanStack Query for data fetching and cache invalidation
- React Hook Form + Zod for forms and validation
- three.js for the 3D takeoff model (loaded only when it's opened)
- lucide-react icons; hand-written CSS design system in `src/styles/global.css` (light and dark themes, responsive down to phone width)

## How it's organized

```
src/
  api/
    types.ts     Domain types (Account, Client, Project, Takeoff, Estimate, Job, Task, ChangeOrder, TimeEntry, Invoice…)
    index.ts     The API: async functions grouped by resource. Every screen goes through these.
    store.ts     localStorage persistence for the mock backend
    seed.ts      ABC Electric CO sample data (dates relative to today)
    calc.ts      Business rules: plan pricing, estimate/CO/invoice totals, overtime split, job progress and financials
    hooks.ts     React Query hooks: useList, useAccount, useSnapshot, useAction
  components/
    layout/      App shell (sidebar, top bar, ⌘K command palette)
    ui/          Buttons, cards, badges, modal, confirm dialog, toasts, tabs, sortable tables…
  pages/         One folder per module
  lib/           Formatting/date helpers, theme, lookups
```

### Connecting a real backend

The step-by-step plan, recommended services and costs are in [docs/BACKEND.md](docs/BACKEND.md); the Node API that implements it (Postgres with per-company row security, MinIO or S3 file storage) is in [server/](server/README.md).

`src/api/index.ts` is the only file that knows data lives in the browser. Re-implement its functions with `fetch()` calls that return the same types and the UI keeps working; `store.ts` and `seed.ts` can then be deleted. Business rules in `calc.ts` are pure functions, so the backend can reuse them (or port them) to keep totals identical.

Things that are simulated in this build and need a real service:

| Area | Now | Replace with |
|---|---|---|
| Auth | Password hash in localStorage, one account per browser | Real auth (sessions/JWT), password reset email |
| Payments | Card form validated (Luhn, expiry), no charge, receipt generated | Stripe Checkout / Payment Element, webhooks |
| AI takeoff | Manual measuring on the real PDF is real (pdf.js, calibrated scales, counts and lengths). AI detection still reads the PDF's page count, then a timed "analysis" returns sample detections. With the Node API and the Python AI service, the review draws the uploaded PDF with every AI mark at its page and box (`GET /api/takeoffs/:id/marks`). Takeoffs with no drawing file fall back to the sample illustration (`src/pages/takeoffs/plan/model.ts`) | — |
| Invitations, invoices and pay apps "sent" | Status change only | Email via SMTP from the Node API |
| QuickBooks | CSV import files from Settings > Integrations | Intuit OAuth app + server function for live sync |
| Field roles | Money and office pages hidden in the UI | Server-side row security (see docs/BACKEND.md) |
| Field App | Phone-sized view inside the web app; geofence and offline queue simulated | Native/PWA Field App using the same API |

## Field App roles

The Field App is for three roles. Nobody in the field sees prices, costs, margins or billing. All three can check in and out on site, tick off task steps, log and see their own time, and see their jobs, schedule, inspections and electrical tools. On top of that:

| | Foreman | Journeyman | Apprentice |
|---|---|---|---|
| See the whole crew's tasks and time on their jobs | ✓ | | |
| Mark a task complete | ✓ | ✓ | |
| File the daily report | ✓ | | |
| Write a T&M ticket | ✓ | ✓ | |
| Collect the GC's signature on a T&M ticket | ✓ | | |
| Record inspection results | ✓ | | |

The rules live in one place, `FIELD_ACCESS` in `src/api/calc.ts`, so the server can enforce the same table.

## Modules

| Module | Route | What works |
|---|---|---|
| Sign in / sign up | `/login`, `/signup` | 14-day free trial by default (card optional, activate later in Settings); plan, seats and billing cycle with live total; account, company profile, terms with signer and date; checkout with card validation; confirmation and receipt |
| Dashboard | `/` | KPIs, jobs at a glance, "needs your attention" (time to approve, COs waiting, takeoffs to review, overdue invoices, late tasks, pending invites), crew hours chart, on-site today, activity |
| Clients | `/clients` | Search, sort, create/edit/delete with validation, per-client labor rate, projects/estimates/invoices on the client page |
| Projects | `/projects` | Status tabs, team, dates; upload drawings and start estimates from the project |
| AI Takeoff | `/takeoffs` | Upload a PDF (drag and drop) or the sample drawing; live analysis progress; review by category with drawing markers, quantities, price-list matching, confidence, bulk approve/reject, "approve all ≥ 85%", add missed items; manual measuring on the actual PDF at `/takeoffs/:id/measure` (pan, count, length, erase, calibrate or pick a scale, per-item waste, send to review); sign-off generates an estimate; full-screen drawing review at `/takeoffs/:id/review` on the uploaded PDF: every AI mark drawn at its page and box, colored by line and styled by status, sheet list with mark counts, zoom at the cursor and drag to pan, layers, low-confidence clouds, found-but-not-counted marks (enlarged and demolition plans), a 3D sheet view (three.js) with marks standing on the page, split view, and approve/reject with keyboard shortcuts |
| Estimates | `/estimates` | Bid board (preparing, submitted, won, lost) with due dates, win rate and loss reasons; assemblies with labor factors (height, remodel, etc.) and areas; cost breakdown; bid proposal with scope, inclusions, exclusions, clarifications and alternates at `/estimates/:id/proposal`; editable line items with autosave, sections, labor rate/markup/tax, totals and margin, statuses, duplicate, print/PDF, lock once on a job |
| Jobs | `/jobs` | Create from approved estimates with crew and optional starter tasks; overview with value, billed, cost, margin, progress and over-budget warning; tabs for tasks, crew, time, change orders, field (daily reports with photos, T&M tickets, permits and inspections), billing (schedule of values, AIA G702/G703 pay apps with retainage), job cost by cost code (budget, committed, actual, projected), purchasing, bill of quantities |
| Purchasing | `/purchasing` | Purchase orders from the job's still-to-order materials, send, receive, supplier bills with three-way match |
| T&M tickets | `/tm/:id` | Labor and materials on site, customer signature on the phone, convert to a change order |
| Tasks | `/tasks` | Kanban board with drag and drop, list view, filters, checklists |
| Schedule | `/schedule` | Month calendar (drag a task to reschedule) and a timeline view, filter by person |
| Field App | `/field` | For foremen, journeymen and apprentices only, each with its own access (below). Phone view: tasks, geofenced check-in, timer, checklist, "no signal" offline queue and sync, check-out creates a submitted time entry; office view updates live |
| Change orders | `/change-orders` | Materials from the price list or custom, labor, markup, sell price; draft/submit; record client approval or reject; invoice it |
| Time | `/time` | Log time with overtime split and validation; approve/reject one or many; history |
| Billing | `/billing` | Invoices and pay applications; outstanding, overdue, paid this month, days to pay; invoices with progress-billing and change-order quick add; send, record payment, void, print |
| Price list | `/commodities` | Items and assemblies; search/filter, add/edit/remove, CSV import with preview and error report (merge or replace), CSV export and template |
| Electrical tools | `/tools` | Conduit fill (NEC Ch. 9), voltage drop with recommended size and ampacity, panel schedule with phase colors and balance, measurement converter and wire-pull estimator; save results to a project |
| Team | `/team` | Invite (seat limit enforced), roles (field roles get a no-money field view; owners can preview as any role from the account menu), teams, labor cost, resend/accept, remove |
| Settings | `/settings` | Trial activation, QuickBooks Online CSV exports (customers, invoices and pay apps, bills); company profile and estimating defaults, plan and seats, receipts, profile, theme, backup and reset sample data |
