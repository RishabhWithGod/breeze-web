import { Link, useParams } from 'react-router-dom';
import { Printer, FileText, Send } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import { estimateTotals, lineLaborHours } from '@/api/calc';
import { useLookup } from '@/lib/useLookup';
import { Badge, Empty, PageHeader } from '@/components/ui';
import { addDays, fmtAddress, fmtDate, fmtPhone, money, today } from '@/lib/format';
import { emptyProposal } from './EstimateExtras';
import logo from '@/assets/breeze-logo.png';

/** The bid proposal the GC receives: price, scope, inclusions, exclusions, clarifications and alternates. */
export default function ProposalPage() {
  const { id = '' } = useParams();
  const L = useLookup();
  const { data: account } = useAccount();
  const e = useList('estimates').data.find((x) => x.id === id);
  const send = useAction(api.estimates.setStatus, { success: 'Marked as sent' });
  if (!e || !account) return <div className="page"><Empty icon={<FileText />} title="Estimate not found" action={<Link className="btn btn-secondary" to="/estimates">Back to estimates</Link>} /></div>;
  const p = e.proposal ?? emptyProposal();
  const t = estimateTotals(e);
  const k = t.cost ? t.total / t.cost : 1;
  const project = L.project(e.projectId);
  const client = L.clientOfProject(e.projectId);
  const co = account.company;
  const bySystem = [...new Set(e.lines.map((l) => l.section))].map((s) => ({ s, v: e.lines.filter((l) => l.section === s).reduce((a, l) => a + (l.qty * l.unitCost + lineLaborHours(l) * e.laborRate) * k, 0) }));
  const date = e.sentAt ?? today();
  return (
    <div className="page" style={{ maxWidth: 980 }}>
      <PageHeader crumbs={[['Estimates', '/estimates'], [e.number, `/estimates/${e.id}`], ['Proposal']]} title={`Proposal for ${project?.name}`} badge={<Badge>{e.status}</Badge>}
        actions={<>
          <Link className="btn btn-secondary" to={`/estimates/${e.id}`}>Edit proposal</Link>
          {e.status === 'Draft' && <button className="btn btn-secondary" onClick={() => send.run(e.id, 'Sent')}><Send size={15} />Mark as sent</button>}
          <button className="btn btn-primary" onClick={() => window.print()}><Printer size={15} />Print / PDF</button>
        </>} />
      <div className="card proposal">
        <div className="prop-band">
          <div><h2>{co.name}</h2><div className="small">{fmtAddress(co)}{fmtAddress(co) && <br />}{[fmtPhone(co.phone), co.email, co.licenseNo ? `License ${co.licenseNo}` : ''].filter(Boolean).join(' · ')}</div></div>
          <div className="right"><div className="prop-word">Proposal</div><div className="small">{e.number} · {fmtDate(date)}<br />Valid until {fmtDate(addDays(date, p.validDays))}</div></div>
        </div>
        <div className="prop-total">
          <div><span>Total base bid</span><b>{money(t.total)}</b></div>
          <div className="grid g2" style={{ gap: 24, flex: 1 }}>
            <div><div className="muted small">Submitted to</div><b>{client?.name}</b><div className="small">{client?.contactName}<br />{client?.email}</div></div>
            <div><div className="muted small">Project</div><b>{project?.name}</b><div className="small">{project?.address}{e.dueDate && <><br />Bid due {fmtDate(e.dueDate)}</>}</div></div>
          </div>
        </div>
        <h3>Scope of work</h3>
        <p>{p.scope || `Electrical work for ${project?.name} as described below.`}</p>
        <h3>Base bid</h3>
        <table className="table"><tbody>
          {bySystem.map((r) => <tr key={r.s}><td>{r.s}</td><td className="num">{money(r.v)}</td></tr>)}
          {t.tax > 0 && <tr><td>Sales tax</td><td className="num">{money(t.tax)}</td></tr>}
        </tbody><tfoot><tr><td>Total base bid</td><td className="num" style={{ fontSize: 17 }}>{money(t.total)}</td></tr></tfoot></table>
        {p.alternates.length > 0 && <>
          <h3>Alternates</h3>
          <table className="table"><tbody>{p.alternates.map((a, i) => <tr key={a.id}><td>Alternate {i + 1}: {a.description}</td><td className="num">{a.amount < 0 ? `Deduct ${money(-a.amount)}` : `Add ${money(a.amount)}`}</td></tr>)}</tbody></table>
        </>}
        <div className="grid g2">
          <div><h3>Inclusions</h3><ul>{p.inclusions.filter(Boolean).map((x, i) => <li key={i}>{x}</li>)}</ul></div>
          <div><h3>Exclusions</h3><ul>{p.exclusions.filter(Boolean).map((x, i) => <li key={i}>{x}</li>)}</ul></div>
        </div>
        {p.clarifications.filter(Boolean).length > 0 && <><h3>Clarifications</h3><ul>{p.clarifications.filter(Boolean).map((x, i) => <li key={i}>{x}</li>)}</ul></>}
        <div className="grid g2 mt24" style={{ gap: 40 }}>
          <div className="pa-sign"><span>{account.user.name}, {co.name}</span><span>Date</span></div>
          <div className="pa-sign"><span>Accepted by, {client?.name}</span><span>Date</span></div>
        </div>
        <div className="row mt24 muted small" style={{ gap: 8 }}><img src={logo} alt="" style={{ height: 18, filter: 'grayscale(1)', opacity: 0.6 }} />Prepared with Breeze.Ai</div>
      </div>
    </div>
  );
}
