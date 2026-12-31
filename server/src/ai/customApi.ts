// Custom AI over HTTP. When AI_CUSTOM_API_URL is set, a takeoff started with the "Custom AI" engine is sent to the
// Python extraction API (POST /api/v1/electrical/extract, then poll /status, then GET /result) instead of waiting for a
// queue worker. The answer is turned into the same result file every other engine writes, so the review screen, the
// lines and the PDF marks all come from the existing code path (reportComplete -> marksFrom).
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { systemTx } from '../db/pool';
import { readAll, storage } from '../lib/storage';
import { config } from '../config';
import { reportComplete, reportFailure, reportProgress } from './jobs';

/* ------------------------------------------------------------------ the API's answer (the parts we read) */
interface ApiBox { x?: number; y?: number; width?: number; height?: number }
interface ApiPlacement { page?: number; sheet_number?: string | null; coordinates?: { x?: number | null; y?: number | null } | null; bounding_box?: ApiBox | null; position_confidence?: number | null; evidence?: string | null }
interface ApiComponent {
  component_id?: string; name?: string; category?: string; quantity?: { value?: number | null; unit?: string | null };
  placement?: ApiPlacement[]; source?: { page?: number | null; sheet_number?: string | null }; confidence?: number | null; review_status?: string;
}
interface ApiCable {
  cable_id?: string; name?: string; category?: string; length?: { value?: number | null; unit?: string | null };
  route?: { page?: number | null; x?: number | null; y?: number | null }[]; source?: { page?: number | null }; confidence?: number | null;
}
export interface ApiExtraction {
  document?: { total_pages?: number };
  components?: ApiComponent[];
  cables_and_wires?: ApiCable[];
}

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
/** A single point (no box) is drawn as a small square this wide, as a fraction of the page. */
const POINT_BOX = 0.016;
/** Positions the API confirmed against the drawing itself; everything else is its own visual guess. */
const METHOD: Record<string, string> = { printed_label: 'text_match', snapped_to_printed_label: 'text_match', legend_glyph_match: 'legend_match', vision_ink_verified: 'legend_match' };

const unitOf = (u?: string | null) => (/^(ft|feet|foot|lf|linear)/i.test((u ?? '').trim()) ? 'FT' : 'EA');

/** Fraction-of-page box [x0, y0, x1, y1] (top-left origin) for a placement, or null when it has no usable position. */
function boxOf(p: ApiPlacement): [number, number, number, number] | null {
  const b = p.bounding_box;
  if (b && isNum(b.x) && isNum(b.y)) {
    const w = isNum(b.width) && b.width > 0 ? b.width : POINT_BOX, h = isNum(b.height) && b.height > 0 ? b.height : POINT_BOX;
    return [clamp01(b.x), clamp01(b.y), clamp01(b.x + w), clamp01(b.y + h)];
  }
  const c = p.coordinates;
  if (c && isNum(c.x) && isNum(c.y)) return [clamp01(c.x - POINT_BOX / 2), clamp01(c.y - POINT_BOX / 2), clamp01(c.x + POINT_BOX / 2), clamp01(c.y + POINT_BOX / 2)];
  return null;
}

/**
 * The API's extraction -> the app's result file. Positions stay as fractions of the page (0..1) and every sheet is flagged
 * `normalized`: the server doesn't know the PDF's page size, the browser does, so it scales them when it draws.
 */
