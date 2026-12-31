# Contracts between the Node API and the Python AI service

The JSON Schema files here are generated from `services/ai/breeze_ai/schema.py`
(`python -m breeze_ai.export_schemas`). Generate TypeScript types from them on the Node side
(for example with `json-schema-to-typescript`). Don't edit them by hand.

## Jobs: the `ai_jobs` table

Node inserts a row, the Python worker claims it with `FOR UPDATE SKIP LOCKED`.

| column | set by | notes |
|---|---|---|
| `id`, `takeoff_id`, `kind`, `input`, `created_at` | Node | `kind` is `analyze` or `find_similar` |
| `status` | both | Node: `waiting_file`, `queued`, `canceled`. Python: `running`, `done`, `failed`, or back to `queued` for a retry |
| `progress`, `stage` | Python | updated while running |
| `result_key`, `error`, `attempts`, `locked_at`, `updated_at` | Python | `error` is `{code, message, stage, retryable}` |

A row left `running` for 30 minutes (a crashed worker) is claimed again. A job stops after `MAX_ATTEMPTS` (default 3).

`input` for `analyze`: `{ "pdfKey": "...", "bucket": "optional" }`

`input` for `find_similar`: `{ "pdfKey", "bucket"?, "page": 3, "bboxPt": [x0, y0, x1, y1], "name"?, "kind"?, "pages"?: [3, 4] }`

## Python to Node

Every call carries `X-Breeze-Signature`, the hex HMAC-SHA256 of the raw body using `AI_INTERNAL_SECRET`.

- `POST /internal/ai-jobs/:id/progress` `{ stage, progress }`
- `POST /internal/ai-jobs/:id/complete` `{ resultKey, modelVersion, ms }`
- `POST /internal/ai-jobs/:id/fail` `{ code, message, stage, retryable }`

When `retryable` is true the job is already back in the queue; show it as still running.

## Node to Python

- `POST {AI_SERVICE_URL}/measure`, same signature header. Body and response: `ai-measure-*.schema.json`.

## Result files

`results/{takeoffId}/{jobId}.json` in the drawings bucket, shaped like
`ai-analyze-result.schema.json` or `ai-find-similar-result.schema.json` (check the top-level `kind`).
Page images and legend crops are stored next to it; their keys are in `sheets[].imageKey` and `legend[].imageKey`.

- Positions are PDF points, origin top-left, y down: `bboxPt = [x0, y0, x1, y1]`.
  To draw on a page image, multiply by `imageDpi / 72`.
- Feet = points x `viewports[].scale.ftPerPt`. `ftPerPt` is null when the sheet has no readable scale.
- `lines[]` is one row per takeoff line, the same shape as the app's `Detection`
  (`aiQty`, `pages`, `confidence`, `category`, `unit`). Items on enlarged plans are counted in `excludedQty`, not `aiQty`.
- Review bands: confidence 0.9 and up "likely", 0.6 to 0.9 "check", below 0.6 "possible" (hidden by default).
  Items the AI rejected have `tags.checked = "ai_rejected"` and confidence 0.15.
