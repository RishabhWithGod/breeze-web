// Reconciling Breeze with QuickBooks, and checking Breeze's own money records for mismatches and duplicates.
// QuickBooks live sync stays off, so reconciliation reads a report the office exports from QuickBooks (Reports >
// Invoice List or Transaction List by Customer > Export to CSV), or the invoice file Breeze itself exported, and
// compares it line by line with what Breeze has sent and been paid. Nothing here changes any record.
import type { Database, Invoice, PayApp, SupplierBill, TimeEntry } from './types';
import { invoiceTotals, payAppMath } from './calc';
import { overlapping } from './timeRules';

/** A plain CSV reader: quoted fields, doubled quotes, commas and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], f = '', q = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(f); f = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else f += ch;
  }
  row.push(f);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

/** "$1,234.50", "(200.00)", "-15" → number; blank or text → null. */
export function money(v: string | undefined): number | null {
  if (v === undefined) return null;
  let t = v.trim();
  if (!t) return null;
  const neg = /^\(.*\)$/.test(t) || t.startsWith('-');
  t = t.replace(/[()$,\s-]/g, '');
  if (!/^\d*\.?\d+$/.test(t)) return null;
  const n = Number(t);
  return neg ? -n : n;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const ALIASES = {
  number: ['num', 'no', 'invoiceno', 'invoicenumber', 'refno', 'number', 'transactionno', 'docnumber', 'billno'],
  customer: ['name', 'customer', 'customername', 'customerfulllname', 'supplier', 'vendor', 'payee'],
  amount: ['amount', 'total', 'totalamount', 'invoiceamount'],
  lineAmount: ['itemamount', 'lineamount'],
  balance: ['openbalance', 'balance', 'balancedue', 'amountdue'],
  type: ['transactiontype', 'type', 'txntype'],
  date: ['date', 'invoicedate', 'txndate', 'transactiondate', 'billdate'],
};
type Col = keyof typeof ALIASES;

export interface QbDoc { number: string; kind: 'invoice' | 'bill'; customer: string; date: string; amount: number; balance: number | null; rows: number }
export interface QbRead { docs: QbDoc[]; duplicates: string[]; skipped: number; format: 'report' | 'import' }

/** Finds the header row (QuickBooks reports put a title and dates above it) and reads one document per number. */
export function readQuickBooks(text: string): QbRead {
  const rows = parseCsv(text);
  const find = (head: string[]) => {
    const n = head.map(norm), at: Partial<Record<Col, number>> = {};
    for (const k of Object.keys(ALIASES) as Col[]) { const i = n.findIndex((h) => ALIASES[k].includes(h)); if (i >= 0) at[k] = i; }
    return at;
  };
  let h = -1, at: Partial<Record<Col, number>> = {};
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const a = find(rows[i]);
    if (a.number !== undefined && (a.amount !== undefined || a.lineAmount !== undefined)) { h = i; at = a; break; }
  }
  if (h < 0) throw new Error('This file has no invoice number and amount columns. Export the Invoice List or Transaction List report from QuickBooks as CSV.');
  const format: QbRead['format'] = at.lineAmount !== undefined ? 'import' : 'report';
  const get = (r: string[], k: Col) => (at[k] === undefined ? '' : (r[at[k]!] ?? '').trim());
  const byNo = new Map<string, QbDoc>(), duplicates = new Set<string>();
  let skipped = 0;
  for (const r of rows.slice(h + 1)) {
    const number = get(r, 'number');
    const type = get(r, 'type').toLowerCase();
    const amt = money(get(r, format === 'import' ? 'lineAmount' : 'amount'));
    // Totals rows, payments, credit memos and anything without a number aren't documents to match.
    if (!number || amt === null || (type && !/invoice|bill/.test(type))) { skipped++; continue; }
    const kind: QbDoc['kind'] = /bill/.test(type) ? 'bill' : 'invoice';
    const key = `${kind}:${number.toLowerCase()}`;
    const prev = byNo.get(key);
    if (prev) {
      if (format === 'import') { prev.amount += amt; prev.rows++; continue; }
      duplicates.add(number);
      prev.amount += amt; prev.rows++;
      const b = money(get(r, 'balance'));
      if (b !== null) prev.balance = (prev.balance ?? 0) + b;
      continue;
    }
    byNo.set(key, { number, kind, customer: get(r, 'customer'), date: get(r, 'date'), amount: amt, balance: money(get(r, 'balance')), rows: 1 });
  }
  const docs = [...byNo.values()].map((d) => ({ ...d, amount: Math.round(d.amount * 100) / 100 }));
  return { docs, duplicates: [...duplicates], skipped, format };
}