export function toAiResult(r: ApiExtraction) {
  const sheets = new Map<number, { page: number; sheetNumber: string | null; source: 'vector'; normalized: true; counted: boolean }>();
  const sheet = (page: number, sheetNumber?: string | null, counted = false) => {
    const s = sheets.get(page) ?? { page, sheetNumber: null, source: 'vector' as const, normalized: true as const, counted: false };
    if (sheetNumber && !s.sheetNumber) s.sheetNumber = sheetNumber;
    if (counted) s.counted = true;
    sheets.set(page, s);
  };
  for (let p = 1; p <= (r.document?.total_pages ?? 0); p++) sheet(p);

  const lines = new Map<string, { name: string; category: string; unit: string; aiQty: number; pages: Set<number>; conf: number[] }>();
  const items: Record<string, unknown>[] = [];
  const runs: Record<string, unknown>[] = [];
  const lineFor = (name: string, category: string | undefined, unit: string) => {
    const key = `${name.toLowerCase()}|${unit}`;
    let l = lines.get(key);
    if (!l) { l = { name, category: category ?? '', unit, aiQty: 0, pages: new Set(), conf: [] }; lines.set(key, l); }
    return l;
  };

  for (const c of r.components ?? []) {
    const name = (c.name ?? '').trim();
    if (!name) continue;
    const unit = unitOf(c.quantity?.unit);
    const l = lineFor(name, c.category, unit);
    const placed = (c.placement ?? []).filter((p) => isNum(p.page));
    l.aiQty += isNum(c.quantity?.value) ? c.quantity!.value! : placed.length;
    if (isNum(c.confidence)) l.conf.push(c.confidence);
    if (isNum(c.source?.page)) l.pages.add(c.source!.page!);
    placed.forEach((p, i) => {
      l.pages.add(p.page!);
      sheet(p.page!, p.sheet_number, true);
      const box = boxOf(p);
      if (!box) return;
      items.push({
        id: `${c.component_id ?? 'c'}-${i}`, name: l.name, kind: 'device', category: c.category ?? 'device', unit, page: p.page, bboxPt: box,
        confidence: isNum(p.position_confidence) ? p.position_confidence : isNum(c.confidence) ? c.confidence : 0.8,
        method: METHOD[p.evidence ?? ''] ?? 'plan_look', excluded: null,
      });
    });
  }

  for (const c of r.cables_and_wires ?? []) {
    const name = (c.name ?? '').trim();
    if (!name) continue;
    const ft = isNum(c.length?.value) && unitOf(c.length?.unit) === 'FT' ? c.length!.value! : 0;
    const l = lineFor(name, c.category ?? 'wire', 'FT');
    l.aiQty += ft;
    if (isNum(c.confidence)) l.conf.push(c.confidence);
    const pts = (c.route ?? []).filter((p) => isNum(p.x) && isNum(p.y));
    const page = pts.find((p) => isNum(p.page))?.page ?? c.source?.page;
    if (isNum(page)) { l.pages.add(page); sheet(page, null, true); }
    if (isNum(page) && pts.length > 1) {
      runs.push({ id: c.cable_id ?? `run-${runs.length}`, name: l.name, kind: 'wire', category: 'wire', page, pathPt: pts.filter((p) => !isNum(p.page) || p.page === page).map((p) => [clamp01(p.x!), clamp01(p.y!)]), lengthFt: ft || null, confidence: isNum(c.confidence) ? c.confidence : 0.8 });
    }
  }

  return {
    kind: 'analyze', engine: 'custom', sheets: [...sheets.values()].sort((a, b) => a.page - b.page), legend: [], items, runs, panelSchedules: [],
    lines: [...lines.values()].map((l) => ({
      symbolId: null, name: l.name, category: l.category, unit: l.unit, aiQty: l.unit === 'FT' ? Math.ceil(l.aiQty) : Math.round(l.aiQty),
      pages: [...l.pages].sort((a, b) => a - b), confidence: l.conf.length ? Math.round((l.conf.reduce((a, b) => a + b, 0) / l.conf.length) * 100) / 100 : 0.8,
    })),
    warnings: [],
  };
}

