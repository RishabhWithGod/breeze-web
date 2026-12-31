// QuickBooks reconciliation and Breeze's own money and time checks (pure functions shared with the web app).
import { describe, expect, it } from 'vitest';
import { integrityIssues, money, parseCsv, readQuickBooks, reconcile } from '@shared/reconcile';
import type { Database, Invoice, SupplierBill, TimeEntry } from '@shared/types';

const inv = (id: string, number: string, amount: number, status: Invoice['status'], extra: Partial<Invoice> = {}): Invoice =>
  ({ id, number, clientId: 'c1', jobId: null, lines: [{ id: 'l', description: 'Work', qty: 1, unitPrice: amount }], taxPct: 0, issueDate: '2026-11-01', dueDate: '2026-12-01', status, notes: '', ...extra });
const db = (invoices: Invoice[], bills: SupplierBill[] = []) => ({
  invoices, bills, payApps: [], jobs: [], changeOrders: [], clients: [{ id: 'c1', name: 'Corner Mart Stores' }],
}) as unknown as Pick<Database, 'invoices' | 'payApps' | 'bills' | 'clients' | 'jobs' | 'changeOrders'>;

describe('reading QuickBooks files', () => {
  it('reads quotes, commas and money formats', () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\n')).toEqual([['a', 'b, c', 'say "hi"'], ['1', '2', '3']]);
    expect(money('$1,234.50')).toBe(1234.5);
    expect(money('(200.00)')).toBe(-200);
    expect(money('Total')).toBeNull();
  });
  it('finds the header under a report title and skips totals and payments', () => {
    const r = readQuickBooks([
      'Breeze Electric', 'Invoice List', 'November 2026', '',
      'Date,Transaction Type,Num,Name,Due Date,Amount,Open Balance',
      '11/01/2026,Invoice,1001,Corner Mart Stores,12/01/2026,"1,000.00",0.00',
      '11/02/2026,Invoice,1002,Corner Mart Stores,12/02/2026,500.00,500.00',
      '11/03/2026,Payment,,Corner Mart Stores,,-1000.00,',
      'TOTAL,,,,,"1,500.00",500.00',
    ].join('\n'));
    expect(r.format).toBe('report');
    expect(r.docs.map((d) => [d.number, d.amount, d.balance])).toEqual([['1001', 1000, 0], ['1002', 500, 500]]);
    expect(r.skipped).toBe(2);
  });
  it('adds up line rows in an import file and flags real duplicates in a report', () => {
    const imp = readQuickBooks('InvoiceNo,Customer,InvoiceDate,ItemAmount\n1001,A,11/01/2026,600\n1001,A,11/01/2026,400\n');
    expect(imp.docs[0].amount).toBe(1000);
    expect(imp.duplicates).toEqual([]);
    const rep = readQuickBooks('Num,Name,Amount\n1001,A,1000\n1001,A,1000\n');
    expect(rep.duplicates).toEqual(['1001']);
  });
  it('refuses a file with no number and amount columns', () => {
    expect(() => readQuickBooks('Name,Email\nA,a@x.example\n')).toThrow(/invoice number and amount/);
  });
});

describe('reconciling', () => {
  const ours = db([inv('i1', '1001', 1000, 'Paid', { paidAt: '2026-11-10' }), inv('i2', '1002', 500, 'Sent'), inv('i3', '1003', 250, 'Sent'), inv('i4', '1004', 90, 'Draft')]);
  it('matches, and lists each kind of difference', () => {
    const qb = readQuickBooks([
      'Num,Name,Amount,Open Balance',
      '1001,Corner Mart Stores,1000.00,1000.00', // paid in Breeze, open in QuickBooks
      '1002,Someone Else LLC,550.00,550.00', // wrong amount and customer
      '9999,Corner Mart Stores,75.00,75.00', // not in Breeze
    ].join('\n'));
    const r = reconcile(ours, qb);
    const kinds = r.findings.map((f) => `${f.number}:${f.kind}`).sort();
    expect(kinds).toEqual(['1001:paid', '1002:amount', '1002:customer', '1003:missing_in_qb', '9999:missing_in_breeze']);
    expect(r.matched).toBe(0);
    expect(r.breezeTotal).toBe(1750); // the draft is left out
  });
  it('is clean when QuickBooks agrees, and spots money paid in QuickBooks only', () => {
    const qb = readQuickBooks('Num,Name,Amount,Open Balance\n1001,Corner Mart,1000,0\n1002,Corner Mart Stores,500,0\n1003,Corner Mart Stores,250,250\n');
    const r = reconcile(ours, qb);
    expect(r.matched).toBe(2);
    expect(r.findings.map((f) => `${f.number}:${f.kind}`)).toEqual(['1002:paid']);
  });
  it('compares bills only when the file has bill rows', () => {
    const withBill = db([], [{ id: 'b1', jobId: 'j', poId: null, supplier: 'City Electric', invoiceNo: 'CE-1', costCode: 'M', date: '2026-11-01', dueDate: '2026-12-01', amount: 300, status: 'Open' }]);
    expect(reconcile(withBill, readQuickBooks('Num,Name,Amount\n')).findings).toEqual([]);
    const r = reconcile(withBill, readQuickBooks('Transaction Type,Num,Name,Amount\nBill,CE-1,City Electric,310\n'));
    expect(r.findings.map((f) => f.kind)).toEqual(['amount']);
  });
});

describe('Breeze checks', () => {
  const t = (id: string, number: number, start: string, end: string): TimeEntry =>
    ({ id, number, memberId: 'm1', jobId: 'j1', taskId: null, date: '2026-11-20', start, end, breakMin: 0, status: 'Approved', notes: '' }) as unknown as TimeEntry;
  it('finds double billing, repeated numbers, duplicate bills, time problems and broken service links', () => {
    const a = inv('i1', '1001', 100, 'Sent'), b = inv('i2', '1001', 100, 'Sent');
    a.lines[0].ref = 'changeOrder:co-1'; b.lines[0].ref = 'changeOrder:co-1';
    const bill = { id: 'b1', jobId: 'j', poId: null, supplier: 'City Electric', invoiceNo: 'CE-1', costCode: 'M', date: '2026-11-01', dueDate: '2026-12-01', amount: 300, status: 'Open' } as SupplierBill;
    const issues = integrityIssues({
      invoices: [a, b, inv('i3', '1003', 5, 'Paid'), inv('i4', '1004', 5, 'Void')],
      bills: [bill, { ...bill, id: 'b2', supplier: 'city electric ' }],
      payApps: [],
      timeEntries: [t('t1', 1, '07:00', '15:00'), t('t2', 2, '07:00', '15:00'), t('t3', 3, '14:00', '16:00')],
      members: [{ id: 'm1', name: 'Sam Rivera' }] as Database['members'],
      serviceCalls: [{ id: 's1', number: 'SC-0001', status: 'Invoiced', invoiceId: 'i4' }] as unknown as Database['serviceCalls'],
    });
    const kinds = issues.map((x) => x.kind).sort();
    expect(kinds).toEqual(['double_billed', 'duplicate_bill', 'duplicate_number', 'duplicate_time', 'overlap_time', 'overlap_time', 'paid_no_date', 'service_link']);
    expect(issues.find((x) => x.kind === 'duplicate_time')!.text).toContain('Sam Rivera');
  });
  it('finds nothing in clean records', () => {
    expect(integrityIssues({ invoices: [inv('i1', '1001', 100, 'Sent')], bills: [], payApps: [], timeEntries: [], members: [], serviceCalls: [] })).toEqual([]);
  });
});
