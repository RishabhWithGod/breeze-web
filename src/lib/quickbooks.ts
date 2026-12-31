// QuickBooks Online CSV exports. These match QBO's import templates (Settings > Import data), so the office can move
// customers, invoices and supplier bills over today. A live sync needs an Intuit developer app and a backend for OAuth.
import type { Database } from '@/api/types';
import { invoiceTotals, payAppMath } from '@/api/calc';

const cell = (v: string | number) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const csv = (head: string[], rows: (string | number)[][]) => [head, ...rows].map((r) => r.map(cell).join(',')).join('\n');
const us = (iso: string) => { const [y, m, d] = iso.split('-'); return `${m}/${d}/${y}`; };

export function customersCsv(db: Database) {
  return csv(['Name', 'Company', 'Email', 'Phone', 'Billing Address', 'Notes'],
    db.clients.map((c) => [c.name, c.name, c.email, c.phone, c.address, c.contactName ? `Contact: ${c.contactName}` : '']));
}

/** Invoices and pay applications. A pay app goes over as one invoice for the current payment due, with retainage in the memo. */
export function invoicesCsv(db: Database) {
  const head = ['InvoiceNo', 'Customer', 'InvoiceDate', 'DueDate', 'Item(Product/Service)', 'ItemDescription', 'ItemQuantity', 'ItemRate', 'ItemAmount', 'Memo'];
  const client = (id: string) => db.clients.find((c) => c.id === id)?.name ?? '';
  const rows: (string | number)[][] = [];
  for (const i of db.invoices.filter((x) => x.status !== 'Draft' && x.status !== 'Void')) {
    for (const l of i.lines) rows.push([i.number, client(i.clientId), us(i.issueDate), us(i.dueDate), 'Electrical services', l.description, l.qty, l.unitPrice.toFixed(2), (l.qty * l.unitPrice).toFixed(2), i.notes]);
    const tax = invoiceTotals(i).tax;
    if (tax) rows.push([i.number, client(i.clientId), us(i.issueDate), us(i.dueDate), 'Sales tax', `Tax ${i.taxPct}%`, 1, tax.toFixed(2), tax.toFixed(2), '']);
  }
  for (const p of db.payApps.filter((x) => x.status !== 'Draft')) {
    const job = db.jobs.find((j) => j.id === p.jobId);
    if (!job) continue;
    const m = payAppMath(db, job, p);
    rows.push([p.number, client(p.clientId), us(p.issueDate), us(p.dueDate), 'Progress billing', `${job.name} pay application #${p.appNo}, period to ${us(p.periodTo)}`, 1, m.currentDue.toFixed(2), m.currentDue.toFixed(2),
      `Completed to date ${m.completed.toFixed(2)}; retainage held ${m.retainage.toFixed(2)}`]);
  }
  return csv(head, rows);
}

export function billsCsv(db: Database) {
  return csv(['BillNo', 'Supplier', 'BillDate', 'DueDate', 'Account', 'LineDescription', 'LineAmount', 'Class'],
    db.bills.map((b) => {
      const job = db.jobs.find((j) => j.id === b.jobId);
      const po = db.purchaseOrders.find((p) => p.id === b.poId);
      return [b.invoiceNo, b.supplier, us(b.date), us(b.dueDate), 'Job Materials', `${po ? po.number + ' · ' : ''}${b.costCode}`, b.amount.toFixed(2), job ? `${job.number} ${job.name}` : ''];
    }));
}

export function downloadText(name: string, text: string, type = 'text/csv') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
