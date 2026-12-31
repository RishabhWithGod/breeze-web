// The QuickBooks Online pushers: each queued change (sync_outbox) becomes the matching QuickBooks record.
//   client  -> Customer (matched by name first, so an existing QuickBooks customer is reused, not duplicated)
//   invoice -> Invoice, then Payment for each payment received; Void voids it in QuickBooks
//   payapp  -> Invoice for the amount due this application (after retainage), then Payment
//   bill    -> Vendor + Bill, then BillPayment when it's paid
// Every QuickBooks id is stored on the Breeze row (qbo_id), so a change is an update, never a second copy.
// Which QuickBooks accounts and item to use can be named with QBO_INCOME_ACCOUNT, QBO_EXPENSE_ACCOUNT, QBO_BANK_ACCOUNT
// and QBO_ITEM. Unset, the first active account of the right kind is used: an accountant should confirm these.
// Written against the QuickBooks Online Accounting API v3. It has only been run against a stand-in in the tests, never
// against a real QuickBooks company, so it is not proven until it's tried with sandbox keys.
import type { Job, PayApp, ChangeOrder } from '@shared/types';
import { invoiceTotals, payAppMath, round2 } from '@shared/calc';
import { config } from '../config';
import { withCompany } from '../db/pool';
import * as repo from '../db/repo';

/** The HTTP call QuickBooks is reached with. Tests swap it for a stand-in; nothing else should. */
export const qboHttp: { fetch: typeof fetch } = { fetch: (...a) => fetch(...a) };

/** One database statement for the company, committed on its own: a QuickBooks id is kept even if a later step fails,
 * so a retry updates that record rather than making a second one. */
type Q = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>; // eslint-disable-line @typescript-eslint/no-explicit-any

export type SyncEntity = 'client' | 'invoice' | 'payapp' | 'bill';
export type SyncResult = 'done' | 'skipped';
export interface QboAuth { token: string; realmId: string }

