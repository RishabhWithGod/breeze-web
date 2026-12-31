// The AI takeoff queue. Node creates ai_jobs rows; the Python service (services/ai) claims them straight from Postgres
// and reports back through the signed internal API (routes/internal.ts), which lands here.
import type { Commodity, Detection, DetectionCategory, Measure, Takeoff } from '@shared/types';
import { absorbHandMarks, carryHandMarks } from '@shared/reviewMarks';
import { pool, withCompany, type Db } from '../db/pool';
import { readAll, storage } from '../lib/storage';
import { bad, notFound } from '../lib/errors';
import { config } from '../config';
import * as repo from '../db/repo';
import { matchToPriceList, type MatchedDetection } from './match';
import { opsAlert } from '../lib/opsAlert';
import type { FastifyBaseLogger } from 'fastify';

export type AiKind = 'analyze' | 'find_similar';
export interface AiJob {
  id: string; company_id: string; takeoff_id: string; kind: AiKind; status: string; input: Record<string, unknown>;
  progress: number; stage: string | null; result_key: string | null; attempts: number; max_attempts: number; applied_at: Date | null;
}

export const pdfKey = (companyId: string, takeoffId: string) => `${companyId}/takeoffs/${takeoffId}.pdf`;

export async function enqueue(c: Db, takeoffId: string, kind: AiKind, input: Record<string, unknown>, status: 'queued' | 'waiting_file' = 'queued') {
  const r = await c.query(`insert into ai_jobs (company_id, takeoff_id, kind, status, input) values (my_company(), $1, $2, $3, $4) returning id`,
    [takeoffId, kind, status, JSON.stringify({ bucket: config.storage.bucketDrawings, ...input })]);
  return r.rows[0].id as string;
}

/** The drawing finished uploading: let waiting jobs run. */
export const releaseWaiting = (c: Db, takeoffId: string) =>
  c.query(`update ai_jobs set status = 'queued' where takeoff_id = $1 and status = 'waiting_file'`, [takeoffId]);

export const cancelJobs = (c: Db, takeoffId: string) =>
  c.query(`update ai_jobs set status = 'canceled' where takeoff_id = $1 and status in ('waiting_file','queued','running')`, [takeoffId]);

async function jobRow(id: string): Promise<AiJob> {
  const r = await pool.query('select * from ai_jobs where id::text = $1', [id]);
  if (!r.rows[0]) throw notFound('AI job');
  return r.rows[0] as AiJob;
}

/* ------------------------------------------------------------------ reports from the worker */
export async function reportProgress(id: string, body: { stage?: string; progress?: number }) {
  const job = await jobRow(id);
  if (['done', 'failed', 'canceled'].includes(job.status)) return { ok: true, ignored: true };
  const p = Math.max(0, Math.min(99, Math.round(Number(body.progress ?? job.progress))));
  await withCompany(job.company_id, async (c) => {
    await c.query(`update ai_jobs set progress = $2, stage = $3, status = 'running', locked_at = now() where id = $1`, [id, p, body.stage ?? job.stage]);
    if (job.kind === 'analyze') await c.query(`update takeoffs set progress = greatest(progress, $2) where id = $1 and status = 'Analyzing'`, [job.takeoff_id, p]);
  });
  return { ok: true };
}

export async function reportFailure(id: string, body: { code?: string; message?: string; stage?: string; retryable?: boolean }, log?: FastifyBaseLogger) {
  const job = await jobRow(id);
  if (['done', 'canceled'].includes(job.status)) return { ok: true, ignored: true };
  const retry = !!body.retryable && job.attempts < job.max_attempts;
  await withCompany(job.company_id, async (c) => {
    await c.query(`update ai_jobs set status = $2, error = $3, locked_at = null where id = $1`,
      [id, retry ? 'queued' : 'failed', JSON.stringify({ code: body.code ?? 'error', message: body.message ?? '', stage: body.stage ?? job.stage })]);
    if (!retry) {
      const shown = userMessage(body);
      if (job.kind === 'analyze') {
        // A re-run that fails keeps the lines from the run before it on the review; a first run waits for a restart.
        const t = (await c.query(`update takeoffs set status = case when jsonb_array_length(detections) > 0 then 'Ready for review' else 'Uploaded' end,
            progress = case when jsonb_array_length(detections) > 0 then 100 else 0 end
          where id = $1 and status = 'Analyzing' returning file_name`, [job.takeoff_id])).rows[0];
        if (t) await c.query(`insert into activity (company_id, by, text, entity_type, entity_id) values (my_company(), 'Breeze AI', $1, 'takeoff', $2)`,
          [`AI takeoff couldn't read ${t.file_name}${shown ? `: ${shown}` : ''}. Click Restart AI, or measure it on the PDF.`, job.takeoff_id]);
      } else {
        const t = (await c.query(`select file_name from takeoffs where id = $1`, [job.takeoff_id])).rows[0];
        if (t) await c.query(`insert into activity (company_id, by, text, entity_type, entity_id) values (my_company(), 'Breeze AI', $1, 'takeoff', $2)`,
          [`Find every copy didn't finish on ${t.file_name}${shown ? `: ${shown}` : ''}. Try again with a tighter box.`, job.takeoff_id]);
      }
    }
  });
  if (!retry) void opsAlert('AI takeoff failed', `Job ${id} (${job.kind}) on takeoff ${job.takeoff_id} failed after ${job.attempts} attempt(s).\n${body.code ?? 'error'}: ${body.message ?? ''}`, log ?? undefined);
  log?.warn({ job: id, retry, ...body }, 'AI job failed');
  return { ok: true, retry };
}

