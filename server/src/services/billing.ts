// Invoices, AIA pay applications with retainage, payments received, and sending them to the client.
import type { ChangeOrder, Client, Invoice, Job, PayApp, Project } from '@shared/types';
import { invoiceTotals, payAppMath, round2 } from '@shared/calc';
import { addDays, today } from '@/lib/format';
import * as repo from '../db/repo';
import { bad, notFound } from '../lib/errors';
import { sign } from '../lib/crypto';
import { htmlEmail, sendMail, type Mail } from '../lib/mail';
import { opsAlert } from '../lib/opsAlert';
import { config } from '../config';
import { queueSync } from '../integrations/quickbooks';
import { type Ctx, fmtMoney, hist, log, next, requireOffice } from './ctx';
import { presentList, presentOne } from './present';
import { releaseServiceCalls } from './service';
import { expireOpen, payLink } from './onlinePay';

const INVOICE_STATUSES = ['Draft', 'Sent', 'Paid', 'Void'] as const;

async function recordPayment(ctx: Ctx, entityType: 'invoice' | 'payapp' | 'bill', entityId: string, amount: number, method = 'manual', reference = '') {
  await ctx.c.query(`insert into payments (company_id, entity_type, entity_id, amount, method, reference) values (my_company(), $1, $2, $3, $4, $5)`,
    [entityType, entityId, round2(amount), method, reference]);
}

function checkInvoiceLines(lines: unknown) {
  if (!Array.isArray(lines) || lines.some((l) => typeof l?.id !== 'string' || typeof l?.description !== 'string' || typeof l?.qty !== 'number' || typeof l?.unitPrice !== 'number')) {
    throw bad('Each invoice line needs a description, quantity and price');
  }
}

/**
 * Emails a document to the client. Resolves to true when it really went out, false when email isn't set up on this
 * server yet (the caller still marks it sent and the screen offers the link to send by hand). A provider failure
 * stops the send with a friendly message, and the operator gets an alert with the details.
 */
async function deliver(ctx: Ctx, m: Mail) {
  try {
    const sent = await sendMail(m, ctx.log);
    if (!sent && config.isProd) await opsAlert('email not set up', `Someone sent "${m.subject}" to a client, but SMTP_URL isn't set, so no email went out. The app showed them the link to send by hand.`, ctx.log, 'They were asked to send the link themselves until email is set up.');
    return sent;
  } catch (e) {
    await opsAlert('email failed', `Sending "${m.subject}" failed: ${(e as Error).message}`, ctx.log, 'They were asked to try again or send the PDF themselves.');
    throw bad("We couldn't send the email just now. Please try again in a few minutes, or print the PDF and send it yourself.");
  }
}

/** A link the client can open without signing in. Valid 90 days. */
export const shareLink = (companyId: string, type: 'invoice' | 'payapp', id: string) =>
  `${config.apiUrl.replace(/\/$/, '')}/api/public/${type}/${sign({ c: companyId, t: type, id }, 90 * 86400)}.pdf`;

/* ------------------------------------------------------------------ invoices */
/** What each invoice has been paid so far, from the payments recorded against it. */
async function paidSoFar(ctx: Ctx, ids: string[]) {
  if (!ids.length) return new Map<string, number>();
  const r = await ctx.c.query(`select entity_id id, coalesce(sum(amount), 0)::float8 paid from payments where company_id = my_company() and entity_type = 'invoice' and entity_id = any($1::uuid[]) group by entity_id`, [ids]);
  return new Map<string, number>(r.rows.map((x: { id: string; paid: number }) => [x.id, round2(Number(x.paid))]));
}
const invOut = async (ctx: Ctx, x: Invoice) => presentOne(ctx, 'invoices', { ...x, amountPaid: (await paidSoFar(ctx, [x.id])).get(x.id) ?? 0 });
const loadInv = (ctx: Ctx, id: string) => { requireOffice(ctx); return repo.get<Invoice>(ctx.c, 'invoices', id, { lock: true }); };

