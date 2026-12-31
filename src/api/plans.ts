// Drawings issued to the field, shared by the web app, the phone apps and the API: what an issue needs, which earlier
// issue it replaces, who has confirmed they have seen it, and the notes the crew leaves on it.
import type { FieldPlan, PlanNote, PlanReview } from './types';

export class PlanRuleError extends Error {}
const bad = (m: string): never => { throw new PlanRuleError(m); };
const str = (v: unknown, max = 4000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export interface PlanIssue { jobId: string; documentId: string | null; documentVersion: number | null; takeoffId: string | null; title: string; revision: string; note: string }

/** An issue names the job, one source (a document or a takeoff's drawing) and a title. */
export function cleanIssue(raw: unknown): PlanIssue {
  if (!raw || typeof raw !== 'object') bad('Bad plan');
  const x = raw as Record<string, unknown>;
  const jobId = str(x.jobId, 100), documentId = str(x.documentId, 100) || null, takeoffId = str(x.takeoffId, 100) || null;
  if (!jobId) bad('Pick the job');
  if (!documentId === !takeoffId) bad('Pick one drawing to issue');
  const title = str(x.title, 160);
  if (!title) bad('Give the drawing a title the crew will recognize');
  const v = x.documentVersion === null || x.documentVersion === undefined || x.documentVersion === '' ? null : Math.round(Number(x.documentVersion));
  if (v !== null && (!Number.isFinite(v) || v < 1)) bad('That version does not exist');
  return { jobId, documentId, documentVersion: documentId ? v : null, takeoffId, title, revision: str(x.revision, 30), note: str(x.note, 1000) };
}

/** The current issues a new one replaces: the same drawing (same document or takeoff, or the same title) on the same job. */
export function supersedes(plans: FieldPlan[], issue: Pick<PlanIssue, 'jobId' | 'documentId' | 'takeoffId' | 'title'>): FieldPlan[] {
  const t = issue.title.toLowerCase();
  return plans.filter((p) => p.jobId === issue.jobId && p.status === 'Current'
    && ((issue.documentId && p.documentId === issue.documentId) || (issue.takeoffId && p.takeoffId === issue.takeoffId) || p.title.toLowerCase() === t));
}

/** A person confirms they've seen this issue. Saying it twice changes nothing. */
export function addReview(p: Pick<FieldPlan, 'reviews' | 'status'>, r: PlanReview): PlanReview[] {
  if (p.status !== 'Current') bad('This drawing has been replaced. Open the current one.');
  return p.reviews.some((x) => x.memberId === r.memberId) ? p.reviews : [...p.reviews, r];
}

export function cleanNote(raw: unknown): Pick<PlanNote, 'page' | 'text'> {
  const x = (raw ?? {}) as Record<string, unknown>;
  const text = str(x.text, 2000);
  if (text.length < 3) bad('Type the note');
  const page = x.page === null || x.page === undefined || x.page === '' ? null : Math.round(Number(x.page));
  if (page !== null && (!Number.isFinite(page) || page < 1 || page > 2000)) bad('Page must be a number on the drawing');
  return { page, text };
}

/** Plans a person on the crew still has to look at: current issues on their jobs they haven't confirmed. */
export function toReview(plans: FieldPlan[], memberId: string, jobIds: Set<string>) {
  return plans.filter((p) => p.status === 'Current' && jobIds.has(p.jobId) && !p.reviews.some((r) => r.memberId === memberId));
}

/** Newest first, current before replaced. */
export const sortPlans = (plans: FieldPlan[]) => [...plans].sort((a, b) => (a.status === 'Current' ? 0 : 1) - (b.status === 'Current' ? 0 : 1) || b.issuedAt.localeCompare(a.issuedAt));