/* ------------------------------------------------------------------ talking to the API */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const headers = (): Record<string, string> => (config.ai.customApiKey ? { Authorization: `Bearer ${config.ai.customApiKey}` } : {});
const api = (path: string, init: RequestInit = {}, timeoutMs = 30_000) =>
  fetch(`${config.ai.customApiUrl}${path}`, { ...init, headers: { Accept: 'application/json', ...headers(), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });

/** How long to wait for the annotated PDF after the API says completed (it may legitimately never produce one). */
const ANNOTATED_PDF_WAIT_SEC = 120;

class Stop extends Error {}

/** On success: print the API's raw answer in the terminal and keep a copy in the response folder. Never fails the run. */
export async function saveRawResponse(raw: unknown, ids: { takeoffId: string; apiJobId: string }, log: FastifyBaseLogger): Promise<string | null> {
  const dir = config.ai.responseDir;
  if (!dir || dir.toLowerCase() === 'off') return null;
  try {
    const text = JSON.stringify(raw, null, 2);
    const folder = resolve(process.cwd(), dir);
    await mkdir(folder, { recursive: true });
    const file = resolve(folder, `${new Date().toISOString().replace(/[:.]/g, '-')}_${ids.takeoffId}_${ids.apiJobId}.json`);
    await writeFile(file, text);
    process.stdout.write(`\n===== Custom AI response (success) · takeoff ${ids.takeoffId} · api job ${ids.apiJobId} =====\n${text}\n===== saved to ${file} =====\n\n`);
    return file;
  } catch (e) {
    log.warn({ err: e }, 'Custom AI response could not be saved');
    return null;
  }
}

/** Runs one Custom AI analysis end to end and lands it through the normal completion path. */
async function runJob(job: { id: string; takeoff_id: string; kind: string; input: Record<string, unknown> }, log: FastifyBaseLogger) {
  const started = Date.now();
  const fail = (code: string, message: string, retryable = false) => reportFailure(job.id, { code, message, stage: 'custom AI', retryable }, log);
  if (job.kind !== 'analyze') return void (await fail('UNSUPPORTED', 'Find every copy is not available with the Custom AI.'));
  const key = job.input.pdfKey;
  if (typeof key !== 'string') return void (await fail('NO_FILE', 'The job has no drawing file.'));
  try {
    const file = await storage.get('drawings', key);
    if (!file) return void (await fail('FILE_NOT_FOUND', "Couldn't read the drawing from storage.", true));
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(await readAll(file))], { type: 'application/pdf' }), 'drawing.pdf');
    body.append('isGeneratePdf', 'true'); // the API also writes an annotated PDF (its URL comes back as annotated_pdf_url)
    await reportProgress(job.id, { stage: 'sending drawing', progress: 3 });
    const sent = await api('/api/v1/electrical/extract', { method: 'POST', body }, 300_000);
    if (!sent.ok) return void (await fail('CUSTOM_API_REJECTED', `The Custom AI refused the drawing (${sent.status}).`, sent.status >= 500));
    const jobId = String(((await sent.json()) as { job_id?: string }).job_id ?? '');
    if (!jobId) return void (await fail('CUSTOM_API_BAD_REPLY', 'The Custom AI did not return a job id.', true));

    const deadline = started + config.ai.customApiTimeoutMin * 60_000;
    for (;;) {
      if (Date.now() > deadline) return void (await fail('timeout', 'The Custom AI took too long.', false));
      await sleep(3000);
      const st = await api(`/api/v1/electrical/extract/${jobId}/status`);
      if (!st.ok) { if (st.status === 404) return void (await fail('CUSTOM_API_LOST', 'The Custom AI lost the job.', true)); continue; }
      const s = (await st.json()) as { status?: string; error_message?: string | null };
      if (s.status === 'failed') return void (await fail('CUSTOM_API_FAILED', s.error_message ?? 'The Custom AI could not read this drawing.'));
      if (s.status === 'completed') break;
      const elapsed = (Date.now() - started) / 1000;
      const p = await reportProgress(job.id, { stage: s.status === 'queued' ? 'waiting for the Custom AI' : 'reading the drawing', progress: Math.round(5 + 90 * (1 - Math.exp(-elapsed / 240))) });
      if ('ignored' in p && p.ignored) throw new Stop(); // stopped from the review screen
    }

    // The API marks the job "completed" first and writes the annotated PDF (and its URL) a few seconds to a minute later,
    // so the first read of the result can come back with annotated_pdf_url still empty. Give it time before settling.
    let raw: ApiExtraction & { annotated_pdf_url?: string | null } = {};
    for (let waited = 0; ; waited += 3) {
      const res = await api(`/api/v1/electrical/extract/${jobId}/result`, {}, 120_000);
      if (!res.ok) return void (await fail('CUSTOM_API_RESULT', `The Custom AI result could not be read (${res.status}).`, true));
      raw = (await res.json()) as typeof raw;
      if (raw.annotated_pdf_url || waited >= ANNOTATED_PDF_WAIT_SEC) break;
      await sleep(3000);
    }
    await saveRawResponse(raw, { takeoffId: job.takeoff_id, apiJobId: jobId }, log);
    const result = toAiResult(raw);
    const resultKey = `results/${job.takeoff_id}/${job.id}.json`;
    await storage.put('drawings', resultKey, Buffer.from(JSON.stringify(result)), 'application/json');
    await reportComplete(job.id, { resultKey, modelVersion: 'custom-api', ms: Date.now() - started }, log);
  } catch (e) {
    if (e instanceof Stop) return;
    log.error({ err: e, job: job.id }, 'Custom AI run failed');
    await fail('CUSTOM_API_ERROR', e instanceof Error ? e.message : 'The Custom AI could not be reached.', true);
  }
}

/** Claims Custom AI jobs from the queue and runs them against the Python API. Only started when AI_CUSTOM_API_URL is set. */
export function startCustomApiRunner(log: FastifyBaseLogger, tickMs = 2000, maxParallel = 3) {
  let active = 0, busy = false;
  const tick = async () => {
    if (busy || active >= maxParallel) return;
    busy = true;
    try {
      const r = await systemTx((c) => c.query(
        `update ai_jobs set status = 'running', locked_at = now(), attempts = attempts + 1, stage = 'custom AI'
         where id in (select id from ai_jobs where status = 'queued' and input->>'engine' = 'custom' and attempts < max_attempts
           order by created_at for update skip locked limit 1)
         returning id, takeoff_id, kind, input`));
      for (const j of r.rows) {
        active++;
        void runJob(j, log).finally(() => { active--; });
      }
    } catch (e) {
      log.error({ err: e }, 'Custom AI tick failed');
    } finally { busy = false; }
  };
  const t = setInterval(tick, tickMs);
  return () => clearInterval(t);
}