export const invoices = {
  list: async (ctx: Ctx) => {
    const all = await repo.list<Invoice>(ctx.c, 'invoices');
    const paid = ctx.field ? new Map<string, number>() : await paidSoFar(ctx, all.map((i) => i.id));
    return presentList(ctx, 'invoices', all.map((i) => ({ ...i, amountPaid: paid.get(i.id) ?? 0 })));
  },
  /**
   * Money received against a sent invoice. A part payment leaves a balance; the payment that clears it marks the
   * invoice paid. Each payment goes to QuickBooks on its own, linked to the invoice.
   */
  async addPayment(ctx: Ctx, id: string, body: unknown) {
    const inv = await loadInv(ctx, id);
    if (inv.status !== 'Sent') throw bad(inv.status === 'Paid' ? 'This invoice is already paid' : inv.status === 'Void' ? 'This invoice is void' : 'Send the invoice before recording a payment');
    const b = (body ?? {}) as { amount?: unknown; method?: unknown; reference?: unknown; receivedAt?: unknown };
    const amount = round2(Number(b.amount));
    const total = invoiceTotals(inv).total;
    const balance = round2(total - ((await paidSoFar(ctx, [id])).get(id) ?? 0));
    if (!Number.isFinite(amount) || amount <= 0) throw bad('Enter the amount received', 'amount');
    if (amount > balance + 0.005) throw bad(`That is more than the ${fmtMoney(balance)} still owed`, 'amount');
    const method = typeof b.method === 'string' && b.method.trim() ? b.method.trim().slice(0, 40) : 'Check';
    const reference = typeof b.reference === 'string' ? b.reference.trim().slice(0, 80) : '';
    const day = typeof b.receivedAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.receivedAt) ? b.receivedAt : today();
    if (day > today()) throw bad('The payment date can\'t be in the future', 'receivedAt');
    await ctx.c.query(`insert into payments (company_id, entity_type, entity_id, amount, method, reference, received_at) values (my_company(), 'invoice', $1, $2, $3, $4, $5)`,
      [id, amount, method, reference, day]);
    const left = round2(balance - amount);
    if (left < 0.005) { inv.status = 'Paid'; inv.paidAt = day; await repo.save(ctx.c, 'invoices', inv); }
    await expireOpen(ctx.c, id, ctx.log); // a payment page opened before this asks for the old amount
    await queueSync(ctx, 'invoice', id, 'payment');
    await log(ctx, `Payment of ${fmtMoney(amount)} received on ${inv.number} (${method}${reference ? ` ${reference}` : ''})${left < 0.005 ? ', paid in full' : `, ${fmtMoney(left)} still owed`}`, { type: 'invoice', id });
    return invOut(ctx, inv);
  },
  get: async (ctx: Ctx, id: string) => invOut(ctx, await loadInv(ctx, id)),
  async create(ctx: Ctx, data: unknown, coIds: string[] = []) {
    requireOffice(ctx);
    const raw = (data ?? {}) as Record<string, unknown>;
    const d = repo.clean<Invoice>('invoices', data, { require: ['clientId', 'issueDate', 'dueDate'] });
    if (!Array.isArray(d.lines) || !d.lines.length) throw bad('Add at least one line');
    checkInvoiceLines(d.lines);
    const status = (raw.status ?? 'Draft') as Invoice['status'];
    if (status !== 'Draft' && status !== 'Sent') throw bad('New invoices start as a draft or sent');
    const client = await repo.get<Client>(ctx.c, 'clients', d.clientId!);
    if (d.jobId) await repo.get<Job>(ctx.c, 'jobs', d.jobId);
    if (d.dueDate! < d.issueDate!) throw bad('Due date must be on or after the issue date', 'dueDate');
    const n = await next(ctx, 'invoice');
    const inv = await repo.insert(ctx.c, 'invoices', { jobId: null, taxPct: 0, notes: '', ...d, status, number: `INV-${n}` } as Invoice);
    for (const id of Array.isArray(coIds) ? coIds : []) {
      const x = await repo.find<ChangeOrder>(ctx.c, 'changeOrders', id);
      // Only approved change orders on this invoice's job can be billed on it.
      if (x && (x.status !== 'Approved' || (d.jobId && x.jobId !== d.jobId))) throw bad(`${x.number} can't go on this invoice: ${x.status !== 'Approved' ? 'it is not approved' : 'it is on another job'}`);
      if (x && !x.invoiceId) await ctx.c.query('update change_orders set invoice_id = $2 where id = $1', [id, inv.id]);
    }
    if (status === 'Sent') { await ctx.c.query('update invoices set sent_at = now() where id = $1', [inv.id]); await queueSync(ctx, 'invoice', inv.id, 'upsert'); }
    await log(ctx, `${status === 'Sent' ? 'Sent' : 'Drafted'} ${inv.number} to ${client.name}`, { type: 'invoice', id: inv.id });
    return invOut(ctx, inv);
  },
  /** Not in the browser mock: edit a draft invoice. */
  async update(ctx: Ctx, id: string, patch: unknown) {
    const inv = await loadInv(ctx, id);
    if (inv.status !== 'Draft') throw bad('Only draft invoices can be edited. Void it and issue a new one.');
    const p = repo.clean<Invoice>('invoices', patch);
    if (p.lines) checkInvoiceLines(p.lines);
    Object.assign(inv, p);
    return invOut(ctx, await repo.save(ctx.c, 'invoices', inv));
  },
  async setStatus(ctx: Ctx, id: string, status: Invoice['status']) {
    const inv = await loadInv(ctx, id);
    if (!INVOICE_STATUSES.includes(status)) throw bad('Unknown status');
    if (inv.status === 'Paid' && status !== 'Paid') {
      if (status !== 'Sent') throw bad('A paid invoice can only be reopened as sent');
      if ((await ctx.c.query(`select 1 from payments where entity_type = 'invoice' and entity_id = $1 and provider = 'stripe'`, [id])).rowCount) throw bad('This invoice was paid online, so it stays paid. Refund the client from your Stripe account if you need to.');
      await ctx.c.query(`delete from payments where entity_type = 'invoice' and entity_id = $1`, [id]);
    }
    if (inv.status === 'Void' && status !== 'Void') throw bad('A void invoice cannot be reopened. Issue a new one.');
    // Marking a paid invoice paid again would record the payment twice.
    if (inv.status === status && (status === 'Paid' || status === 'Void')) return invOut(ctx, inv);
    inv.status = status;
    if (status === 'Paid') {
      inv.paidAt = today();
      // Only what is still owed: part payments already recorded are not counted twice.
      const owed = round2(invoiceTotals(inv).total - ((await paidSoFar(ctx, [id])).get(id) ?? 0));
      if (owed > 0.005) await recordPayment(ctx, 'invoice', id, owed);
    }
    else inv.paidAt = undefined;
    if (status === 'Paid' || status === 'Void') await expireOpen(ctx.c, id, ctx.log);
    if (status === 'Void') { await ctx.c.query('update change_orders set invoice_id = null where invoice_id = $1', [id]); await releaseServiceCalls(ctx, id, inv.number); }
    await repo.save(ctx.c, 'invoices', inv);
    if (status === 'Sent') await ctx.c.query('update invoices set sent_at = coalesce(sent_at, now()) where id = $1', [id]);
    await queueSync(ctx, 'invoice', id, status === 'Void' ? 'void' : status === 'Paid' ? 'payment' : 'upsert');
    await log(ctx, `${inv.number} marked ${status.toLowerCase()}`, { type: 'invoice', id });
    return invOut(ctx, inv);
  },
  /** Email the client a link to the invoice PDF and mark it sent. */
  async send(ctx: Ctx, id: string, to?: string, message?: string) {
    const inv = await loadInv(ctx, id);
    if (inv.status === 'Void') throw bad('This invoice is void');
    const client = await repo.get<Client>(ctx.c, 'clients', inv.clientId);
    const email = (to ?? client.email ?? '').trim();
    if (!email.includes('@')) throw bad('Add an email for this client first', 'to');
    const company = (await ctx.c.query('select name from companies where id = my_company()')).rows[0].name as string;
    const url = shareLink(ctx.companyId, 'invoice', id);
    const pay = await payLink(ctx.c, ctx.companyId, id);
    const total = invoiceTotals(inv).total;
    const text = `${message ? message + '\n\n' : ''}${company} sent you invoice ${inv.number} for ${fmtMoney(total)}, due ${inv.dueDate}.\n\nView or download it here: ${url}${pay ? `\n\nPay online by card or bank transfer: ${pay}` : ''}`;
    const emailed = await deliver(ctx, { to: email, subject: `Invoice ${inv.number} from ${company}`, text, html: htmlEmail(text, pay ? { label: 'Pay online', url: pay } : { label: 'View invoice', url }), replyTo: ctx.member.email });
    const out = inv.status === 'Draft' ? await invoices.setStatus(ctx, id, 'Sent') : await invOut(ctx, inv);
    await log(ctx, emailed ? `Emailed ${inv.number} to ${email}` : `${inv.number} marked sent to ${email} (to send by hand)`, { type: 'invoice', id });
    return { ...out, emailed, to: email, link: url };
  },
  /** The link a client pays this invoice with, to copy into a text or an email. Null when online payment isn't set up. */
  payLink: async (ctx: Ctx, id: string) => { const inv = await loadInv(ctx, id); return { url: inv.status === 'Sent' ? await payLink(ctx.c, ctx.companyId, id) : null }; },
  async remove(ctx: Ctx, id: string) {
    const inv = await loadInv(ctx, id);
    if (inv.status !== 'Draft') throw bad('Only draft invoices can be deleted. Void it instead.');
    await ctx.c.query('update change_orders set invoice_id = null where invoice_id = $1', [id]);
    await releaseServiceCalls(ctx, id, inv.number);
    await repo.remove(ctx.c, 'invoices', id);
    return true;
  },
  shareLink: async (ctx: Ctx, id: string) => { await loadInv(ctx, id); return { url: shareLink(ctx.companyId, 'invoice', id) }; },
};

