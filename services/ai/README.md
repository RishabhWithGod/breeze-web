# Breeze AI takeoff service

Reads electrical drawing PDFs and returns symbol counts with their positions on each sheet,
for the takeoff review screen. Runs next to the Node API; the two talk through the `ai_jobs`
table and a signed internal API (see `/contracts/README.md`).

## What it does

**Analyze a drawing set** (`analyze` job)
1. Reads every sheet's number, title, type (power plan, lighting plan, panel schedule…) and scale from the PDF text.
2. Saves a page image of each sheet for the review screen.
3. Finds the symbol legend, cuts out each symbol and its description, and maps it to an item type
   (keyword rules first, the AI for anything the rules don't know).
4. Finds every copy of each legend symbol on the plan sheets, in any of four rotations, skipping the legend
   itself and ordinary text. Picks up circuit numbers and GFI/WP tags written next to each symbol.
5. Sends matches it is unsure of to the AI for a second look.
6. Plan look: The AI reads each power plan in tiles and points at every outlet, switch and junction box it sees.
   Spots the shape matcher missed are added as `plan_look` items (confidence 0.6) for review.
7. Reads panel schedules with the AI.
8. Writes `results/{takeoffId}/{jobId}.json`: sheets, legend, every item with its box and confidence,
   and takeoff lines totalled like the app's `Detection`.

**Find similar** (`find_similar` job): the estimator boxes one symbol, and every match on the plan sheets comes back.
This is the fallback for sheets without a readable legend, including scanned sheets.

**Measure** (`POST /measure`): the estimator clicks along a run; the points snap onto the drawn line and
the length comes back in feet, with optional drops and waste added.

Without `AI_PROVIDER` everything except panel schedules, the second look and the plan look still works.

### The AI settings (in the server's `.env`)

| Setting | Default | What it does |
|---|---|---|
| `AI_PROVIDER` | empty | Your AI model as `module:Class`, a subclass of `breeze_ai.llm.AIProvider` (see `AI_PROVIDER.md`). |
| `AI_JOB_CAP_USD` | `50` | Spend limit per takeoff; at the limit the AI's checks stop and the counts finish without them. |
| `PLAN_LOOK` | `on` | `off` skips the plan look (the largest AI cost: roughly 10 to 20 cents per power plan sheet). |
| `AI_PARALLEL` | `32` | AI requests in flight at once for one takeoff. They wait on the network, so this can be high; lower it only if the account's rate limit is hit. |
| `SHEET_WORKERS` | one per CPU core, up to 8 | Sheets read and counted at once for one takeoff. |

**Speed.** Every sheet's title block is looked over first from its text layer (well under a second a sheet).
Only electrical sheets are ever searched for legends and counted, so when a set has electrical sheets, a sheet
is left unread only when its text layer clearly says it belongs to another trade: a sheet number of another
discipline and a title with nothing electrical in it (no lighting, power, ceiling plan, MEP, equipment, fire alarm,
low voltage, legend and so on). Any doubt and the sheet is read in full: no sheet number, lettering drawn as
shapes, or a set where no sheet looks electrical. Parsing other trades' drawings used to be most of a takeoff's time.
Plan sheets are counted several at once, and panel schedules are read by the AI while the counting runs.

## Run it locally

```bash
cd services/ai
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements-dev.txt

# try it on any PDF, no database needed
python -m breeze_ai.cli analyze plans.pdf --out result.json
python -m breeze_ai.cli overlay plans.pdf result.json --out marked/   # page images with every find boxed
python -m breeze_ai.cli find-similar plans.pdf --page 3 --bbox 811,402,823,415

pytest                                   # worker test also needs TEST_DATABASE_URL
```

## Run it on the server

Copy `.env.example` to `.env` and fill it in, then either

```bash
docker build -t breeze-ai services/ai
docker run -d --name breeze-ai-worker --env-file services/ai/.env --network host breeze-ai
docker run -d --name breeze-ai-api --env-file services/ai/.env --network host breeze-ai \
  uvicorn breeze_ai.api:app --host 127.0.0.1 --port 8090
```

or run `python -m breeze_ai.worker` and `uvicorn breeze_ai.api:app --host 127.0.0.1 --port 8090`
under systemd. Keep port 8090 private; only the Node API calls it. Start more workers to process more
drawing sets at once; they never pick the same job.

Speed on the test drawing (36 x 24 in sheet, 4-symbol legend): about 1.5 seconds of matching per plan sheet.
Time grows with the number of legend symbols; real sets still need measuring. The AI adds its own time when it's on.

## Accuracy notes

- Counting works best on PDFs exported from CAD (AutoCAD, Revit). Scanned sheets get page images and
  find-similar, but no automatic legend reading yet.
- Confidence scores are not yet calibrated against hand counts. Treat them as a ranking until we have
  labeled test sets. `accuracy/README.md` explains how to score a drawing set against a hand count
  (`python -m breeze_ai.cli score-pdf plans.pdf accuracy/key.json`); so far only the synthetic test
  drawing is scored, which checks the harness rather than the AI.
- Symbols drawn at a different size from the legend are not matched yet. Box one on the plan and use find-similar.
- Items on enlarged plans are listed but left out of totals, to avoid counting a room twice.