/** Only the AI service's own plain-language input errors reach the user; anything internal (a stack
 * trace, a vendor name) is replaced by nothing and goes to the operator's alert email instead. */
const USER_CODES = new Set(['PDF_EMPTY', 'BAD_PAGE', 'EMPTY_SELECTION', 'SELECTION_TOO_SMALL', 'PDF_UNREADABLE', 'PAGE_TOO_LARGE']);
export function userMessage(body: { code?: string; message?: string }): string {
  const m = (body.message ?? '').trim();
  if (!m || !USER_CODES.has(String(body.code)) || /claude|anthropic|openai|chatgpt|gpt-?\d|gemini/i.test(m)) return '';
  return m.replace(/[.\s]+$/, '').slice(0, 200);
}

export interface AiResult {
  kind?: string; sheets?: unknown[]; legend?: unknown[]; items?: AiItem[]; runs?: AiRun[]; panelSchedules?: unknown[];
  /** Already rolled up by the Python service, one per review line (contracts/ai-analyze-result.schema.json `Line`). */
  lines?: AiLine[];
  warnings?: { code?: string; page?: number; message?: string }[];
  /** Already in the app's shape (the built-in simulator writes this). */
  detections?: Detection[];
}
interface AiItem { excluded?: string | null; id?: string; symbolId?: string | null; bboxPt?: number[]; name?: string; label?: string; category?: string; page?: number; qty?: number; unit?: string; confidence?: number; commodityId?: string | null }
interface AiLine { symbolId?: string | null; name: string; kind?: string; category?: string; unit?: string; aiQty: number; pages?: number[]; confidence?: number; excludedQty?: number; commodityHint?: string | null; fixture?: AiFixture | null }
interface AiFixture { tag?: string; description?: string; manufacturer?: string | null; model?: string | null; page?: number | null }
interface AiRun { id?: string; name?: string; label?: string; category?: string; page?: number; lengthFt?: number; confidence?: number }

/** Problems with the outside AI service. They are emailed to the operator, never shown in the app. */
const NOTICE_CODES = new Set(['AI_COST_CAP', 'AI_UNAVAILABLE']);
export function aiNotices(r: AiResult): string[] {
  return (Array.isArray(r.warnings) ? r.warnings : [])
    .filter((w) => w && NOTICE_CODES.has(String(w.code)) && typeof w.message === 'string')
    .map((w) => w.message!.slice(0, 500));
}

/** Plain-language notes for the review screen when the drawing was hard to read, so a reviewer knows
 * to double-check rather than trust a short list. Written here (not the engine's own wording) so they stay friendly. */
const SCANNED = new Set(['SCANNED_SHEET', 'SCANNED_SHEET_OCR', 'TEXT_READ_BY_OCR']);
export function readNotes(r: AiResult): string[] {
  const ws = (Array.isArray(r.warnings) ? r.warnings : []).filter((w) => w && typeof w.code === 'string');
  const out: string[] = [];
  const scanned = [...new Set(ws.filter((w) => SCANNED.has(String(w.code))).map((w) => w.page).filter((p): p is number => typeof p === 'number'))].sort((a, b) => a - b);
  if (scanned.length || ws.some((w) => SCANNED.has(String(w.code)))) {
    const where = scanned.length ? `${scanned.length === 1 ? 'Sheet' : 'Sheets'} ${scanned.slice(0, 8).join(', ')}${scanned.length > 8 ? ' and more' : ''}` : 'Some sheets';
    out.push(`${where} looked scanned, so the AI read ${scanned.length === 1 ? 'it' : 'them'} from a picture of the page. Please double-check the counts there.`);
  }
  if (ws.some((w) => w.code === 'NO_LEGEND'))
    out.push('No symbol legend was found on this drawing, so the AI could only count the symbols it recognized on its own and may have missed items. Use Find every copy or Add missed item for anything not listed.');
  if (ws.some((w) => w.code === 'SECOND_LOOK_FAILED'))
    out.push('Some unsure items could not be double-checked. Please look at the lower-confidence lines closely.');
  return out;
}

