// Invoice and AIA G702/G703 PDFs, built with pdfkit. Opened from the share link the client gets by email.
import PDFDocument from 'pdfkit';
import type { Client, Company, Invoice, Job, PayApp, Project } from '@shared/types';
import { invoiceTotals, type PayAppMath } from '@shared/calc';

const money = (n: number) => (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const date = (s?: string | null) => (s ? new Date(s.slice(0, 10) + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const INK = '#0f172a', MUTED = '#64748b', LINE = '#e2e8f0', ACCENT = '#1d4ed8';

function done(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((res, rej) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => res(Buffer.concat(chunks)));
    doc.on('error', rej);
    doc.end();
  });
}

function header(doc: PDFKit.PDFDocument, company: Company, title: string, sub: string) {
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(16).text(company.name, 50, 50);
  doc.font('Helvetica').fontSize(9).fillColor(MUTED)
    .text([company.address, [company.city, company.state, company.zip].filter(Boolean).join(', ')].filter(Boolean).join('\n'))
    .text([company.phone, company.email].filter(Boolean).join('  ·  '))
    .text(company.licenseNo ? `License ${company.licenseNo}` : '');
  doc.font('Helvetica-Bold').fontSize(20).fillColor(ACCENT).text(title, 300, 50, { width: 262, align: 'right' });
  doc.font('Helvetica').fontSize(10).fillColor(INK).text(sub, 300, 76, { width: 262, align: 'right' });
}

/** A simple table that breaks across pages. */
function table(doc: PDFKit.PDFDocument, cols: { label: string; width: number; align?: 'left' | 'right' }[], rows: string[][], y: number, size = 9, x0 = 50) {
  const drawHead = (yy: number) => {
    let x = x0;
    doc.font('Helvetica-Bold').fontSize(size - 1).fillColor(MUTED);
    for (const c of cols) { doc.text(c.label, x + 2, yy, { width: c.width - 4, align: c.align ?? 'left' }); x += c.width; }
    doc.moveTo(x0, yy + 14).lineTo(x0 + cols.reduce((a, c) => a + c.width, 0), yy + 14).strokeColor(LINE).stroke();
    return yy + 18;
  };
  y = drawHead(y);
  doc.font('Helvetica').fontSize(size).fillColor(INK);
  for (const r of rows) {
    const h = Math.max(...r.map((cell, i) => doc.heightOfString(cell, { width: cols[i].width - 4 }))) + 6;
    if (y + h > doc.page.height - 70) { doc.addPage(); y = drawHead(50); doc.font('Helvetica').fontSize(size).fillColor(INK); }
    let x = x0;
    r.forEach((cell, i) => { doc.text(cell, x + 2, y + 2, { width: cols[i].width - 4, align: cols[i].align ?? 'left' }); x += cols[i].width; });
    y += h;
    doc.moveTo(x0, y).lineTo(x0 + cols.reduce((a, c) => a + c.width, 0), y).strokeColor(LINE).stroke();
  }
  return y;
}

function totals(doc: PDFKit.PDFDocument, rows: [string, string, boolean?][], y: number) {
  for (const [label, value, bold] of rows) {
    if (y > doc.page.height - 70) { doc.addPage(); y = 50; }
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 10).fillColor(INK);
    doc.text(label, 300, y, { width: 160, align: 'right' }).text(value, 462, y, { width: 100, align: 'right' });
    y += bold ? 18 : 15;
  }
  return y;
}

export function invoicePdf(inv: Invoice, company: Company, client: Client, job?: Job | null) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 50, info: { Title: `Invoice ${inv.number}`, Author: company.name } });
  header(doc, company, 'INVOICE', `${inv.number}\nIssued ${date(inv.issueDate)}\nDue ${date(inv.dueDate)}${inv.status === 'Paid' ? `\nPAID ${date(inv.paidAt)}` : inv.status === 'Void' ? '\nVOID' : ''}`);
  doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED).text('BILL TO', 50, 150);
  doc.font('Helvetica').fontSize(10).fillColor(INK).text([client.name, client.contactName, client.address, client.email].filter(Boolean).join('\n'), 50, 163);
  if (job) { doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED).text('JOB', 320, 150); doc.font('Helvetica').fontSize(10).fillColor(INK).text(`${job.number} ${job.name}\n${job.siteAddress}`, 320, 163, { width: 240 }); }
  let y = table(doc, [{ label: 'Description', width: 282 }, { label: 'Qty', width: 60, align: 'right' }, { label: 'Price', width: 85, align: 'right' }, { label: 'Amount', width: 85, align: 'right' }],
    inv.lines.map((l) => [l.description, String(l.qty), money(l.unitPrice), money(l.qty * l.unitPrice)]), 240);
  const t = invoiceTotals(inv);
  y = totals(doc, [['Subtotal', money(t.subtotal)], [`Tax (${inv.taxPct}%)`, money(t.tax)], ['Total due', money(t.total), true]], y + 12);
  if (inv.notes) doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(inv.notes, 50, y + 20, { width: 512 });
  return done(doc);
}

