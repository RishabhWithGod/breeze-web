// Compares a revised drawing's takeoff with the one it replaces: items added, removed and changed, panels and circuits
// that moved, the material and labor difference, and the lines on the earlier estimate it touches. Nothing priced
// changes here: the revision goes through its own review and sign-off, and the earlier estimate is kept. When the
// earlier estimate is already on a job, the difference can be drafted as a change order for review.
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { GitCompare, FileDiff } from 'lucide-react';
import api from '@/api';
import { useAccount, useAction, useList } from '@/api/hooks';
import { compareTakeoffs } from '@/api/revisions';
import { Badge, Card, Empty, PageHeader, Seg, Spinner, Stat } from '@/components/ui';
import { fmtDateTime, money, num, uid } from '@/lib/format';

export default function RevisionCompare() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const takeoffList = useList('takeoffs');
  const takeoffs = takeoffList.data;
  const estimates = useList('estimates').data;
  const commodities = useList('commodities').data;
  const account = useAccount().data;
  const rev = takeoffs.find((t) => t.id === id);
  const others = takeoffs.filter((t) => rev && t.projectId === rev.projectId && t.id !== rev.id);
  const [basePick, setBase] = useState<string | null>(null);
  const base = takeoffs.find((t) => t.id === (basePick ?? rev?.revisionOf)) ?? others.find((t) => t.status === 'Approved');
  const [show, setShow] = useState<'changes' | 'all'>('changes');
  const baseEst = estimates.find((e) => e.id === base?.estimateId);
  const rate = baseEst?.laborRate ?? account?.company.defaultLaborRate ?? 0;
  const impact = useMemo(() => (rev && base ? compareTakeoffs(base, rev, commodities, rate, baseEst) : null), [rev, base, commodities, rate, baseEst]);
  const draftCo = useAction(api.changeOrders.create, { success: (c) => `${c.number} drafted for review` });

  if (!rev && takeoffList.isLoading) return <div className="page"><Spinner small /></div>;
  if (!rev) return <div className="page"><Empty icon={<GitCompare />} title="Takeoff not found" action={<Link className="btn btn-secondary" to="/takeoffs">Back</Link>} /></div>;
  const crumbs: [string, string?][] = [['AI Takeoff', '/takeoffs'], [rev.fileName, `/takeoffs/${rev.id}`], ['Compare drawings']];
  if (!base || !impact) return <div className="page"><PageHeader crumbs={crumbs} title="Compare drawings" /><Card><Empty icon={<GitCompare />} title="Nothing to compare with">This drawing isn't linked to an earlier one on the same project. Upload revised drawings with <b>Upload a revised drawing</b> on the earlier takeoff.</Empty></Card></div>;

  const markup = baseEst?.markupPct ?? account?.company.defaultMarkupPct ?? 0;
  const sell = impact.cost * (1 + markup / 100);
  const rows = impact.rows.filter((r) => show === 'all' || r.kind !== 'same');
  const job = baseEst?.jobId;
  const makeCo = async () => {
    const lines = impact.rows.filter((r) => r.kind !== 'same' && r.delta);
    const c = await draftCo.run({
      jobId: job!, title: `Drawing revision ${rev.revision ?? ''}`.trim(), laborRate: rate, markupPct: markup, requestedBy: account?.user.name ?? '',
      reason: `Differences between ${base.fileName} and ${rev.fileName}${rev.revision ? ` (${rev.revision})` : ''}, from the takeoff compare. Review the quantities before sending.`,
      materials: lines.map((r) => ({ id: uid('m-'), description: `${r.delta > 0 ? 'Add' : 'Credit'}: ${r.name}`, qty: r.delta, unit: r.unit, unitCost: r.unitCost })),
      laborHours: Math.round(impact.laborHrs * 100) / 100,
    }, false);
    if (c) nav(`/change-orders/${c.id}`);
  };

  return (
    <div className="page">
      <PageHeader crumbs={crumbs} title="Compare drawings" badge={rev.revision ? <Badge tone="info">{rev.revision}</Badge> : undefined}
        sub={<>Earlier: <Link to={`/takeoffs/${base.id}`}>{base.fileName}</Link>{base.revision ? ` (${base.revision})` : ''} · uploaded {fmtDateTime(base.uploadedAt)}. Revised: {rev.fileName} · uploaded {fmtDateTime(rev.uploadedAt)}.</>}
        actions={others.length > 1 ? <select className="select" value={base.id} onChange={(e) => setBase(e.target.value)} aria-label="Compare with">
          {others.map((t) => <option key={t.id} value={t.id}>{t.fileName}{t.revision ? ` (${t.revision})` : ''}</option>)}
        </select> : null} />

      {rev.status !== 'Approved' && <div className="alert info"><FileDiff size={18} /><div>The revised takeoff isn't signed off yet, so items still waiting for review are counted here. Nothing on the earlier estimate changes until the revision is reviewed and signed off.</div></div>}

      <div className="mt16" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
        <Stat label="Items added" value={impact.added} />
        <Stat label="Items removed" value={impact.removed} />
        <Stat label="Quantities changed" value={impact.changed} />
        <Stat label="Material" value={`${impact.material >= 0 ? '+' : '−'}${money(Math.abs(impact.material))}`} />
        <Stat label="Labor" value={`${impact.laborHrs >= 0 ? '+' : '−'}${num(Math.abs(impact.laborHrs), 1)} hrs`} delta={`${money(Math.abs(impact.labor))} at ${money(rate)}/hr`} />
        <Stat label={`Price impact (with ${markup}% markup)`} value={`${sell >= 0 ? '+' : '−'}${money(Math.abs(sell))}`} tone={sell > 0 ? 'warn' : sell < 0 ? 'ok' : undefined} />
      </div>

      {(impact.panels.added.length + impact.panels.removed.length + impact.circuits.added.length + impact.circuits.removed.length + impact.circuits.moved) > 0 &&
        <Card title="Panels and circuits" className="mt16">
          {impact.panels.added.length > 0 && <div>New panels: <b>{impact.panels.added.join(', ')}</b></div>}
          {impact.panels.removed.length > 0 && <div>Panels no longer shown: <b>{impact.panels.removed.join(', ')}</b></div>}
          {impact.circuits.added.length > 0 && <div>New circuits: {impact.circuits.added.slice(0, 40).join(', ')}{impact.circuits.added.length > 40 ? '…' : ''}</div>}
          {impact.circuits.removed.length > 0 && <div>Circuits removed: {impact.circuits.removed.slice(0, 40).join(', ')}{impact.circuits.removed.length > 40 ? '…' : ''}</div>}
          {impact.circuits.moved > 0 && <div>{impact.circuits.moved} circuit description{impact.circuits.moved === 1 ? '' : 's'} changed</div>}
        </Card>}

      <div className="grid mt16" style={{ gridTemplateColumns: 'minmax(0,1.6fr) minmax(0,1fr)', alignItems: 'start' }}>
        <Card pad={false} title="Items" actions={<Seg value={show} onChange={setShow} options={[{ key: 'changes', label: 'Changes only' }, { key: 'all', label: 'Everything' }]} />}>
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Item</th><th>Change</th><th className="num">Before</th><th className="num">Now</th><th className="num">Material</th><th className="num">Labor hrs</th></tr></thead>
            <tbody>{rows.slice(0, 500).map((r) => <tr key={r.key}>
              <td>{r.name}{!r.unitCost && r.kind !== 'same' ? <div className="muted small">No price-list match, so $0</div> : null}</td>
              <td><Badge tone={r.kind === 'added' ? 'ok' : r.kind === 'removed' ? 'danger' : r.kind === 'changed' ? 'info' : 'gray'}>{r.kind === 'added' ? 'Added' : r.kind === 'removed' ? 'Removed' : r.kind === 'changed' ? 'Changed' : 'Same'}</Badge></td>
              <td className="num">{r.kind === 'added' ? '—' : `${num(r.fromQty)} ${r.unit}`}</td>
              <td className="num">{r.kind === 'removed' ? '—' : `${num(r.toQty)} ${r.unit}`}</td>
              <td className="num mono">{r.material ? `${r.material > 0 ? '+' : '−'}${money(Math.abs(r.material))}` : '—'}</td>
              <td className="num mono">{r.laborHrs ? `${r.laborHrs > 0 ? '+' : '−'}${num(Math.abs(r.laborHrs), 1)}` : '—'}</td>
            </tr>)}</tbody>
          </table></div>
          {!rows.length && <div className="card-body muted">No differences in the counted items.</div>}
        </Card>
        <div className="stack">
          <Card title="Earlier estimate" sub={baseEst ? `${baseEst.number} · ${baseEst.status}` : 'The earlier takeoff has no estimate yet.'}>
            {baseEst && <>
              <div>{impact.affectedLines.length} of its {baseEst.lines.length} lines are touched by these changes. It stays as it is; nothing is overwritten.</div>
              {impact.affectedLines.slice(0, 30).map(({ line, row }) => <div key={line.id} className="list-row small" style={{ padding: '6px 0' }}><span style={{ flex: 1 }}>{line.description}</span><span className="muted">{num(line.qty)} → {num(Math.max(0, line.qty + row.delta))} {line.unit}</span></div>)}
              <div className="row mt16" style={{ gap: 8, flexWrap: 'wrap' }}>
                <Link className="btn btn-secondary btn-sm" to={`/estimates/${baseEst.id}`}>Open {baseEst.number}</Link>
                {job && impact.rows.some((r) => r.kind !== 'same') && <button className="btn btn-primary btn-sm" disabled={draftCo.pending} onClick={makeCo}>Draft a change order</button>}
              </div>
              {job && <div className="muted small mt8">This estimate is on a job, so changes go through a change order. It's created as a draft for you to check before it goes to the client.</div>}
              {!job && <div className="muted small mt8">Signing off the revised takeoff creates a new estimate beside this one, so both prices are kept.</div>}
            </>}
          </Card>
          <Card title="How this is worked out">
            <div className="small muted">Items are matched by price-list item, or by name and unit. Rejected items don't count. Material is at today's price list; labor is the price-list install hours at {money(rate)}/hr. Markup is the earlier estimate's. Check the numbers before using them in a price.</div>
          </Card>
        </div>
      </div>
    </div>
  );
}