/* ------------------------------------------------------------------ pay applications (AIA G702/G703) */
const paOut = (ctx: Ctx, x: PayApp) => presentOne(ctx, 'payApps', x);
const loadPa = (ctx: Ctx, id: string) => { requireOffice(ctx); return repo.get<PayApp>(ctx.c, 'payApps', id, { lock: true }); };

async function jobMathDb(ctx: Ctx, jobId: string) {
  const job = await repo.get<Job>(ctx.c, 'jobs', jobId);
  const changeOrders = await repo.list<ChangeOrder>(ctx.c, 'changeOrders', 'job_id = $1', [jobId]);
  const payApps = await repo.list<PayApp>(ctx.c, 'payApps', 'job_id = $1', [jobId]);
  return { job, db: { changeOrders, payApps } };
}
export async function payAppTotals(ctx: Ctx, p: PayApp) {
  const { job, db } = await jobMathDb(ctx, p.jobId);
  db.payApps = db.payApps.map((x) => (x.id === p.id ? p : x));
  return { job, math: payAppMath(db, job, p) };
}
async function checkPayApp(ctx: Ctx, p: PayApp) {
  const { math } = await payAppTotals(ctx, p);
  const over = math.rows.find((r) => r.completed > r.line.scheduledValue + 0.005);
  if (over) throw bad(`${over.line.description} would be billed past 100% of its scheduled value`);
  if (math.rows.some((r) => r.thisPeriod < -0.005 && r.completed < -0.005)) throw bad('A line cannot go below zero completed');
  return math;
}

