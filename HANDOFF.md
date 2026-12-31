# Breeze: code handoff

The full Breeze code: the web app, the API server, both takeoff engines and the Flutter phone apps,
with the AI model connection left as a clean interface for you to fill in.

## What's here

| Folder | What it is |
|---|---|
| `src/`, `index.html`, `public/` | Web app (React, Vite) |
| `server/` | API (Node, Postgres). Setup: `server/README.md` |
| `services/ai/` | Takeoff engine with optional AI model. Plug in your model: `services/ai/AI_PROVIDER.md` |
| `services/custom-ai/` | Takeoff engine with no outside AI at all |
| `contracts/` | Result file and job formats shared by the API and the engines |
| `../mobile/flutter/` | Phone apps, Field and Admin (Flutter); a sibling folder outside this repo |
| `site/` | Marketing website |
| `e2e/` | Browser tests (Playwright) |

## Not included

- No `.env` files, keys, passwords or server details. Copy each `.env.example` to `.env` and fill in your own.
- No AI model or prompts. `AI_PROVIDER` (takeoffs) and `assistantProvider.ts` (Breezy) are where yours goes.
  Everything else runs without them.
- No deploy scripts for the old servers. The API runs as a normal Node service behind Nginx or Apache
  (examples in `server/deploy/`), the web app is static files from `npm run build`, and the takeoff engines
  are Python services (each folder's README and Dockerfile).
- No Git history.

## Run it locally

1. Postgres 15+, Node 20+, Python 3.12+.
2. API: follow "Run it locally" in `server/README.md` (`npm install`, `npm run migrate`, `npm run seed:demo`, `npm run dev`).
3. Web app, from this folder: `npm install`, then `VITE_API_URL=/api npm run dev`, open http://localhost:5173,
   sign in as **john@abcelectric.com / Breeze2026!** (demo data).
4. Takeoff engine: `services/ai/README.md`. Until it runs, the API's built-in simulator stands in (`AI_SIMULATOR=true`).
5. Phone apps (`../mobile/flutter`): build with `--dart-define=BREEZE_API_URL=https://your-server/api` to point them at
   your server. Without it they use the Breeze live address. See `../mobile/flutter/README.md`.

## Checks run on this copy

- API: typecheck, build, all 211 tests pass (Postgres 16).
- Web app: typecheck and production build pass.
- Takeoff engine (`services/ai`): 81 tests pass with no AI model installed.
