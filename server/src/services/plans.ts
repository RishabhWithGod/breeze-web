// Drawings issued to the field. The office issues a document version or a takeoff's drawing to the crew on a job; the
// file is fixed at issue time, a newer issue of the same drawing supersedes the old one, the crew confirms they have
// seen it and leaves notes, and the office closes the notes. Same rules as the browser mock (src/api/plans.ts).
import type { FieldPlan, Job, Member, PlanNote } from '@shared/types';
import { addReview, cleanIssue, cleanNote, PlanRuleError, supersedes } from '@shared/plans';
import { randomUUID } from 'node:crypto';
import * as repo from '../db/repo';
import { bad, forbidden, notFound } from '../lib/errors';
import { fileUrl } from '../lib/storage';
import { type Ctx, hist, log, requireOffice } from './ctx';
import { presentList, presentOne } from './present';
import { storePhotos, type StoredPhoto } from './files';
import { myJobIds } from './rfi';
import { pushToMembers } from './push';

const rule = async <T>(fn: () => T | Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e) { if (e instanceof PlanRuleError) throw bad(e.message); throw e; }
};
const out = (ctx: Ctx, p: FieldPlan) => presentOne(ctx, 'fieldPlans', p);

async function visible(ctx: Ctx, plans: FieldPlan[]) {
  if (!ctx.field) return plans;
  const ids = await myJobIds(ctx);
  return plans.filter((p) => ids.has(p.jobId) && p.status !== 'Withdrawn');
}
async function load(ctx: Ctx, id: string, lock = false) {
  const p = await repo.get<FieldPlan>(ctx.c, 'fieldPlans', id, { lock });
  if (!(await visible(ctx, [p])).length) throw notFound('Plan');
  return p;
}

/** The crew on a job: its crew list, its team, and whoever has tasks on it. */
async function crewOf(ctx: Ctx, job: Job) {
  const members = await repo.list<Member>(ctx.c, 'members');
  const onTasks = new Set<string>((await ctx.c.query('select assignee_id, foreman_id from tasks where job_id = $1', [job.id])).rows.flatMap((r) => [r.assignee_id, r.foreman_id]).filter(Boolean));
  return members.filter((m) => job.memberIds.includes(m.id) || (job.teamId && m.teamId === job.teamId) || onTasks.has(m.id)).map((m) => m.id);
}

