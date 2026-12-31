// Learning from signed-off takeoffs. When an estimator signs off a takeoff, its final counts are a hand-checked answer
// for that drawing set. This turns them into (1) answer keys the AI accuracy harness scores against
// (`python -m breeze_ai.cli score result.json key.json`) and (2) a record of where the AI has been wrong before, so
// new lines of a kind it has missed get a "check this" note. Pure functions over saved takeoffs; nothing is sent anywhere.
import type { Takeoff } from './types';

/** Same shape as services/ai/breeze_ai/accuracy.py reads. */
export interface AnswerKey { name: string; note: string; counts: Record<string, number>; perSheet?: Record<string, Record<string, number>> }

const kindOf = (d: { kind?: string; name: string }) => d.kind || 'other';
const signedOff = (t: Takeoff) => t.status === 'Approved';

/** The signed-off counts of one takeoff, by item kind. Removed lines count as zero; added lines count. */
export function answerKey(t: Takeoff): AnswerKey {
  if (!signedOff(t)) throw new Error('Sign off the takeoff first: only checked counts make an answer key.');
  const counts: Record<string, number> = {};
  for (const d of t.detections) {
    if (d.unit !== 'EA') continue; // lengths are measured, not counted; the harness scores counts
    const k = kindOf(d);
    counts[k] = (counts[k] ?? 0) + (d.status === 'rejected' ? 0 : Math.round(d.qty));
  }
  return { name: t.fileName, note: `signed off ${t.approvedAt?.slice(0, 10) ?? ''}`.trim(), counts };
}

export interface KindRecord { kind: string; takeoffs: number; ai: number; final: number; /** mean |ai - final| / final over takeoffs */ meanError: number }

/** How far the AI's counts were from the signed-off counts, by kind, over every signed-off takeoff that had AI lines. */
export function aiRecord(takeoffs: Takeoff[]): KindRecord[] {
  const by = new Map<string, { n: number; ai: number; fin: number; err: number }>();
  for (const t of takeoffs.filter(signedOff)) {
    const per = new Map<string, { ai: number; fin: number }>();
    for (const d of t.detections) {
      if (d.unit !== 'EA') continue;
      const r = per.get(kindOf(d)) ?? { ai: 0, fin: 0 };
      r.ai += d.aiQty || 0;
      r.fin += d.status === 'rejected' ? 0 : d.qty;
      per.set(kindOf(d), r);
    }
    if (![...per.values()].some((r) => r.ai > 0)) continue; // a hand-only takeoff says nothing about the AI
    for (const [k, r] of per) {
      const s = by.get(k) ?? { n: 0, ai: 0, fin: 0, err: 0 };
      s.n++; s.ai += r.ai; s.fin += r.fin; s.err += Math.abs(r.ai - r.fin) / Math.max(1, r.fin);
      by.set(k, s);
    }
  }
  return [...by.entries()].map(([kind, s]) => ({ kind, takeoffs: s.n, ai: s.ai, final: s.fin, meanError: Math.round((s.err / s.n) * 1000) / 1000 }))
    .sort((a, b) => b.meanError - a.meanError || a.kind.localeCompare(b.kind));
}

/** Kinds the AI has been more than `over` off on before: their new lines deserve a second look whatever the confidence. */
export function checkKinds(record: KindRecord[], over = 0.1): Map<string, KindRecord> {
  return new Map(record.filter((r) => r.meanError > over && r.kind !== 'other').map((r) => [r.kind, r]));
}