const COLORS = ['#2563eb', '#16a34a', '#f59e0b', '#dc2626', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#475569'];
const CATS: DetectionCategory[] = ['Conduit & Fittings', 'Wire', 'Devices', 'Equipment', 'Grounding', 'Other'];
function category(s?: string): DetectionCategory {
  if (!s) return 'Other';
  const hit = CATS.find((c) => c.toLowerCase() === s.toLowerCase());
  if (hit) return hit;
  if (/conduit|fitting|emt|pvc|raceway/i.test(s)) return 'Conduit & Fittings';
  if (/wire|conductor|cable|thhn|feeder|homerun/i.test(s)) return 'Wire';
  if (/device|receptacle|switch|light|fixture|luminaire|outlet/i.test(s)) return 'Devices';
  if (/panel|equipment|transformer|breaker|disconnect|switchgear/i.test(s)) return 'Equipment';
  if (/ground/i.test(s)) return 'Grounding';
  return 'Other';
}

/** How an AI line and its items find each other: the Python service groups items into lines by symbol and name. */
export const aiKey = (symbolId: string | null | undefined, name: string) => `${symbolId ?? ''}|${name}`;

/** Below this the AI's own review band is "possible": the line starts rejected so it doesn't count unless someone approves it. */
export const HIDE_BELOW = 0.6;

/** The fixture schedule's row for a light line, trimmed. Fields the drawings don't give stay out, so the app says so. */
function fixtureOf(f: AiFixture): NonNullable<Detection['fixture']> {
  const t = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
  return { tag: t(f.tag, 12) ?? '', description: t(f.description, 120), manufacturer: t(f.manufacturer, 60), model: t(f.model, 80), page: typeof f.page === 'number' ? f.page : undefined };
}

/** Turn an AI result into review lines: the service's own `lines` when present, else roll up marks and runs. */
export function toDetections(r: AiResult): Detection[] {
  if (Array.isArray(r.detections)) return r.detections;
  if (Array.isArray(r.lines)) {
    return r.lines.map((l, i): Detection => {
      const qty = Math.max(0, Math.round(l.aiQty));
      const confidence = typeof l.confidence === 'number' ? l.confidence : 0.8;
      return {
        id: crypto.randomUUID(), name: l.name, category: category(l.category ?? l.kind ?? l.name), qty, aiQty: qty, unit: l.unit ?? 'EA',
        confidence, pages: [...(l.pages ?? [])].sort((a, b) => a - b), status: confidence < HIDE_BELOW ? 'rejected' : 'pending', commodityId: null,
        color: COLORS[i % COLORS.length],
        aiKey: aiKey(l.symbolId, l.name), ...(l.kind ? { kind: l.kind } : {}), ...(l.commodityHint ? { commodityHint: l.commodityHint } : {}),
        ...(l.fixture?.tag ? { fixture: fixtureOf(l.fixture) } : {}),
      } as Detection;
    });
  }
  const groups = new Map<string, Detection & { _conf: number[] }>();
  const add = (name: string, cat: string | undefined, unit: string, qty: number, page: number | undefined, conf: number | undefined, commodityId: string | null) => {
    const key = `${name}|${unit}`;
    let g = groups.get(key);
    if (!g) {
      g = { id: crypto.randomUUID(), name, category: category(cat ?? name), qty: 0, aiQty: 0, unit, confidence: 0, pages: [], status: 'pending', commodityId, color: COLORS[groups.size % COLORS.length], _conf: [] };
      groups.set(key, g);
    }
    g.qty += qty;
    if (page && !g.pages.includes(page)) g.pages.push(page);
    if (typeof conf === 'number') g._conf.push(conf);
  };
  // Excluded items (demo or enlarged plans, counted by tag...) are shown greyed in the viewer, never totalled.
  for (const i of (r.items ?? []).filter((x) => !x.excluded)) add(i.name ?? i.label ?? 'Item', i.category, i.unit ?? 'EA', i.qty ?? 1, i.page, i.confidence, i.commodityId ?? null);
  // A run with no lengthFt means the service couldn't reliably measure it (unroutable/undimensioned) — skip it
  // rather than reporting a false "0 FT", which would read as "measured and found nothing".
  for (const run of r.runs ?? []) if (typeof run.lengthFt === 'number') add(run.name ?? run.label ?? 'Run', run.category ?? 'Wire', 'FT', run.lengthFt, run.page, run.confidence, null);
  return [...groups.values()].map(({ _conf, ...d }) => {
    const qty = d.unit === 'FT' ? Math.ceil(d.qty) : Math.round(d.qty);
    return { ...d, qty, aiQty: qty, pages: d.pages.sort((a, b) => a - b), confidence: _conf.length ? Math.round((_conf.reduce((a, b) => a + b, 0) / _conf.length) * 100) / 100 : 0.8 };
  });
}

const handPages = (ms: Measure[] | null | undefined, detId: string) => (ms ?? []).filter((m) => m.review && m.detectionId === detId).flatMap((m) => m.marks.map((k) => k.page));

/** Where the AI boxed each copy of a line, so hand marks it now finds itself stop adding to the count. */
function boxesFor(r: AiResult, d: Pick<Detection, 'name' | 'aiKey'>) {
  return (r.items ?? []).filter((i) => !i.excluded && typeof i.page === 'number' && Array.isArray(i.bboxPt) && i.bboxPt.length === 4
    && ((d.aiKey && aiKey(i.symbolId, i.name ?? i.label ?? '') === d.aiKey) || (i.name ?? i.label) === d.name))
    .map((i) => ({ page: i.page as number, box: i.bboxPt as [number, number, number, number] }));
}

/**
 * Hand marks from the review (src/api/reviewMarks.ts) after the AI changed the lines: they move to the new line of the
 * same name, and the ones the AI now finds itself stop adding to the count, so nothing is counted twice.
 */
function keepHandMarks(t: Pick<Takeoff, 'detections' | 'measures'>, previous: Detection[], r: AiResult, only?: string[]) {
  if (!(t.measures ?? []).some((m) => m.review)) return false;
  const tk = t as Takeoff;
  carryHandMarks(tk, previous, () => crypto.randomUUID());
  for (const d of tk.detections) if (!only || only.includes(d.id)) absorbHandMarks(tk, d.id, boxesFor(r, d));
  return true;
}

export async function reportComplete(id: string, body: { resultKey?: string; modelVersion?: string; ms?: number }, log?: FastifyBaseLogger) {
  const job = await jobRow(id);
  if (job.applied_at) return { ok: true, alreadyApplied: true };
  if (job.status === 'canceled') return { ok: true, ignored: true };
  const key = body.resultKey ?? job.result_key;
  if (!key) throw bad('resultKey is required');
  const file = await storage.get('drawings', key);
  if (!file) throw bad(`Result file ${key} not found`);
  let result: AiResult;
  try { result = JSON.parse((await readAll(file)).toString('utf8')) as AiResult; } catch { throw bad('Result file is not valid JSON'); }
  const detections = toDetections(result);

  await withCompany(job.company_id, async (c) => {
    const locked = (await c.query('select applied_at from ai_jobs where id = $1 for update', [id])).rows[0];
    if (locked.applied_at) return;
    await c.query(`insert into takeoff_results (job_id, company_id, takeoff_id, kind, sheets, legend, items, runs, panel_schedules, raw_key, model_version)
      values ($1, my_company(), $2, $3, $4, $5, $6, $7, $8, $9, $10) on conflict (job_id) do nothing`,
      [id, job.takeoff_id, job.kind, JSON.stringify(result.sheets ?? []), JSON.stringify(result.legend ?? []), JSON.stringify(result.items ?? []),
        JSON.stringify(result.runs ?? []), JSON.stringify(result.panelSchedules ?? []), key, body.modelVersion ?? null]);
    const t = (await c.query('select file_name, status, detections, measures from takeoffs where id = $1 for update', [job.takeoff_id])).rows[0];
    if (t && t.status !== 'Approved') {
      const priceList = await repo.list<Commodity>(c, 'commodities');
      const old = t.detections as MatchedDetection[];
      if (job.kind === 'analyze') {
        // Keep anything a person already measured by hand; replace the AI's own lines, matched to the price list.
        const manual = old.filter((d) => d.aiQty === 0);
        const fresh = matchToPriceList(detections, priceList, old);
        const notices = aiNotices(result);
        if (notices.length) void opsAlert(notices.some((n) => /credit/i.test(n)) ? 'AI service out of credit' : 'AI service problem',
          `Takeoff "${t.file_name}" (job ${id}):\n${notices.join('\n')}`, log ?? undefined);
        // The history keeps what each AI run found, so later edits can be traced back to it (the raw result stays in storage).
        const ev = { at: new Date().toISOString(), by: 'Breeze AI', kind: 'ai', text: `AI read the drawing: ${fresh.length} line${fresh.length === 1 ? '' : 's'}, ${(result.panelSchedules ?? []).length} panel schedule${(result.panelSchedules ?? []).length === 1 ? '' : 's'}`,
          after: { job: id, model: body.modelVersion ?? null, lines: fresh.map((d) => ({ name: d.name, aiQty: d.aiQty, unit: d.unit, confidence: d.confidence })) } };
        const next = { detections: [...fresh, ...manual] as Detection[], measures: (t.measures ?? []) as Measure[] };
        if (keepHandMarks(next, old, result)) await c.query('update takeoffs set measures = $2 where id = $1', [job.takeoff_id, JSON.stringify(next.measures)]);
        await c.query(`update takeoffs set detections = $2, ai_notices = $3, status = 'Ready for review', progress = 100, history = coalesce(history, '[]'::jsonb) || $4::jsonb where id = $1`,
          [job.takeoff_id, JSON.stringify(next.detections), JSON.stringify(readNotes(result)), JSON.stringify([ev])]);
        await c.query(`insert into activity (company_id, by, text, entity_type, entity_id) values (my_company(), 'Breeze AI', $1, 'takeoff', $2)`,
          [`AI takeoff finished on ${t.file_name} (${detections.length} items)`, job.takeoff_id]);
      } else {
        const merged = [...(t.detections as Detection[])];
        const touched: string[] = [];
        for (const d of detections) {
          const ex = merged.find((m) => m.name === d.name && m.unit === d.unit);
          // a find covers every counted sheet, so its count replaces the line's AI count (running it twice must not double it);
          // anything a person added by hand on top stays
          if (ex) { ex.qty = Math.max(0, ex.qty - ex.aiQty) + d.aiQty; ex.aiQty = d.aiQty; ex.pages = [...new Set([...d.pages, ...handPages(t.measures, ex.id)])].sort((a, b) => a - b); ex.status = 'pending'; touched.push(ex.id); }
          else merged.push(d);
        }
        // A symbol boxed in the review and then found everywhere: the boxed example is one of the copies found.
        const next = { detections: merged, measures: (t.measures ?? []) as Measure[] };
        if (keepHandMarks(next, merged, result, touched)) await c.query('update takeoffs set measures = $2 where id = $1', [job.takeoff_id, JSON.stringify(next.measures)]);
        const ev = { at: new Date().toISOString(), by: 'Breeze AI', kind: 'ai', text: `Find every copy: ${detections.map((d) => `${d.aiQty} × ${d.name}`).join(', ') || 'nothing new'}`, after: { job: id } };
        await c.query(`update takeoffs set detections = $2, history = coalesce(history, '[]'::jsonb) || $3::jsonb where id = $1`, [job.takeoff_id, JSON.stringify(matchToPriceList(merged, priceList)), JSON.stringify([ev])]);
      }
    }
    await c.query(`update ai_jobs set status = 'done', progress = 100, result_key = $2, model_version = $3, ms = $4, applied_at = now(), locked_at = null where id = $1`,
      [id, key, body.modelVersion ?? null, body.ms ?? null]);
  });
  log?.info({ job: id, items: detections.length }, 'AI job applied');
  return { ok: true, items: detections.length };
}

/** Put jobs whose worker went quiet back in the queue (or fail them after max attempts). */
export async function requeueStale() {
  const r = await pool.query(`select id, attempts, max_attempts from ai_jobs where status = 'running' and locked_at < now() - make_interval(mins => $1)`, [config.ai.staleAfterMin]);
  for (const j of r.rows) {
    if (j.attempts >= j.max_attempts) await reportFailure(j.id, { code: 'timeout', message: 'The AI service stopped responding', retryable: false });
    else await pool.query(`update ai_jobs set status = 'queued', locked_at = null where id = $1 and status = 'running'`, [j.id]);
  }
  return r.rowCount ?? 0;
}