/** G702 summary page plus G703 continuation sheet. */
export function payAppPdf(p: PayApp, m: PayAppMath, company: Company, client: Client, job: Job, project: Project) {
  const doc = new PDFDocument({ size: 'LETTER', layout: 'landscape', margin: 40, info: { Title: `Pay application ${p.number}`, Author: company.name } });
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(14).text('APPLICATION AND CERTIFICATE FOR PAYMENT', 40, 40);
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text('Formatted like AIA Document G702', 40, 58);
  const info: [string, string][] = [
    ['To owner / GC', client.name], ['Project', `${project.name}\n${job.siteAddress}`], ['From contractor', company.name],
    ['Application no.', String(p.appNo)], ['Period to', date(p.periodTo)], ['Application date', date(p.issueDate)], ['Contract for', `${job.number} ${job.name}`],
  ];
  let y = 80;
  info.forEach(([k, v], i) => {
    const x = i < 3 ? 40 : 420, yy = i < 3 ? y + i * 34 : y + (i - 3) * 20;
    doc.font('Helvetica-Bold').fontSize(8).fillColor(MUTED).text(k.toUpperCase(), x, yy);
    doc.font('Helvetica').fontSize(10).fillColor(INK).text(v, x + 110, yy, { width: 240 });
  });
  y = 200;
  const rows: [string, string, boolean?][] = [
    ['1. Original contract sum', money(m.original)], ['2. Net change by change orders', money(m.changeOrders)], ['3. Contract sum to date', money(m.contractSum)],
    ['4. Total completed and stored to date', money(m.completed)], [`5. Retainage (${p.releaseRetainage ? 'released' : p.retainagePct + '%'})`, money(m.retainage)],
    ['6. Total earned less retainage', money(m.earnedLessRetainage)], ['7. Less previous certificates for payment', money(m.previousCertificates)],
    ['8. CURRENT PAYMENT DUE', money(m.currentDue), true], ['9. Balance to finish, including retainage', money(m.balanceToFinish)],
  ];
  for (const [k, v, b] of rows) {
    doc.font(b ? 'Helvetica-Bold' : 'Helvetica').fontSize(b ? 12 : 10).fillColor(INK).text(k, 40, y, { width: 360 }).text(v, 400, y, { width: 160, align: 'right' });
    y += b ? 24 : 19;
  }
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`Status: ${p.status}${p.paidAt ? `, paid ${date(p.paidAt)}` : ''}. Due ${date(p.dueDate)}.`, 40, y + 10);
  if (p.notes) doc.text(p.notes, 40, y + 26, { width: 520 });
  doc.font('Helvetica').fontSize(9).fillColor(INK).text('Contractor signature: ____________________________   Date: ____________', 40, doc.page.height - 90);

  doc.addPage();
  doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text('CONTINUATION SHEET', 40, 40);
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`Formatted like AIA Document G703 · Application ${p.appNo} · Period to ${date(p.periodTo)}`, 40, 57);
  // Columns must fit within the landscape margins (792pt page, 40pt margin each side = 712pt usable).
  const W = [35, 165, 75, 75, 75, 75, 35, 75, 65];
  const cols: { label: string; width: number; align?: 'left' | 'right' }[] = [
    { label: 'Item', width: W[0] }, { label: 'Description of work', width: W[1] }, { label: 'Scheduled value', width: W[2], align: 'right' },
    { label: 'Previous', width: W[3], align: 'right' }, { label: 'This period', width: W[4], align: 'right' }, { label: 'Completed to date', width: W[5], align: 'right' },
    { label: '%', width: W[6], align: 'right' }, { label: 'Balance to finish', width: W[7], align: 'right' }, { label: 'Retainage', width: W[8], align: 'right' },
  ];
  const tbl = table(doc, cols, m.rows.map((r) => [r.line.item, r.line.description, money(r.line.scheduledValue), money(r.previous), money(r.thisPeriod), money(r.completed), r.pct.toFixed(1), money(r.balance), money(r.retainage)]), 78, 8, 40);
  const sum = (f: (r: PayAppMath['rows'][number]) => number) => money(m.rows.reduce((a, r) => a + f(r), 0));
  doc.font('Helvetica-Bold').fontSize(8).fillColor(INK);
  let x = 40;
  ['', 'Totals', sum((r) => r.line.scheduledValue), sum((r) => r.previous), sum((r) => r.thisPeriod), sum((r) => r.completed), '', sum((r) => r.balance), money(m.retainage)]
    .forEach((v, i) => { doc.text(v, x + 2, tbl + 4, { width: W[i] - 4, align: i > 1 ? 'right' : 'left' }); x += W[i]; });
  return done(doc);
}