export interface BreezeDoc { id: string; number: string; kind: 'invoice' | 'payapp' | 'bill'; customer: string; date: string; amount: number; paid: boolean; href: string }
type MoneyDb = Pick<Database, 'invoices' | 'payApps' | 'bills' | 'clients' | 'jobs' | 'changeOrders'>;

/** What Breeze has billed (sent or paid; drafts and voids never go to QuickBooks) and the supplier bills it holds. */
export function breezeDocs(db: MoneyDb): BreezeDoc[] {
  const client = (id: string) => db.clients.find((c) => c.id === id)?.name ?? '';
  const out: BreezeDoc[] = [];
  for (const i of db.invoices) if (i.status === 'Sent' || i.status === 'Paid')
    out.push({ id: i.id, number: i.number, kind: 'invoice', customer: client(i.clientId), date: i.issueDate, amount: r2(invoiceTotals(i).total), paid: i.status === 'Paid', href: `/billing/${i.id}` });
  for (const p of db.payApps) if (p.status !== 'Draft') {
    const job = db.jobs.find((j) => j.id === p.jobId);
    if (!job) continue;
    out.push({ id: p.id, number: p.number, kind: 'payapp', customer: client(p.clientId), date: p.issueDate, amount: r2(payAppMath(db, job, p).currentDue), paid: p.status === 'Paid', href: `/billing/payapps/${p.id}` });
  }
  for (const b of db.bills) out.push({ id: b.id, number: b.invoiceNo, kind: 'bill', customer: b.supplier, date: b.date, amount: r2(b.amount), paid: b.status === 'Paid', href: `/purchasing` });
  return out;
}
const r2 = (n: number) => Math.round(n * 100) / 100;

export type FindingKind = 'missing_in_qb' | 'missing_in_breeze' | 'amount' | 'paid' | 'customer' | 'duplicate';
export interface Finding { kind: FindingKind; number: string; text: string; breeze?: BreezeDoc; qb?: QbDoc }
export interface Reconciliation { matched: number; findings: Finding[]; breezeTotal: number; qbTotal: number; skipped: number; billsCompared: boolean }

/** Compares Breeze with a QuickBooks export. Bills are compared only when the file has bill rows. */
export function reconcile(db: MoneyDb, qb: QbRead): Reconciliation {
  const billsCompared = qb.docs.some((d) => d.kind === 'bill');
  const ours = breezeDocs(db).filter((d) => d.kind !== 'bill' || billsCompared);
  const qbKey = (d: QbDoc) => `${d.kind}:${d.number.toLowerCase()}`;
  const ourKey = (d: BreezeDoc) => `${d.kind === 'bill' ? 'bill' : 'invoice'}:${d.number.toLowerCase()}`;
  const theirs = new Map(qb.docs.map((d) => [qbKey(d), d]));
  const findings: Finding[] = qb.duplicates.map((n) => ({ kind: 'duplicate', number: n, text: `${n} is in QuickBooks more than once. One copy is probably a double entry.` }));
  let matched = 0;
  const seen = new Set<string>();
  for (const b of ours) {
    const k = ourKey(b);
    seen.add(k);
    const q = theirs.get(k);
    if (!q) { findings.push({ kind: 'missing_in_qb', number: b.number, breeze: b, text: `${b.number} (${b.customer}, ${usd(b.amount)}) is in Breeze but not in QuickBooks.` }); continue; }
    let ok = true;
    if (Math.abs(q.amount - b.amount) > 0.01) { ok = false; findings.push({ kind: 'amount', number: b.number, breeze: b, qb: q, text: `${b.number}: Breeze says ${usd(b.amount)}, QuickBooks says ${usd(q.amount)} (${usd(r2(q.amount - b.amount))} apart).` }); }
    if (q.balance !== null) {
      if (b.paid && q.balance > 0.01) { ok = false; findings.push({ kind: 'paid', number: b.number, breeze: b, qb: q, text: `${b.number} is paid in Breeze but QuickBooks still shows ${usd(q.balance)} open.` }); }
      else if (!b.paid && Math.abs(q.balance) <= 0.01 && q.amount > 0) { ok = false; findings.push({ kind: 'paid', number: b.number, breeze: b, qb: q, text: `${b.number} is paid in QuickBooks but still open in Breeze. Record the payment in Breeze.` }); }
    }
    if (q.customer && b.customer && norm(q.customer) !== norm(b.customer) && !norm(q.customer).includes(norm(b.customer)) && !norm(b.customer).includes(norm(q.customer))) {
      ok = false; findings.push({ kind: 'customer', number: b.number, breeze: b, qb: q, text: `${b.number} is for ${b.customer} in Breeze but ${q.customer} in QuickBooks.` });
    }
    if (ok) matched++;
  }
  for (const q of qb.docs) if (!seen.has(qbKey(q)))
    findings.push({ kind: 'missing_in_breeze', number: q.number, qb: q, text: `${q.number} (${q.customer || 'no name'}, ${usd(q.amount)}) is in QuickBooks but not in Breeze.` });
  return { matched, findings, breezeTotal: r2(ours.reduce((a, d) => a + d.amount, 0)), qbTotal: r2(qb.docs.filter((d) => d.kind === 'invoice' || billsCompared).reduce((a, d) => a + d.amount, 0)), skipped: qb.skipped, billsCompared };
}
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export interface Issue { kind: 'double_billed' | 'duplicate_number' | 'duplicate_bill' | 'overlap_time' | 'duplicate_time' | 'service_link' | 'paid_no_date'; text: string; href: string }