export const payApps = {
  list: async (ctx: Ctx) => presentList(ctx, 'payApps', await repo.list<PayApp>(ctx.c, 'payApps')),
  get: async (ctx: Ctx, id: string) => paOut(ctx, await loadPa(ctx, id)),
  async create(ctx: Ctx, jobId: string) {
    requireOffice(ctx);
    const job = await repo.get<Job>(ctx.c, 'jobs', jobId, { lock: true });
    if (job.billing !== 'payapp' || !job.sov?.length) throw bad('Set up the schedule of values first');
    const all = await repo.list<PayApp>(ctx.c, 'payApps', 'job_id = $1', [jobId]);
    if (all.some((p) => p.status === 'Draft')) throw bad('This job already has a draft pay application. Finish that one first.');
    const project = await repo.get<Project>(ctx.c, 'projects', job.projectId);
    const appNo = Math.max(0, ...all.map((p) => p.appNo)) + 1;
    await next(ctx, 'payapp');
    const t = today();
    const end = new Date(); end.setMonth(end.getMonth() + 1, 0);
    const p = await repo.insert(ctx.c, 'payApps', {
      number: `PA-${job.number.replace('JOB-', '')}-${String(appNo).padStart(2, '0')}`, appNo, jobId, clientId: project.clientId,
      periodTo: `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`,
      issueDate: t, dueDate: addDays(t, 30), status: 'Draft', lines: [], retainagePct: job.retainagePct ?? 10, releaseRetainage: false, notes: '',
      history: [hist(ctx, 'Draft started')],
    } as unknown as PayApp);
    await log(ctx, `Started pay application ${p.number}`, { type: 'payapp', id: p.id });
    return paOut(ctx, p);
  },
  async update(ctx: Ctx, id: string, patch: unknown) {
    const p = await loadPa(ctx, id);
    if (p.status !== 'Draft') throw bad('Submitted pay applications are locked');
    const x = repo.clean<PayApp>('payApps', patch);
    if (x.lines) {
      if (!Array.isArray(x.lines) || x.lines.some((l) => typeof l?.sovId !== 'string' || typeof l?.thisPeriod !== 'number')) throw bad('Bad pay application lines');
      const { job, db } = await jobMathDb(ctx, p.jobId);
      const ids = new Set(payAppMath(db, job, p).rows.map((r) => r.line.id));
      x.lines = x.lines.filter((l) => ids.has(l.sovId) && Math.abs(l.thisPeriod) > 0.004).map((l) => ({ sovId: l.sovId, thisPeriod: round2(l.thisPeriod) }));
    }
    if (x.retainagePct !== undefined && (x.retainagePct < 0 || x.retainagePct > 20)) throw bad('Retainage is usually 0–10%, and no more than 20%', 'retainagePct');
    Object.assign(p, x);
    await checkPayApp(ctx, p);
    return paOut(ctx, await repo.save(ctx.c, 'payApps', p));
  },
  async setStatus(ctx: Ctx, id: string, status: 'Submitted' | 'Paid' | 'Draft') {
    const p = await loadPa(ctx, id);
    if (!['Submitted', 'Paid', 'Draft'].includes(status)) throw bad('Unknown status');
    if (status === 'Submitted') {
      if (p.status !== 'Draft') throw bad('Only a draft can be submitted');
      if (!p.lines.length && !p.releaseRetainage) throw bad('Enter work completed this period before submitting');
      await checkPayApp(ctx, p);
    }
    if (status === 'Paid' && p.status !== 'Submitted') throw bad('Submit the pay application before marking it paid');
    if (status === 'Draft' && p.status === 'Paid') throw bad('A paid application cannot be reopened');
    if (status === 'Draft' && (await ctx.c.query('select 1 from pay_apps where job_id = $1 and app_no > $2 limit 1', [p.jobId, p.appNo])).rowCount) {
      throw bad('A later application exists. Only the latest one can be reopened.');
    }
    p.status = status;
    const { math } = await payAppTotals(ctx, p);
    const due = math.currentDue;
    if (status === 'Paid') { p.paidAt = today(); await recordPayment(ctx, 'payapp', id, due); }
    const verb = { Submitted: `Submitted to the client, ${fmtMoney(due)} due`, Paid: `Payment received (${fmtMoney(due)})`, Draft: 'Reopened as a draft' }[status];
    p.history.unshift(hist(ctx, verb));
    await repo.save(ctx.c, 'payApps', p);
    if (status !== 'Draft') await queueSync(ctx, 'payapp', id, status === 'Paid' ? 'payment' : 'upsert');
    await log(ctx, `${p.number}: ${verb}`, { type: 'payapp', id });
    return paOut(ctx, p);
  },
  /** Email the G702/G703 to the client (submits a draft first). */
  async send(ctx: Ctx, id: string, to?: string, message?: string) {
    let p = await loadPa(ctx, id);
    const client = await repo.get<Client>(ctx.c, 'clients', p.clientId);
    const email = (to ?? client.email ?? '').trim();
    if (!email.includes('@')) throw bad('Add an email for this client first', 'to');
    if (p.status === 'Draft') p = await payApps.setStatus(ctx, id, 'Submitted');
    const { job, math } = await payAppTotals(ctx, p);
    const company = (await ctx.c.query('select name from companies where id = my_company()')).rows[0].name as string;
    const url = shareLink(ctx.companyId, 'payapp', id);
    const text = `${message ? message + '\n\n' : ''}${company} submitted pay application #${p.appNo} (${p.number}) for ${job.name}, period to ${p.periodTo}. Current payment due: ${fmtMoney(math.currentDue)}.\n\nView or download the G702/G703 here: ${url}`;
    const emailed = await deliver(ctx, { to: email, subject: `Pay application ${p.number} from ${company}`, text, html: htmlEmail(text, { label: 'View pay application', url }), replyTo: ctx.member.email });
    p.history.unshift(hist(ctx, emailed ? `Emailed to ${email}` : `Marked sent to ${email} (to send by hand)`));
    await repo.save(ctx.c, 'payApps', p);
    await log(ctx, emailed ? `Emailed ${p.number} to ${email}` : `${p.number} marked sent to ${email} (to send by hand)`, { type: 'payapp', id });
    return { ...(await paOut(ctx, p)), emailed, to: email, link: url };
  },
  async remove(ctx: Ctx, id: string) {
    const p = await loadPa(ctx, id);
    if (p.status !== 'Draft') throw bad('Only drafts can be deleted');
    await repo.remove(ctx.c, 'payApps', id);
    return true;
  },
  shareLink: async (ctx: Ctx, id: string) => { await loadPa(ctx, id); return { url: shareLink(ctx.companyId, 'payapp', id) }; },
};

/** Payments recorded against an invoice, pay application or bill. */
export async function listPayments(ctx: Ctx, entityType?: string, entityId?: string) {
  requireOffice(ctx);
  const r = await ctx.c.query(
    `select id, entity_type "entityType", entity_id "entityId", amount, method, reference, received_at "receivedAt" from payments
     where company_id = my_company() and ($1::text is null or entity_type = $1) and ($2::uuid is null or entity_id = $2) order by received_at desc, created_at desc`,
    [entityType ?? null, entityId ?? null]);
  return r.rows;
}

export { notFound };
