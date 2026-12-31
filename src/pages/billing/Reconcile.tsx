// Reconcile: compare Breeze with a report exported from QuickBooks, and check Breeze's own money and time records
// for double billing, duplicates and broken links. Read-only: it lists what to fix and links to each record.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, FileSpreadsheet, Scale, Upload } from 'lucide-react';
import { useSnapshot } from '@/api/hooks';
import { integrityIssues, readQuickBooks, reconcile, type FindingKind, type QbRead } from '@/api/reconcile';
import { invoicesCsv } from '@/lib/quickbooks';
import { useRole } from '@/lib/role';
import { Badge, Card, Empty, PageHeader, Stat } from '@/components/ui';
import { money } from '@/lib/format';

const KIND: Record<FindingKind, [string, string]> = {
  missing_in_qb: ['Not in QuickBooks', 'warn'], missing_in_breeze: ['Not in Breeze', 'warn'], amount: ['Amount differs', 'danger'],
  paid: ['Paid status differs', 'warn'], customer: ['Customer differs', 'info'], duplicate: ['Duplicate in QuickBooks', 'danger'],
};

export default function Reconcile() {
  const { data: db } = useSnapshot();
  const { field } = useRole();
  const [file, setFile] = useState<{ name: string; read: QbRead } | null>(null);
  const [err, setErr] = useState('');
  const issues = useMemo(() => (db ? integrityIssues(db) : []), [db]);
  const result = useMemo(() => (db && file ? reconcile(db, file.read) : null), [db, file]);
  if (field) return <div className="page"><Empty icon={<Scale />} title="Reconciling is done by the office" /></div>;
  if (!db) return <div className="page"><p className="muted">Loading…</p></div>;

  const load = (name: string, text: string) => {
    setErr('');
    try { setFile({ name, read: readQuickBooks(text) }); } catch (e) { setFile(null); setErr((e as Error).message); }
  };

  return (
    <div className="page">
      <PageHeader crumbs={[['Billing', '/billing'], ['Reconcile']]} title="Reconcile"
        sub="Check Breeze against QuickBooks, and check Breeze's own records for double billing and duplicates. Nothing here changes a record." />

      <Card title="Breeze checks" sub="Runs on every visit: the same work on two invoices, repeated invoice or bill numbers, overlapping or duplicate time, paid invoices with no date, and service calls whose invoice is gone.">
        {issues.length ? <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>{issues.map((x, i) => <li key={i} className="row" style={{ gap: 8, padding: '6px 0' }}>
          <AlertTriangle size={15} style={{ color: 'var(--warn)', flexShrink: 0 }} /><span>{x.text} <Link to={x.href}>Open</Link></span>
        </li>)}</ul> : <div className="row" style={{ gap: 8 }}><CheckCircle2 size={16} style={{ color: 'var(--ok)' }} /><span>No double billing, duplicates or broken links found.</span></div>}
      </Card>

      <Card className="mt16" title="Compare with QuickBooks" sub="In QuickBooks, open Reports > Invoice List (or Transaction List by Customer), pick the dates, then Export to CSV. Upload that file here. Bills are compared when the file has bill rows.">
        <div className="row wrap" style={{ gap: 10 }}>
          <label className="btn btn-primary"><Upload size={15} />Upload QuickBooks CSV
            <input type="file" accept=".csv,text/csv" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (f) load(f.name, await f.text()); e.target.value = ''; }} />
          </label>
          <button className="btn btn-secondary" onClick={() => load('Breeze invoice export', invoicesCsv(db))} title="Checks the file Breeze exports for QuickBooks against Breeze itself"><FileSpreadsheet size={15} />Check Breeze's own export</button>
        </div>
        {err && <div className="alert warn mt8">{err}</div>}
        {file && <div className="muted small mt8">{file.name}: {file.read.docs.length} documents read{file.read.skipped ? `, ${file.read.skipped} rows skipped (totals, payments, credit memos or blank)` : ''}.</div>}
      </Card>

      {result && <>
        <div className="grid g4 mt16">
          <Stat label="Matched" value={result.matched} tone="ok" />
          <Stat label="To look at" value={result.findings.length} tone={result.findings.length ? 'warn' : 'ok'} />
          <Stat label="Breeze total" value={money(result.breezeTotal)} />
          <Stat label="QuickBooks total" value={money(result.qbTotal)} delta={Math.abs(result.breezeTotal - result.qbTotal) > 0.01 ? `${money(result.qbTotal - result.breezeTotal)} apart` : 'Same'} tone={Math.abs(result.breezeTotal - result.qbTotal) > 0.01 ? 'warn' : undefined} />
        </div>
        <Card pad={false} className="mt16" title="Differences">
          {result.findings.length ? <div className="table-wrap"><table className="table">
            <thead><tr><th>Number</th><th>What</th><th>Details</th><th /></tr></thead>
            <tbody>{result.findings.map((f, i) => <tr key={i}>
              <td className="strong nowrap">{f.number}</td>
              <td><Badge tone={KIND[f.kind][1]}>{KIND[f.kind][0]}</Badge></td>
              <td>{f.text}</td>
              <td>{f.breeze && <Link to={f.breeze.href}>Open</Link>}</td>
            </tr>)}</tbody>
          </table></div> : <Empty icon={<CheckCircle2 />} title="Everything matches">Every sent and paid invoice and pay application in Breeze is in the file with the same amount{result.billsCompared ? ', and so is every bill' : ''}.</Empty>}
        </Card>
      </>}
    </div>
  );
}