export const fieldPlans = {
  list: async (ctx: Ctx) => presentList(ctx, 'fieldPlans', await visible(ctx, await repo.list<FieldPlan>(ctx.c, 'fieldPlans'))),

  async issue(ctx: Ctx, data: unknown) {
    requireOffice(ctx);
    const d = await rule(() => cleanIssue(data));
    const job = await repo.get<Job>(ctx.c, 'jobs', d.jobId);
    let file: { storage_key: string; file_name: string; content_type: string } | undefined;
    let version = d.documentVersion;
    if (d.documentId) {
      const doc = (await ctx.c.query('select current_version, job_id, project_id from documents where id = $1', [d.documentId])).rows[0];
      if (!doc) throw notFound('Document');
      if (doc.job_id && doc.job_id !== job.id) throw bad('That document belongs to a different job');
      if (doc.project_id && doc.project_id !== job.projectId) throw bad('That document belongs to a different project');
      version = version ?? doc.current_version;
      file = (await ctx.c.query('select storage_key, file_name, content_type from document_versions where document_id = $1 and version = $2', [d.documentId, version])).rows[0];
      if (!file) throw notFound('Version');
    } else {
      const t = (await ctx.c.query('select storage_key, file_name, project_id from takeoffs where id = $1', [d.takeoffId])).rows[0];
      if (!t) throw notFound('Takeoff');
      if (!t.storage_key) throw bad('That takeoff has no drawing file');
      if (t.project_id && job.projectId && t.project_id !== job.projectId) throw bad('That takeoff belongs to a different project');
      file = { storage_key: t.storage_key, file_name: t.file_name, content_type: 'application/pdf' };
    }
    const current = await repo.list<FieldPlan>(ctx.c, 'fieldPlans', 'job_id = $1 and status = $2', [job.id, 'Current']);
    const id = randomUUID();
    const r = await ctx.c.query(
      `insert into field_plans (id, company_id, job_id, source, document_id, document_version, takeoff_id, storage_key, file_name, content_type, title, revision, note, issued_by, history)
       values ($1, my_company(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) returning id`,
      [id, job.id, d.documentId ? 'document' : 'takeoff', d.documentId, d.documentId ? version : null, d.takeoffId, file!.storage_key, file!.file_name, file!.content_type,
        d.title, d.revision, d.note, ctx.actor, JSON.stringify([hist(ctx, `Issued${d.revision ? ` revision ${d.revision}` : ''}`)])],
    );
    for (const old of supersedes(current, d)) {
      old.status = 'Superseded'; old.supersededBy = r.rows[0].id;
      old.history = [...old.history, hist(ctx, `Replaced by ${d.revision || 'a newer issue'}`)];
      await ctx.c.query('update field_plans set status = $2, superseded_by = $3, history = $4 where id = $1', [old.id, old.status, old.supersededBy, JSON.stringify(old.history)]);
    }
    const p = await repo.get<FieldPlan>(ctx.c, 'fieldPlans', id);
    await log(ctx, `Issued ${p.title}${p.revision ? ` rev ${p.revision}` : ''} to the crew on ${job.number} ${job.name}`, { type: 'job', id: job.id });
    await pushToMembers(ctx, (await crewOf(ctx, job)).filter((m) => m !== ctx.member.id), 'New drawing for your job',
      `${p.title}${p.revision ? ` rev ${p.revision}` : ''} on ${job.number} ${job.name}`, { url: '/plans', planId: p.id, jobId: job.id });
    return out(ctx, p);
  },

  async withdraw(ctx: Ctx, id: string) {
    requireOffice(ctx);
    const p = await load(ctx, id, true);
    if (p.status !== 'Current') throw bad('Only the current drawing can be withdrawn');
    p.status = 'Withdrawn';
    p.history = [...p.history, hist(ctx, 'Withdrawn from the field')];
    await ctx.c.query('update field_plans set status = $2, history = $3 where id = $1', [p.id, p.status, JSON.stringify(p.history)]);
    return out(ctx, p);
  },

  /** A short-lived link to the issued file (the exact version issued, not the document's latest). */
  async link(ctx: Ctx, id: string) {
    const p = await load(ctx, id);
    const r = (await ctx.c.query('select storage_key, file_name, content_type from field_plans where id = $1', [p.id])).rows[0];
    const inline = r.content_type === 'application/pdf' || String(r.content_type).startsWith('image/');
    return { url: fileUrl('drawings', r.storage_key, 3600, inline ? undefined : r.file_name), fileName: r.file_name as string, contentType: r.content_type as string };
  },

  async review(ctx: Ctx, id: string) {
    const p = await load(ctx, id, true);
    const reviews = await rule(() => addReview(p, { memberId: ctx.member.id, name: ctx.member.name, at: new Date().toISOString() }));
    if (reviews !== p.reviews) await ctx.c.query('update field_plans set reviews = $2 where id = $1', [p.id, JSON.stringify(reviews)]);
    return out(ctx, { ...p, reviews });
  },

  async addNote(ctx: Ctx, id: string, raw: unknown) {
    const p = await load(ctx, id, true);
    const d = await rule(() => cleanNote(raw));
    const photos = await storePhotos(ctx, (raw as { photos?: StoredPhoto[] } | null)?.photos, [], 'photos');
    const n = { ...d, id: randomUUID(), photos, by: ctx.actor, byId: ctx.member.id, at: new Date().toISOString(), done: false };
    const notes = [n as unknown as PlanNote, ...p.notes];
    await ctx.c.query('update field_plans set notes = $2 where id = $1', [p.id, JSON.stringify(notes)]);
    await log(ctx, `Note on ${p.title}${d.page ? ` p${d.page}` : ''}: ${d.text.slice(0, 80)}`, { type: 'job', id: p.jobId });
    return out(ctx, { ...p, notes });
  },

  async noteDone(ctx: Ctx, id: string, noteId: string, done: boolean) {
    if (ctx.field) throw forbidden('The office closes notes on drawings');
    const p = await load(ctx, id, true);
    const n = p.notes.find((x) => x.id === noteId);
    if (!n) throw notFound('Note');
    const notes = p.notes.map((x) => (x.id !== noteId ? x : done ? { ...x, done: true, doneBy: ctx.actor, doneAt: new Date().toISOString() } : { ...x, done: false, doneBy: undefined, doneAt: undefined }));
    await ctx.c.query('update field_plans set notes = $2 where id = $1', [p.id, JSON.stringify(notes)]);
    return out(ctx, { ...p, notes });
  },
};
