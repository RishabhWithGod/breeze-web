// Stand-in for the Python AI service while it's being built (AI_SIMULATOR=true). It claims jobs the same way the
// real worker does, reports progress, writes a result file and completes through the same code path, so the whole
// upload -> analyze -> review flow works end to end. Results are the sample detections the browser demo uses.
import type { FastifyBaseLogger } from 'fastify';
import type { Detection } from '@shared/types';
import { canaanDetections } from '@shared/seed';
import { systemTx } from '../db/pool';
import { storage } from '../lib/storage';
import { config } from '../config';
import { reportComplete, reportProgress } from './jobs';

const MS_PER_PAGE = 180, MIN_MS = 6000;

/** Same as the browser mock: sample set scaled by drawing size, stable per file name. */
function generateDetections(fileName: string, pages: number): Detection[] {
  const all = canaanDetections('pending').map((d) => ({ ...d, id: crypto.randomUUID() }));
  if (/canaan/i.test(fileName)) return all;
  let seed = [...fileName].reduce((a, c) => a + c.charCodeAt(0), 0);
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const scale = Math.max(0.2, Math.min(2.5, pages / 40));
  return all.filter(() => rnd() > 0.25).map((d) => {
    const q = Math.max(1, Math.round(d.qty * scale * (0.7 + rnd() * 0.6)));
    return { ...d, qty: q, aiQty: q, confidence: Math.min(0.99, Math.max(0.55, d.confidence - 0.1 + rnd() * 0.2)) };
  });
}

interface Running { id: string; takeoffId: string; kind: string; fileName: string; pages: number; startedAt: number; input: Record<string, unknown> }

export function startSimulator(log: FastifyBaseLogger, tickMs = 1000) {
  const running = new Map<string, Running>();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      // Claim like the Python worker. Jobs still waiting for a file run too, so a takeoff without a PDF still finishes.
      // takeoffs is company-scoped, so the cross-company claim runs as a system transaction.
      const r = await systemTx((c) => c.query(
        `update ai_jobs j set status = 'running', locked_at = now(), attempts = attempts + 1, stage = 'simulator'
         from takeoffs t where t.id = j.takeoff_id and j.id in (
           select id from ai_jobs where (status = 'queued' or (status = 'waiting_file' and created_at < now() - interval '3 seconds'))
             and ($1::boolean is false or input->>'engine' is distinct from 'custom')
           order by created_at for update skip locked limit 5)
         returning j.id, j.takeoff_id, j.kind, j.input, t.file_name, t.pages`, [!!config.ai.customApiUrl]));
      for (const j of r.rows) running.set(j.id, { id: j.id, takeoffId: j.takeoff_id, kind: j.kind, input: j.input, fileName: j.file_name, pages: j.pages, startedAt: Date.now() });
      for (const j of running.values()) {
        const total = j.kind === 'analyze' ? Math.max(MIN_MS, j.pages * MS_PER_PAGE) : 2000;
        const p = Math.min(100, Math.round(((Date.now() - j.startedAt) / total) * 100));
        if (p < 100) {
          const r = await reportProgress(j.id, { stage: p < 30 ? 'reading sheets' : p < 70 ? 'finding symbols' : 'measuring runs', progress: p });
          if (r.ignored) running.delete(j.id); // stopped from the review screen
          continue;
        }
        running.delete(j.id);
        const detections = j.kind === 'analyze' ? generateDetections(j.fileName, j.pages) : generateDetections(j.fileName, 4).slice(0, 1);
        const key = `results/${j.takeoffId}/${j.id}.json`;
        await storage.put('drawings', key, Buffer.from(JSON.stringify({ sheets: [], legend: [], items: [], runs: [], panelSchedules: [], detections })), 'application/json');
        await reportComplete(j.id, { resultKey: key, modelVersion: 'simulator', ms: Date.now() - j.startedAt }, log);
      }
    } catch (e) {
      log.error({ err: e }, 'AI simulator tick failed');
    } finally { busy = false; }
  };
  const t = setInterval(tick, tickMs);
  return () => clearInterval(t);
}
