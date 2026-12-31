# Breeze Custom AI

Our own takeoff engine for electrical drawing PDFs. It reads the symbol legend, finds every copy of each legend symbol on the plan sheets, checks each one, and reports counts with a confidence and a location for every mark. It has its own standalone review screen so it can be built and tested apart from the main app, and a worker that plugs into the Node API's AI job queue when it's ready.

**No outside services.** No the AI, no AWS Textract, no hosted ML. It runs entirely on your server. It does use free open-source libraries that run locally (PDF readers, OpenCV, FastAPI), because writing a PDF renderer from scratch would take months and gain nothing.

The AI-assisted engine lives in `services/ai`. Both write the same result file, so Node can load either one.

## How it works

1. **Sheet index.** Reads each page's text layer for the sheet number (E-201), title, type (legend, lighting plan, power plan, panel schedule…) and drawing scale. When the title block's lettering is drawn as shapes with no text behind it, the on-server text reader (OCR) reads it. Only plan sheets get counted.
2. **Legend.** Finds headings like "SYMBOL LEGEND", then reads the table under them: the description column, and the drawn symbol to the left of each description. Wrapped two-line descriptions stay together. Each description is mapped to a Breeze item type with keyword rules (receptacle, GFCI, switch, panel, …).
3. **Find.** Renders each plan sheet and searches for every legend symbol at 4 rotations.
4. **Check every candidate** before it is counted:
   - *ink check*: the symbol's strokes must all be there, without much extra ink that the symbol doesn't have;
   - *text check* (CAD PDFs): the letters inside the spot must be exactly the symbol's own letters. That's what tells a switch "S" from the S in "CLASSROOM", and an "OS" sensor from an "SD" smoke detector;
   - *scanned pages*: lettering is re-read at 200 DPI, and letter-only symbols must stand alone, not sit inside a word;
   - when one symbol contains another (S3 contains S, GFCI contains a duplex), the larger wins if all its strokes are there;
   - *symbols on walls*: long straight lines (walls, grid lines) are taken out of the page before small symbols are matched, so a receptacle drawn on a wall matches like a free-standing one;
   - *tagged symbols*: when the legend writes letters beside the drawing (a duplex with "GFI", a switch with "3"), the drawing is matched and the letters must be written next to it on the plan. Close spellings count ("GFCI" for "GFI");
   - *symbol fonts*: CAD exports sometimes draw a symbol with font characters (a receptacle's bars as "db", a switch as "$"); those characters count as drawing, not lettering;
   - symbols found only a few times are also searched for at other sizes, since one set can draw a junction box at two sizes.
   Lettered symbols (a "J" in a square for a junction box) are also found by their letter: each copy of the letter written inside a small box counts, so plans that draw the symbol at another size than the legend still count.
5. **Light fixture schedule.** A "LIGHTING FIXTURE SCHEDULE" / "LUMINAIRE SCHEDULE" table is read for its types (A, B, EX1…) and descriptions, and each type is counted by its tag on the lighting plans (circuit numbers like "A-3" and words in notes are skipped).
   If a type is never tagged on the plans while most types are, it isn't used on the job, and shapes matched for it are dropped as look-alikes (windows, table cells).
   The table can sit under a key of codes (DISTRIBUTION, LENS…); the reader looks further down for the row with the type column (TYPE, MARK, ITEM…). Tags with more after a slash ("F3/4/NL") count as their type. A type column headed "FIXT. NO." (even wrapped over two lines) is read, and two schedules side by side are read as two tables. Tags inside a small oval are lighting control zones, not fixtures, and are skipped. Plumbing and mechanical "fixture schedules" are ignored. A fixture matched by its legend shape with a type tag beside it is counted once, by the tag.
6. **No receptacle legend?** Some sets show receptacles without explaining the symbol. Then the standard symbol is searched for on the power plans, at the size the sheet uses, in its two common drawings: a circle with two bars through it, or two close bars running out to the wall (a line across the circle makes it a double duplex; "GFCI" written beside it makes it a GFCI). A small legend letter (a dimmer "D") matched inside one of these is replaced by the receptacle. These lines say "standard symbol, no legend" and carry lower confidence.
   When a set has its own lighting plans, switches and light fixtures are counted there only; on the power plans they are background.
7. **Exclude** the legend area and the title block, roll marks up into one line per symbol, and attach a confidence to everything.

Also built: **click-one-find-all** (draw a box around one example, it finds the rest), **measuring** (click along a run, clicks snap to drawn lines, feet from the sheet scale or a two-point calibration), and **Yes/No picture checks** that become training labels.

## Accuracy on test drawings with known answers

`breeze_custom/synth.py` draws realistic plan sets (rooms, walls, doors, curved circuit wiring, circuit tags, notes, title blocks, 11 symbol types plus look-alike decoys that must *not* be counted) and records exactly where every symbol is. The engine is scored against that answer key.

| Run | Sets | Symbols placed | Missed | Extra | Sets counted exactly |
|---|---|---|---|---|---|
| CAD PDFs (`--sets 30 --seed 2000`) | 30 | 2,041 | 5 | 1 | 25 |
| Scanned plan sheets (`--sets 12 --seed 3000 --scanned`) | 12 | 747 | 1 | 0 | 11 |

That's 99.8% of symbols found with almost no false marks. **These are our own drawings, so they're easier than real ones.** Real-drawing accuracy is unknown until it runs on real plan sets; that's the next step.

```bash
python -m breeze_custom.evaluate --sets 30 --seed 2000 --mistakes
python -m breeze_custom.evaluate --sets 12 --seed 3000 --scanned
```

## Scoring against Breeze's estimates

`python -m breeze_custom.score <result.json> <key.csv> [...]` scores results the way the 99% target is measured.
The answer key is a CSV per set (`item,count,match,pages,scored,note`): `match` is a regular expression on the AI's
line names, and `scored=no` keeps a line visible but out of the score (allowances, substitutions, per-foot items).
Item score = 1 - |AI - estimate| / estimate (an over-count is an error like a miss); the set score weights items by
the estimate's counts. Marks on enlarged plans are left out, as in the takeoff's quantities. Answer keys are client data, so they live in the project files (`ai-tests/keys/`), not here.

## Run it

Python 3.11+.

```bash
cd services/custom-ai
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
pytest                                   # ~3 minutes, all known-answer tests
uvicorn breeze_custom.app:app --host 127.0.0.1 --port 8090
```

Open http://127.0.0.1:8090. Upload a drawing PDF, or press **Make a test drawing** to get one where the right answer is known: the Counts tab then shows "Test passed" or exactly which symbols were off.

Job files are kept in `./data` (set `CUSTOM_AI_DATA` to move them). `CUSTOM_AI_WORKERS` sets how many drawings are read at once (default 1; each needs about 1 GB of RAM).

### On the Liquid Web VPS

The review screen has **no login**, so never expose port 8090 directly. Either reach it through an SSH tunnel (`ssh -L 8090:127.0.0.1:8090 you@vps`, then open http://127.0.0.1:8090 on your computer), or put it behind Nginx with a password:

```nginx
location /custom-ai/ {
    auth_basic "Breeze Custom AI";
    auth_basic_user_file /etc/nginx/custom-ai.htpasswd;   # htpasswd -c /etc/nginx/custom-ai.htpasswd aaron
    proxy_pass http://127.0.0.1:8090/;
    client_max_body_size 300m;
    proxy_read_timeout 300s;
}
```

(With a sub-path like `/custom-ai/`, the page's API calls need the same prefix; the simplest setup is its own subdomain, e.g. `ai-lab.yourdomain.com`, pointing `/` at port 8090.)

Run it as a service with systemd (`ExecStart=/opt/breeze/services/custom-ai/.venv/bin/uvicorn breeze_custom.app:app --host 127.0.0.1 --port 8090`, `WorkingDirectory=/opt/breeze/services/custom-ai`, `Restart=always`).

## Checking results without electrical knowledge

The **Picture check** tab shows the legend picture at the top and every mark the AI found below it, least sure first. For each one, the only question is: *does this look like the legend picture?*

- **Yes**: same drawing, even if a wire or wall line runs into it.
- **No**: a different symbol, part of a word, or nothing.
- Keyboard: `Y`, `N`, and arrow keys.

In **Sheets**, *Add missed* lets you box a symbol the AI skipped. **Download checked labels** saves every Yes, No and added mark as training data for the next model.

## Plugging into the main app

`python -m breeze_custom.worker` claims jobs from the Node API's `ai_jobs` table, exactly like the AI-assisted worker: same `pdfKey`/`bucket` input, same signed `/internal/ai-jobs/:id/progress|complete|fail` calls (`X-Breeze-Signature`, HMAC-SHA256 with `AI_INTERNAL_SECRET`), same result file at `results/{takeoffId}/{jobId}.json` with `items`, `legend`, `sheets` and `lines`.

By default it only takes jobs whose input has `"engine": "custom"`, so both engines can run side by side. Node needs one small change to send that (for example a per-company setting that adds `engine: 'custom'` in `enqueue`). Set `CUSTOM_AI_CLAIM=all` to make it take every job instead.

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | The Node API's Postgres |
| `STORAGE_BACKEND` | `s3` (MinIO on the VPS) or `local` |
| `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET` | MinIO settings, same as Node's |
| `NODE_INTERNAL_URL` | The Node API's own address on the server, e.g. `http://127.0.0.1:4000` (the worker adds `/internal/...`) |
| `AI_INTERNAL_SECRET` | Same value as Node's |
| `CUSTOM_AI_CLAIM` | `custom` (default) or `all` |

| `LABEL_MINUTES` | How often signed-off takeoffs are turned into training labels (default 10, 0 = off) |

**Training labels from reviews.** When an estimator signs off a takeoff that the custom AI read, the worker writes `training/labels/{takeoffId}/{jobId}.json` in storage: each AI mark labelled right (line approved at the AI's count), wrong (line rejected) or unsure (count corrected), the items added by hand that the AI missed, and a recall/precision score for that job. The estimator does nothing extra; the normal review is the labelling.

The claim query was tested against the Node API's own migration (`server/migrations/001_init.sql`).

## Files

```
breeze_custom/
  engine.py     analyze / find_similar / measure
  legend.py     legend table reader (no language model)
  detect.py     symbol search and the checks on every candidate
  synth.py      test drawing generator with answer keys
  evaluate.py   accuracy report against answer keys
  app.py        standalone review app (FastAPI) + web/index.html
  worker.py     Node job-queue worker
  schedule.py   light fixture schedule reader and tag counter
  score.py      scores a result against an estimate answer key (the 99% measure)
  labels.py     signed-off reviews -> training labels and per-job scores
  ocr.py        local text reader for lettering drawn as strokes
  dataset.py    exports labeled tiles for training a detector
  pdfdoc.py, sheets.py, kinds.py, match.py, schema.py, signing.py, node_client.py
                shared with services/ai (copied so this tool stands alone)
```

## Known limits

- **Legends on scanned sheets** can't be read yet: that needs OCR (reading text from images). Until then, use click-one-find-all on a scanned set, or a CAD legend sheet if the set has one.
- Symbols drawn at a **different size** than in the legend are retried at 0.67x to 1.5x and flagged for checking.
- Speed is about 10 seconds per plan sheet on one CPU core, so a 30-sheet set takes about 5 minutes. Pages can be split across cores later.
- **Wire runs** are measured by clicking; automatic tracing of circuit lines comes later.
- Enlarged plans are marked but not de-duplicated against the main plan yet.
- **Demolition / existing plans** drawn on the same sheet as the new-work plan (found by their view title, e.g. "ENTRY LEVEL DEMO PLAN") are skipped so they don't double the count. Separate demo sheets aren't counted either.
- **Light fixtures** are counted from the schedule by their written tags. Fixtures drawn without a tag (some sets tag one fixture per room) are under-counted; use click-one-find-all on one of each.
- **PDFs with no text layer** (all lettering drawn as lines, like some plotter output): when a legend heading is real text but its rows aren't, the area under the heading is read with RapidOCR, an open-source text reader that runs on the server (no outside service). Sheet numbers and legends with no text heading still can't be read this way.

### First real drawings (Oct 2026)

| Set | What worked | What didn't |
|---|---|---|
| Carriage house (E100, 11x17) | Both legends read (24 entries), recessed lights mostly right | Outlets drawn bigger than in the legend mostly missed; hand markups caused false marks |
| FVD lobby renovation (E-1/E-2) | Legend read (23 entries, 2 columns); switches, exit signs, pull stations, panel right on E-2 | Outlet symbol also matched L-8 downlights; L-5 lights counted as junction boxes; fixture types not in legend |
| Sunbury Building C | | No text layer at all: needs OCR |

## Next: the trained detector

`python -m breeze_custom.dataset --out dataset --sets 200` writes labeled image tiles (YOLO box format) from test drawings. Add checked labels from real drawings as they come in, then train a detector (PyTorch, on a rented GPU for a few hours) to handle drawings where legend matching struggles: messy scans, symbols missing from the legend, and firm-specific styles.
