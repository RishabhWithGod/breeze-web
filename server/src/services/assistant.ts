// Breezy's live answers. The AI model (assistantProvider.ts) answers a free-text question with the page the user is on
// and their open items as context. When no model is set up, or the account has no credit, it answers { available: false }
// and the web app stays in guide mode.
import { opsAlert } from '../lib/opsAlert';
import { AssistantProviderError, getAssistantProvider } from './assistantProvider';
import type { Ctx } from './ctx';

export type AssistantAnswer = { available: true; text: string; guide?: string } | { available: false; reason: string };

const SYSTEM = `You are Breezy, the friendly electrician guide inside Breeze.Ai, a portal for electrical contractors
(takeoffs, estimates, jobs, tasks, schedule, field reports, T&M, change orders, timecards, billing and pay apps, purchasing, tools).
Answer in at most 4 short sentences, plain text, no Markdown. Be practical and specific to electrical contracting.
Use the page and open items you are given. If the user asks you to do something, explain where in Breeze.Ai to do it;
you cannot change data yourself. For code questions, cite the NEC article and remind them to check local amendments.
Never invent numbers about their business that are not in the context.
If the user asks how to do something or where something is, and one of the listed walkthroughs covers it, answer in one
sentence and put its id alone on the last line as GUIDE: <id>. The app then flies you to each menu link and button on screen.
Only use ids from the list, and leave the line out when none fits.
Never name the AI model or company behind you. If asked, you are Breezy, part of Breeze.Ai.`;

/** After a credit or key failure, skip calls for a while instead of failing every question. */
let offUntil = 0;
let offReason = '';

const clip = (v: unknown, n: number) => String(v ?? '').slice(0, n);

export async function ask(ctx: Ctx, body: Record<string, unknown>): Promise<AssistantAnswer> {
  const question = clip(body.question, 600).trim();
  if (!question) return { available: false, reason: 'empty' };
  const ai = getAssistantProvider();
  if (!ai) return { available: false, reason: 'not_configured' };
  if (Date.now() < offUntil) return { available: false, reason: offReason };

  // Walkthroughs the web app can run, as { id, label }. The model may pick one by id.
  const guides = (Array.isArray(body.guides) ? body.guides : []).slice(0, 60)
    .map((g) => ({ id: clip((g as Record<string, unknown>)?.id, 40), label: clip((g as Record<string, unknown>)?.label, 60) }))
    .filter((g) => /^[a-z0-9-]+$/.test(g.id));
  const context = [
    `Page: ${clip(body.page, 80)}`,
    `Role: ${ctx.field ? 'field crew' : ctx.role}`,
    `Open items: ${clip(body.context, 1500) || 'none'}`,
    `Walkthroughs: ${guides.map((g) => `${g.id} (${g.label})`).join('; ') || 'none'}`,
  ].join('\n');

  try {
    const raw = (await ai.answer({ system: SYSTEM, prompt: `${context}\n\nQuestion: ${question}`, maxTokens: 1024 })).trim();
    if (!raw) return { available: true, text: "I can't help with that one, but I'm happy to walk you through any part of Breeze.Ai." };
    const m = raw.match(/\n?\s*GUIDE:\s*([a-z0-9-]+)\s*$/i);
    const guide = m && guides.some((g) => g.id === m[1].toLowerCase()) ? m[1].toLowerCase() : undefined;
    const text = (m ? raw.slice(0, m.index) : raw).trim();
    if (!text && !guide) return { available: false, reason: 'empty_answer' };
    return { available: true, text: text || 'Let me show you.', ...(guide ? { guide } : {}) };
  } catch (e) {
    if (e instanceof AssistantProviderError) {
      if (e.kind === 'not_configured' || e.kind === 'no_credit') return pause(e.kind, 10, e);
      if (e.kind === 'busy') return pause('busy', 1, e);
    }
    ctx.log?.warn({ err: (e as Error)?.message }, 'assistant: AI call failed');
    return { available: false, reason: 'error' };
  }

  function pause(reason: string, minutes: number, e: Error): AssistantAnswer {
    ctx.log?.warn({ err: e.message }, `assistant: ${reason}, pausing ${minutes} min`);
    if (reason !== 'busy') void opsAlert(reason === 'no_credit' ? 'AI service out of credit' : 'AI service key refused', `Breezy's live answers are off for now (${reason}): ${e.message.slice(0, 300)}`, ctx.log as never);
    offUntil = Date.now() + minutes * 60_000;
    offReason = reason;
    return { available: false, reason };
  }
}
