# Breeze AI

Electrical drawing extraction API. Upload a construction PDF and the service returns structured JSON for electrical components, quantities, cable runs, boards, circuits, bill of quantities, legend symbols, and page positions. Symbols learned from earlier legends can be reused on later drawings through RAG.

Stack: **Python 3.12**, **FastAPI**, **PostgreSQL**, **SQLAlchemy / Alembic**, **PyMuPDF**, and an **OpenAI** API key.

---

## What you need

| Requirement | Notes |
| --- | --- |
| Python 3.12+ | Required by `pyproject.toml` |
| [uv](https://docs.astral.sh/uv/) | Installs the virtualenv and dependencies |
| PostgreSQL 13+ | UUID and JSONB are required. 14–18 are fine. |
| OpenAI API key | Needed for extraction, legend vision, and embeddings |

The database **must** be PostgreSQL. Migrations use UUID and JSONB columns. SQLite is not supported.

---

## 1. Get the code

```bash
cd ~/Desktop/Projects   # or any folder you prefer
git clone <your-repo-url> breeze-ai
cd breeze-ai
```

If you already have the repo:

```bash
cd /path/to/breeze-ai
git checkout feature/breeze-ai   # or the branch you were given
```

---

## 2. Install system tools

### macOS

```bash
# Homebrew: https://brew.sh
brew install python@3.12 postgresql@16
brew services start postgresql@16

# uv
curl -LsSf https://astral.sh/uv/install.sh | sh
```

Confirm Postgres is up:

```bash
psql --version
psql postgres -c 'SELECT version();'
```

### Ubuntu / Debian

```bash
sudo apt update
sudo apt install -y python3.12 python3.12-venv postgresql postgresql-contrib
sudo systemctl enable --now postgresql

curl -LsSf https://astral.sh/uv/install.sh | sh
```

---

## 3. Create the PostgreSQL role and database

Pick a username, password, and database name. The examples below use:

- user: `breeze`
- password: `choose-a-password`
- database: `breeze_ai`

### macOS (Homebrew Postgres, your OS user can usually connect as a superuser)

```bash
psql postgres
```

```sql
CREATE USER breeze WITH PASSWORD 'choose-a-password';
CREATE DATABASE breeze_ai OWNER breeze;
GRANT ALL PRIVILEGES ON DATABASE breeze_ai TO breeze;
\q
```

On newer Postgres versions you may also need:

```bash
psql breeze_ai -c 'GRANT ALL ON SCHEMA public TO breeze;'
```

### Linux (`postgres` system user)

```bash
sudo -u postgres psql
```

```sql
CREATE USER breeze WITH PASSWORD 'choose-a-password';
CREATE DATABASE breeze_ai OWNER breeze;
GRANT ALL PRIVILEGES ON DATABASE breeze_ai TO breeze;
\c breeze_ai
GRANT ALL ON SCHEMA public TO breeze;
\q
```

### Check the connection

```bash
psql "postgresql://breeze:choose-a-password@localhost:5432/breeze_ai" -c '\conninfo'
```

You should see a connection to database `breeze_ai` as user `breeze`.

---

## 4. Configure the environment

From the project root:

```bash
cp .env.example .env
```

Edit `.env` so it matches the role and database you created:

```bash
APP_ENV=development
DATABASE_URL=postgresql+psycopg://breeze:choose-a-password@localhost:5432/breeze_ai
OPENAI_API_KEY=sk-...
OPENAI_MODEL=gpt-5.4
OPENAI_LEGEND_MODEL=gpt-5.4
PRIVATE_STORAGE_DIR=.private_storage
```

Important rules:

- `DATABASE_URL` **must** use the `postgresql+psycopg://` scheme (psycopg 3).
- Keep `.env` on the machine that runs the API. It is listed in `.gitignore`.
- Uploaded PDFs and rendered pages go under `PRIVATE_STORAGE_DIR` (created on first upload).

Optional settings (already documented in `.env.example`):

| Variable | Purpose | Default |
| --- | --- | --- |
| `OPENAI_VISION_MODEL` | Vision model for page-image takeoff | `gpt-5.4` |
| `OPENAI_LEGEND_MODEL` | Legend glyph pass (blank = vision model) | blank |
| `OPENAI_MAX_PAGES` | Max pages sent as images | `16` |
| `OPENAI_MAX_TEXT_PAGES` | Max pages sent as text | `64` |
| `OPENAI_BATCH_PAGES` | Pages per model request | `3` |
| `ACCURACY_LEARNING_ENABLED` | Auto-learn confirmed symbols from local counts | `true` |
| `SAME_PDF_REFINEMENT_ENABLED` | Stabilize/improve re-uploads of the same PDF bytes | `true` |
| `RENDER_CACHE_ENABLED` | Reuse rasterized pages for identical PDFs | `true` |
| `RAG_ENABLED` | Reuse historical symbol knowledge | `true` |
| `RAG_EMBEDDINGS_ENABLED` | Store/reuse text embeddings in Postgres | `true` |
| `MAX_UPLOAD_BYTES` | Upload size limit | `1073741824` (1 GiB) |
| `MAX_PDF_PAGES` | Hard page limit | `2000` |
| `OCR_ENABLED` | OCR scanned pages with little text (needs Tesseract) | `true` |
| `VISUAL_SYMBOL_COUNT_ENABLED` | Count legend glyph crops on marks with no OCR text | `true` |
| `VISUAL_SYMBOL_MAX_TEMPLATES` | Max legend crops visually matched per plan page | `40` |
| `VISUAL_SYMBOL_MAX_SECONDS_PER_PAGE` | Soft time budget for visual matching per page | `45` |

---

## 5. Install Python dependencies

From the project root (creates `.venv` automatically):

```bash
uv sync
```

This installs the app plus the `dev` group (`pytest`, `httpx`).

---

## 6. Apply database migrations

Alembic reads `DATABASE_URL` from `.env`. Run from the project root after `.env` exists:

```bash
uv run alembic upgrade head
```

Check the applied revision:

```bash
uv run alembic current
```

The current head is **`20261111_11_boards_circuits_boq`**.

List revisions if you need to debug:

```bash
uv run alembic history
```

### Optional: load a SQL dump instead of (or after) empty migrations

If the repo includes a dump such as `dump-breeze_db-202611061912.sql` and you want sample data:

1. Create an empty database as above (or a fresh one).
2. Prefer restoring into a clean database that matches the dump’s ownership, or edit the dump owner if needed.
3. Restore:

```bash
psql "postgresql://breeze:choose-a-password@localhost:5432/breeze_ai" -f dump-breeze_db-202611061912.sql
```

Then confirm:

```bash
uv run alembic current
```

If the dump is older than `head`, run `uv run alembic upgrade head` afterward so newer columns (for example `developer_error_message`) exist.

---

## 7. Run the API locally

```bash
uv run fastapi dev app/main.py --host 127.0.0.1 --port 8000
```

- Health: http://127.0.0.1:8000/health  
- Swagger docs: http://127.0.0.1:8000/docs  
- OpenAPI JSON: http://127.0.0.1:8000/openapi.json  

`fastapi dev` reloads on code changes.

Production-style local run (no reload):

```bash
uv run fastapi run app/main.py --host 127.0.0.1 --port 8000
```

### Smoke checks

```bash
curl -sS http://127.0.0.1:8000/health
```

Expected:

```json
{"status":"healthy","service":"breeze-ai-electrical-extraction"}
```

Optional repository checks (no destructive DB writes):

```bash
uv run python scripts/check_breeze_ai.py
```

---

## 8. Run tests

```bash
uv run pytest
```

The live OpenAI integration test stays skipped unless both are set:

```bash
export OPENAI_API_KEY=sk-...
export RUN_OPENAI_INTEGRATION=1
uv run pytest -m integration
```

---

## 9. Try an extraction

```bash
curl -sS -F "file=@drawing.pdf" http://127.0.0.1:8000/api/v1/electrical/extract

# Optional: also write an annotated PDF under ./output/{job_id}/ with clickable markers.
# When omitted or false, extraction returns JSON only (no annotation cost).
curl -sS -F "file=@drawing.pdf" -F "isGeneratePdf=true" http://127.0.0.1:8000/api/v1/electrical/extract
```

Response (`202`):

```json
{
  "job_id": "...",
  "status": "queued",
  "filename": "drawing.pdf",
  "status_url": "/api/v1/electrical/extract/.../status",
  "result_url": "/api/v1/electrical/extract/.../result"
}
```

Poll status, then fetch the result:

```bash
JOB_ID=...   # from the upload response
curl -sS "http://127.0.0.1:8000/api/v1/electrical/extract/$JOB_ID/status"
curl -sS "http://127.0.0.1:8000/api/v1/electrical/extract/$JOB_ID/result"
```

A completed result includes:

- `components` — devices with quantities and placements  
- `cables_and_wires` — wire/conduit types and lengths when stated or measurable  
- `boards` / `circuits` — panelboards, switchboards, and circuit rows  
- `bill_of_quantities` / `estimate` — quantity list; totals only when unit rates are printed  
- `legend_symbols` — symbols detected on **this** PDF  
- `assumptions_and_limitations` — user-facing notes  
- `schedule_records` — items shown only on legend/schedule/notes sheets (fixture schedule rows, breakers listed in a panel schedule). Reference data: not counted in `electrical_summary` or the bill of quantities; their specifications are copied onto matching installed components.
- `processing_metadata.page_classifications[].page_type` — sheet type (`lighting_plan`, `power_plan`, `equipment_plan`, `electrical_plan`, `riser_diagram`, `legend`, `fixture_schedule`, `panel_schedule`, `switchboard_schedule`, `circuit_schedule`, `notes`, `drawing_index`, `architectural`, `non_electrical`, `unknown`)
- `processing_metadata.page_classifications[].content_rotation` — clockwise turn (0/90/180/270) that makes a sheet drawn sideways read upright

`components` lists installed items only. A final stage runs after every merge (including same-PDF reprocessing): duplicate entries are merged, IDs are reassigned uniquely, the confidence floor is applied to the final list, source/placement sheet numbers follow the page they point at, and summary and bill of quantities are rebuilt from that list.
- Dual errors on failure: `error_message` (Breeze AI) and `developer_error_message` (exact detail)

### Placements and the annotated PDF

Placement coordinates are `normalized_page`: 0–1, origin at the top-left of the page **as displayed** (after the PDF's `/Rotate`). Each placement may carry `evidence`:

| `evidence` | Meaning |
| --- | --- |
| `printed_label` | Position of a stand-alone printed tag on the plan (not a word inside a note sentence). |
| `legend_glyph_match` | Glyph matched against this drawing's legend crop. |
| `vision_near_printed_label` | Model position confirmed next to a printed tag. |
| `vision_tile_detection` | Located by the high-resolution tile pass and checked against drawing ink. |
| `vision_ink_verified` | Model position with drawing ink under it, no printed tag to confirm it. |

**Tile localization.** Whole-page images are too coarse to place individual symbols on dense plans. Each plan page is rendered as overlapping tiles at the full image budget, turned upright using `content_rotation`, with a faint labelled 0–1 grid, and `OPENAI_VISION_MODEL` returns each installed symbol instance in the tile. Tile coordinates map back to page coordinates through the exact render transform. Detections attach to the matching component (by reference, symbol/name, or by sitting on the same spots as an existing component); the component's quantity becomes the number of located instances that pass the ink check, and the whole-page reading is kept in `quantity.note` when it differed. Detections that cannot be identified, or are below `EXTRACTION_MIN_CONFIDENCE`, are listed in `unidentified_symbols` with coordinates for review.

Before the JSON is saved, placements on legend, schedule, notes, index, architectural and non-electrical sheets lose their coordinates (the page reference stays), model points on blank paper lose their coordinates, symbol-sized duplicates are merged. Each such change is listed in `assumptions_and_limitations`.

With `isGeneratePdf=true`, the annotated PDF is drawn from that saved JSON only: same component IDs, no re-reading of the drawing, and pages without markers left as they were. Markers are drawn for components at or above `EXTRACTION_MIN_CONFIDENCE`, placements at or above `ANNOTATED_PDF_MIN_POSITION_CONFIDENCE`, and plan/diagram/unknown sheets only. Wires and cables are never stamped. The default `numbered` style draws a thin ring on the symbol and a small numbered badge beside it (leader line, kept inside the page, number upright for the sheet's reading direction); the number is the row in a component index appended after the original pages (`ANNOTATED_PDF_INDEX_PAGE=false` to omit it). Every marker has a unique `marker_id` (`M<row>.<instance>`) in `markers.json`.

After saving, the file is reopened and checked: page count, every marker inside its page and visibly rendered, every marker mapped to a JSON component, none on a legend/schedule sheet. The result is in `markers.json` → `verification`. If nothing qualifies for marking, or the check fails, no PDF is kept, `annotated_pdf_url` stays `null`, and the reason is added to `assumptions_and_limitations`; the job still completes with the full JSON.

Extraction needs `OPENAI_API_KEY`. Defaults use `gpt-5.4` for takeoff and legend vision, and `text-embedding-3-large` for RAG. With `RAG_EMBEDDINGS_ENABLED=true`, legend text embeddings are stored in Postgres and reused by content hash. Identical PDF bytes can reuse rasterized page images under `PRIVATE_STORAGE_DIR/render_cache` when `RENDER_CACHE_ENABLED=true`.

---

## API reference

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/v1/electrical/extract` | Upload a PDF. Optional form field `isGeneratePdf=true` writes an annotated PDF under `./output/{job_id}/`. Returns `202` with `job_id`, `status_url`, and `result_url`. |
| `GET` | `/api/v1/electrical/extract/{job_id}/status` | `queued`, `processing`, `completed`, or `failed`. |
| `GET` | `/api/v1/electrical/extract/{job_id}/result` | Structured takeoff after the job completes. Includes `annotated_pdf_url` when annotation was requested and succeeded. |
| `GET` | `/api/v1/electrical/extract/{job_id}/annotated-pdf` | Download the annotated PDF (only when `isGeneratePdf=true` was used). |
| `GET` | `/api/v1/electrical/annotated-pdfs` | List every annotated PDF still on disk (size, marker count, download URL). |
| `DELETE` | `/api/v1/electrical/annotated-pdfs` | Delete one or many annotated PDF folders by `job_ids` to free storage. |
| `GET` | `/api/v1/electrical/knowledge/review` | Legend rows waiting for review. |
| `POST` | `/api/v1/electrical/knowledge/feedback` | Confirm, reject, or correct a learned symbol. |
| `GET` | `/api/v1/electrical/symbols` | List cropped/stored electrical symbols. |
| `GET` | `/api/v1/electrical/symbols/{id}` | Fetch one symbol record. |
| `GET` | `/api/v1/electrical/symbols/{id}/image` | Download the cropped symbol SVG or PNG. |
| `POST` | `/api/v1/electrical/symbols` | Create a symbol (multipart form, optional image). |
| `PATCH` | `/api/v1/electrical/symbols/{id}` | Correct symbol details or replace the image. |

Full request and response schemas are at `/docs`.

Symbol corrections through the feedback endpoint affect later PDFs. They do not rewrite a result that was already saved.

---

## Deploy on a server

These steps assume one Linux server. Extraction runs in the API process after the upload returns, and the PDF is stored on that server's disk. Run one API instance per storage directory. A second machine needs its own copy of the files or a shared disk mounted at `PRIVATE_STORAGE_DIR`.

### 1. System packages

```bash
sudo apt update
sudo apt install -y python3.12 postgresql postgresql-contrib
curl -LsSf https://astral.sh/uv/install.sh | sh
```

Use the server's package manager if it is not Debian or Ubuntu. PostgreSQL can also be a managed instance; point `DATABASE_URL` at that host.

### 2. Application directory

```bash
sudo mkdir -p /opt/breeze-ai /var/lib/breeze-ai/private
sudo chown -R "$USER":"$USER" /opt/breeze-ai /var/lib/breeze-ai
```

Copy the project into `/opt/breeze-ai`, including `uv.lock` and `migrations/`. Do not copy `.venv`, `.private_storage`, or a development `.env` that contains a local password.

```bash
cd /opt/breeze-ai
uv sync --frozen --no-dev
```

Create `/opt/breeze-ai/.env` (same keys as `.env.example`, with production values):

```bash
APP_ENV=production
DATABASE_URL=postgresql+psycopg://breeze:choose-a-password@127.0.0.1:5432/breeze_ai
OPENAI_API_KEY=sk-...
OPENAI_MODEL=gpt-5.4
OPENAI_LEGEND_MODEL=gpt-5.4
OPENAI_MAX_RETRIES=3
OPENAI_MAX_PAGES=16
OPENAI_MAX_TEXT_PAGES=64
OPENAI_BATCH_PAGES=3
OPENAI_IMAGE_MAX_EDGE=2048
OPENAI_IMAGE_DETAIL=high
PRIVATE_STORAGE_DIR=/var/lib/breeze-ai/private
RENDER_CACHE_ENABLED=true
MAX_UPLOAD_BYTES=1073741824
MAX_PDF_PAGES=2000
RAG_ENABLED=true
RAG_EMBEDDINGS_ENABLED=true
RAG_EMBEDDING_MODEL=text-embedding-3-large
RAG_MAX_RESULTS=12
RAG_MIN_SCORE=0.45
RAG_SEMANTIC_THRESHOLD=0.72
RAG_CANDIDATE_LIMIT=400
RAG_EMBED_BATCH_SIZE=32
```

```bash
chmod 600 /opt/breeze-ai/.env
```

Create the database (section 3), then:

```bash
cd /opt/breeze-ai
uv run alembic upgrade head
```

On later releases, pull the new code and run `uv sync --frozen --no-dev` and `uv run alembic upgrade head` again before restarting the service.

### 3. Process manager

`/etc/systemd/system/breeze-ai.service`:

```ini
[Unit]
Description=Breeze AI electrical extraction API
After=network.target postgresql.service

[Service]
Type=simple
User=breeze
Group=breeze
WorkingDirectory=/opt/breeze-ai
EnvironmentFile=/opt/breeze-ai/.env
ExecStart=/opt/breeze-ai/.venv/bin/fastapi run app/main.py --host 127.0.0.1 --port 8000
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo useradd --system --home /opt/breeze-ai --shell /usr/sbin/nologin breeze
sudo chown -R breeze:breeze /opt/breeze-ai /var/lib/breeze-ai
sudo systemctl daemon-reload
sudo systemctl enable --now breeze-ai
sudo systemctl status breeze-ai
journalctl -u breeze-ai -f
```

### 4. Reverse proxy

Put Nginx (or another proxy) in front of port 8000. The default upload limit is 1 GiB, so the proxy must allow that body size. The upload returns `202` as soon as the file is stored; poll the status URL until processing finishes.

```nginx
server {
    listen 80;
    server_name drawings.example.com;

    client_max_body_size 1024m;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_request_buffering off;
    }
}
```

`proxy_request_buffering off` lets a large PDF stream to the API. Terminate TLS at the proxy with your certificate.

```bash
curl -sS http://127.0.0.1:8000/health
```

---

## Troubleshooting

| Problem | What to check |
| --- | --- |
| `connection refused` to Postgres | Is the service running? `brew services list` or `sudo systemctl status postgresql` |
| `password authentication failed` | Password in `.env` must match the role you created |
| `database "breeze_ai" does not exist` | Create the database (section 3) |
| `postgresql+psycopg` / driver errors | URL scheme must be `postgresql+psycopg://`, not `postgresql://` alone with psycopg2 |
| Alembic cannot find `DATABASE_URL` | Run commands from the project root with `.env` present |
| `alembic current` empty after dump | Run `uv run alembic upgrade head` or stamp if the dump already includes the head revision |
| Upload works but extraction fails | Set a valid `OPENAI_API_KEY`; check `developer_error_message` on the job status |
| Port 8000 already in use | Stop the other process or use `--port 8001` |
| Tests fail on import | Run `uv sync` again so `.venv` matches `uv.lock` |

---

## Project layout (short)

```
app/
  api/v1/          # HTTP routes
  core/            # settings, errors, storage
  models/          # SQLAlchemy models
  schemas/         # Pydantic response models
  services/        # extraction pipeline, takeoff, RAG, legends
migrations/        # Alembic revisions
tests/             # pytest suite
scripts/           # smoke checks
.env.example       # copy to .env
```