/** Breeze's own records: the same work billed twice, duplicate numbers and bills, overlapping or duplicate time, and broken links. */
export function integrityIssues(db: Pick<Database, 'invoices' | 'bills' | 'timeEntries' | 'members' | 'serviceCalls' | 'payApps'>): Issue[] {
  const out: Issue[] = [];
  const live = db.invoices.filter((i) => i.status !== 'Void');
  // The same billable record (a change order, T&M ticket, service call…) on two live invoices.
  const byRef = new Map<string, Invoice[]>();
  for (const i of live) for (const ref of new Set(i.lines.map((l) => l.ref).filter(Boolean) as string[])) byRef.set(ref, [...(byRef.get(ref) ?? []), i]);
  for (const [ref, invs] of byRef) if (invs.length > 1)
    out.push({ kind: 'double_billed', text: `${ref.split(':')[0]} ${ref.split(':')[1]} is billed on ${invs.map((i) => i.number).join(' and ')}.`, href: `/billing/${invs[1].id}` });
  const dupNo = <T extends { number: string; id: string }>(xs: T[], path: (x: T) => string, what: string) => {
    const m = new Map<string, T[]>();
    for (const x of xs) m.set(x.number.toLowerCase(), [...(m.get(x.number.toLowerCase()) ?? []), x]);
    for (const [, g] of m) if (g.length > 1) out.push({ kind: 'duplicate_number', text: `${g.length} ${what} share the number ${g[0].number}.`, href: path(g[1]) });
  };
  dupNo(db.invoices as Invoice[], (x) => `/billing/${x.id}`, 'invoices');
  dupNo(db.payApps as PayApp[], (x) => `/billing/payapps/${x.id}`, 'pay applications');
  const bills = new Map<string, SupplierBill[]>();
  for (const b of db.bills) { const k = `${b.supplier.toLowerCase().trim()}|${b.invoiceNo.toLowerCase().trim()}`; bills.set(k, [...(bills.get(k) ?? []), b]); }
  for (const [, g] of bills) if (g.length > 1) out.push({ kind: 'duplicate_bill', text: `${g[0].supplier} bill ${g[0].invoiceNo} was entered ${g.length} times.`, href: '/purchasing' });
  for (const i of db.invoices) if (i.status === 'Paid' && !i.paidAt) out.push({ kind: 'paid_no_date', text: `${i.number} is marked paid with no payment date.`, href: `/billing/${i.id}` });
  // Time: exact duplicates, then overlaps (each pair once).
  const name = (id: string) => db.members.find((m) => m.id === id)?.name ?? 'Someone';
  const live2 = db.timeEntries.filter((t) => t.status !== 'Rejected');
  const pairs = new Set<string>();
  for (const t of live2) for (const o of overlapping(live2, t)) {
    const key = [t.id, o.id].sort().join('|');
    if (pairs.has(key)) continue;
    pairs.add(key);
    const same = (a: TimeEntry, b: TimeEntry) => a.date === b.date && a.start === b.start && a.end === b.end;
    out.push(same(t, o)
      ? { kind: 'duplicate_time', text: `${name(t.memberId)} has the same time twice on ${t.date} (#${t.number} and #${o.number}).`, href: `/time/${o.id}` }
      : { kind: 'overlap_time', text: `${name(t.memberId)}'s entries #${t.number} and #${o.number} overlap on ${t.date}.`, href: `/time/${o.id}` });
  }
  for (const c of db.serviceCalls ?? []) {
    if (c.status === 'Invoiced' && !(c.invoiceId && live.some((i) => i.id === c.invoiceId)))
      out.push({ kind: 'service_link', text: `Service call ${c.number} is marked invoiced but its invoice is gone or void.`, href: `/service/${c.id}` });
  }
  return out;
}