const MINOR_VERSION = '75';
const base = () => (config.quickbooks.environment === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com');

export class QboError extends Error { constructor(message: string, public status: number, public code?: string) { super(message); } }

type QboRecord = { Id: string; SyncToken: string; [k: string]: unknown };

/** One QuickBooks API call. Errors come back as QboError with QuickBooks' own message. */
async function call(auth: QboAuth, method: 'GET' | 'POST', path: string, body?: unknown, query: Record<string, string> = {}) {
  const q = new URLSearchParams({ ...query, minorversion: MINOR_VERSION });
  const r = await qboHttp.fetch(`${base()}/v3/company/${encodeURIComponent(auth.realmId)}/${path}?${q}`, {
    method,
    headers: { Authorization: `Bearer ${auth.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* not JSON: reported below */ }
  const fault = (json.Fault ?? json.fault) as { Error?: { Message?: string; Detail?: string; code?: string }[] } | undefined;
  if (!r.ok || fault) {
    const e = fault?.Error?.[0];
    throw new QboError(`QuickBooks: ${e?.Message ?? `HTTP ${r.status}`}${e?.Detail ? ` (${e.Detail})` : ''}`.slice(0, 500), r.status, e?.code);
  }
  return json;
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
async function query<T = QboRecord>(auth: QboAuth, entity: string, where: string): Promise<T[]> {
  const j = await call(auth, 'GET', 'query', undefined, { query: `select * from ${entity}${where ? ` where ${where}` : ''} maxresults 10` });
  return (((j.QueryResponse as Record<string, unknown>) ?? {})[entity] as T[]) ?? [];
}
const read = async (auth: QboAuth, entity: string, id: string) => (await call(auth, 'GET', `${entity.toLowerCase()}/${encodeURIComponent(id)}`))[entity] as QboRecord;
/** Creates, or (with an id) sparse-updates using the record's current SyncToken. */
async function save(auth: QboAuth, entity: string, body: Record<string, unknown>, id?: string | null): Promise<QboRecord> {
  if (id) {
    const cur = await read(auth, entity, id);
    return (await call(auth, 'POST', entity.toLowerCase(), { ...body, Id: cur.Id, SyncToken: cur.SyncToken, sparse: true }))[entity] as QboRecord;
  }
  return (await call(auth, 'POST', entity.toLowerCase(), body))[entity] as QboRecord;
}

const ref = (value: string) => ({ value });
const docNumber = (s: string) => s.slice(0, 21);
const name = (s: string) => s.trim().slice(0, 100) || 'Unnamed';

/** A QuickBooks account by the name set in the environment, or the first active one of that kind. */
async function account(auth: QboAuth, types: string[], named: string, what: string) {
  if (named) {
    const [a] = await query(auth, 'Account', `Name = '${esc(named)}'`);
    if (!a) throw new QboError(`QuickBooks has no account named "${named}" for ${what}`, 400);
    return a.Id;
  }
  for (const t of types) {
    const [a] = await query(auth, 'Account', `AccountType = '${esc(t)}' and Active = true`);
    if (a) return a.Id;
  }
  throw new QboError(`QuickBooks has no ${types.join(' or ')} account for ${what}`, 400);
}

/** The service item invoice lines are booked to. */
async function item(auth: QboAuth) {
  const wanted = process.env.QBO_ITEM || 'Electrical work';
  const [found] = await query(auth, 'Item', `Name = '${esc(wanted)}'`);
  if (found) return found.Id;
  const income = await account(auth, ['Income'], process.env.QBO_INCOME_ACCOUNT ?? '', 'invoice income');
  return (await save(auth, 'Item', { Name: wanted, Type: 'Service', IncomeAccountRef: ref(income) })).Id;
}

/** Finds the QuickBooks customer or vendor by name, or makes it. */
async function party(auth: QboAuth, entity: 'Customer' | 'Vendor', body: Record<string, unknown>) {
  const dn = body.DisplayName as string;
  const [found] = await query(auth, entity, `DisplayName = '${esc(dn)}'`);
  if (found) return found.Id;
  try {
    return (await save(auth, entity, body)).Id;
  } catch (e) {
    // QuickBooks names are unique across customers, vendors and employees (error 6240).
    if (!(e instanceof QboError && e.code === '6240')) throw e;
    const renamed = `${dn} (${entity.toLowerCase()})`;
    const [had] = await query(auth, entity, `DisplayName = '${esc(renamed)}'`);
    return had ? had.Id : (await save(auth, entity, { ...body, DisplayName: renamed })).Id;
  }
}

async function customer(q: Q, auth: QboAuth, clientId: string) {
  const cl = (await q(`select id, name, contact_name, email, phone, address, qbo_id from clients where id = $1`, [clientId])).rows[0];
  if (!cl) throw new QboError('The client was deleted', 404);
  const body: Record<string, unknown> = {
    DisplayName: name(cl.name), CompanyName: name(cl.name),
    ...(cl.email ? { PrimaryEmailAddr: { Address: cl.email } } : {}), ...(cl.phone ? { PrimaryPhone: { FreeFormNumber: cl.phone } } : {}),
    ...(cl.address ? { BillAddr: { Line1: String(cl.address).slice(0, 500) } } : {}),
  };
  if (cl.qbo_id) return (await save(auth, 'Customer', body, cl.qbo_id)).Id;
  const id = await party(auth, 'Customer', body);
  await q(`update clients set qbo_id = $2 where id = $1`, [clientId, id]);
  return id;
}

interface Doc { qboId: string | null; customerId: string; number: string; date: string; due: string; lines: { description: string; qty: number; unitPrice: number }[]; note: string }

/** Builds or updates the QuickBooks invoice for a Breeze invoice or pay application. */
async function pushDoc(q: Q, auth: QboAuth, table: 'invoices' | 'pay_apps', id: string, d: Doc) {
  const itemId = await item(auth);
  const body = {
    CustomerRef: ref(d.customerId), DocNumber: docNumber(d.number), TxnDate: d.date, DueDate: d.due, PrivateNote: d.note.slice(0, 4000),
    Line: d.lines.map((l) => ({
      DetailType: 'SalesItemLineDetail', Amount: round2(l.qty * l.unitPrice), Description: l.description.slice(0, 4000),
      SalesItemLineDetail: { ItemRef: ref(itemId), Qty: l.qty, UnitPrice: l.unitPrice },
    })),
  };
  const saved = await save(auth, 'Invoice', body, d.qboId);
  if (!d.qboId) await q(`update ${table} set qbo_id = $2 where id = $1`, [id, saved.Id]);
  return saved.Id;
}

/** Sends each payment received that QuickBooks doesn't have yet, linked to its invoice or bill. */
async function pushPayments(q: Q, auth: QboAuth, entityType: 'invoice' | 'payapp' | 'bill', entityId: string, txnId: string, partyId: string, reference: string) {
  const rows = (await q(`select id, amount, received_at::text d, reference from payments where entity_type = $1 and entity_id = $2 and qbo_id is null order by created_at`, [entityType, entityId])).rows;
  for (const p of rows) {
    const amount = round2(Number(p.amount));
    if (!(amount > 0)) continue;
    const saved = entityType === 'bill'
      ? await save(auth, 'BillPayment', {
        VendorRef: ref(partyId), PayType: 'Check', TotalAmt: amount, TxnDate: p.d, DocNumber: docNumber(p.reference || reference),
        CheckPayment: { BankAccountRef: ref(await account(auth, ['Bank'], process.env.QBO_BANK_ACCOUNT ?? '', 'paying bills')) },
        Line: [{ Amount: amount, LinkedTxn: [{ TxnId: txnId, TxnType: 'Bill' }] }],
      })
      : await save(auth, 'Payment', {
        CustomerRef: ref(partyId), TotalAmt: amount, TxnDate: p.d, PaymentRefNum: docNumber(p.reference || reference),
        Line: [{ Amount: amount, LinkedTxn: [{ TxnId: txnId, TxnType: 'Invoice' }] }],
      });
    await q(`update payments set qbo_id = $2 where id = $1`, [p.id, saved.Id]);
  }
}

async function syncInvoice(q: Q, auth: QboAuth, id: string, action: string): Promise<SyncResult> {
  const inv = (await q(`select id, number, client_id, lines, tax_pct, issue_date::text issue, due_date::text due, status, notes, qbo_id from invoices where id = $1`, [id])).rows[0];
  if (!inv) return 'skipped'; // a deleted draft: QuickBooks never had it
  if (action === 'void' || inv.status === 'Void') {
    if (!inv.qbo_id) return 'skipped';
    const cur = await read(auth, 'Invoice', inv.qbo_id);
    await call(auth, 'POST', 'invoice', { Id: cur.Id, SyncToken: cur.SyncToken }, { operation: 'void' });
    return 'done';
  }
  if (inv.status === 'Draft') return 'skipped'; // only what the client was sent goes to the books
  const lines = (inv.lines as { description: string; qty: number; unitPrice: number }[]).map((l) => ({ description: l.description, qty: Number(l.qty), unitPrice: Number(l.unitPrice) }));
  const { tax } = invoiceTotals({ lines: lines.map((l, k) => ({ id: String(k), ...l })), taxPct: Number(inv.tax_pct) });
  // Sales tax is sent as its own line so the QuickBooks total matches the Breeze invoice. QuickBooks' own sales tax
  // settings are not used: confirm this with whoever keeps the books.
  if (round2(tax) > 0) lines.push({ description: `Sales tax ${Number(inv.tax_pct)}%`, qty: 1, unitPrice: round2(tax) });
  const cust = await customer(q, auth, inv.client_id);
  const txn = await pushDoc(q, auth, 'invoices', id, { qboId: inv.qbo_id, customerId: cust, number: inv.number, date: inv.issue, due: inv.due, lines, note: `Breeze invoice ${inv.number}. ${inv.notes ?? ''}`.trim() });
  await pushPayments(q, auth, 'invoice', id, txn, cust, inv.number);
  return 'done';
}

async function syncPayApp(q: Q, companyId: string, auth: QboAuth, id: string): Promise<SyncResult> {
  const read = await withCompany(companyId, async (c) => {
    const p = await repo.find<PayApp>(c, 'payApps', id);
    if (!p) return null;
    const job = await repo.get<Job>(c, 'jobs', p.jobId);
    return { p, job, db: { changeOrders: await repo.list<ChangeOrder>(c, 'changeOrders', 'job_id = $1', [p.jobId]), payApps: await repo.list<PayApp>(c, 'payApps', 'job_id = $1', [p.jobId]) } };
  });
  if (!read || read.p.status === 'Draft') return 'skipped';
  const { p, job, db } = read;
  const m = payAppMath(db, job, p);
  const due = round2(m.currentDue);
  const qboId = (await q(`select qbo_id from pay_apps where id = $1`, [id])).rows[0]?.qbo_id ?? null;
  const cust = await customer(q, auth, p.clientId);
  const lines = [{ description: `${job.name}: application ${p.appNo}, period to ${p.periodTo}. Work completed to date ${m.completed.toFixed(2)}, retainage held ${m.retainage.toFixed(2)}, previously certified ${m.previousCertificates.toFixed(2)}.`, qty: 1, unitPrice: due }];
  const txn = await pushDoc(q, auth, 'pay_apps', id, { qboId, customerId: cust, number: p.number, date: p.issueDate, due: p.dueDate, lines, note: `Breeze pay application ${p.number}` });
  await pushPayments(q, auth, 'payapp', id, txn, cust, p.number);
  return 'done';
}

async function syncBill(q: Q, auth: QboAuth, id: string): Promise<SyncResult> {
  const b = (await q(`select b.id, b.supplier, b.invoice_no, b.cost_code, b.date::text d, b.due_date::text due, b.amount, b.qbo_id, j.number job from bills b join jobs j on j.id = b.job_id where b.id = $1`, [id])).rows[0];
  if (!b) return 'skipped';
  const vendor = await party(auth, 'Vendor', { DisplayName: name(b.supplier), CompanyName: name(b.supplier) });
  const expense = await account(auth, ['Cost of Goods Sold', 'Expense'], process.env.QBO_EXPENSE_ACCOUNT ?? '', 'supplier bills');
  const amount = round2(Number(b.amount));
  const saved = await save(auth, 'Bill', {
    VendorRef: ref(vendor), DocNumber: docNumber(b.invoice_no), TxnDate: b.d, DueDate: b.due, PrivateNote: `Breeze job ${b.job}, cost code ${b.cost_code}`,
    Line: [{ DetailType: 'AccountBasedExpenseLineDetail', Amount: amount, Description: `Job ${b.job}, cost code ${b.cost_code}`, AccountBasedExpenseLineDetail: { AccountRef: ref(expense) } }],
  }, b.qbo_id);
  if (!b.qbo_id) await q(`update bills set qbo_id = $2 where id = $1`, [id, saved.Id]);
  await pushPayments(q, auth, 'bill', id, saved.Id, vendor, b.invoice_no);
  return 'done';
}

/** Pushes one queued change for a company. 'skipped' means there was nothing for QuickBooks to hold. */
export async function pushOne(companyId: string, entityType: SyncEntity, entityId: string, action: string, auth: QboAuth): Promise<SyncResult> {
  const q: Q = (sql, params = []) => withCompany(companyId, (c) => c.query(sql, params));
  if (entityType === 'client') { await customer(q, auth, entityId); return 'done'; }
  if (entityType === 'invoice') return syncInvoice(q, auth, entityId, action);
  if (entityType === 'payapp') return syncPayApp(q, companyId, auth, entityId);
  if (entityType === 'bill') return syncBill(q, auth, entityId);
  return 'skipped';
}
