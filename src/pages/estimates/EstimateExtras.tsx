import { Link } from 'react-router-dom';
import { Plus, Trash2, FileText } from 'lucide-react';
import { useList } from '@/api/hooks';
import { estimateTotals, explodeLines, LABOR_FACTORS, lineLaborHours } from '@/api/calc';
import type { Alternate, Estimate, Proposal } from '@/api/types';
import { Card, Field } from '@/components/ui';
import { money, num, uid } from '@/lib/format';

/** Estimate > Breakdown: sell price by system and area, labor by condition, and the exploded bill of materials. */
export function Breakdown({ estimate: e }: { estimate: Estimate }) {
  const assemblies = useList('assemblies').data;
  const commodities = useList('commodities').data;
  const t = estimateTotals(e);
  const k = t.cost ? t.total / t.cost : 1;
  const sell = (l: Estimate['lines'][number]) => (l.qty * l.unitCost + lineLaborHours(l) * e.laborRate) * k;
  const areas = [...new Set(e.lines.map((l) => l.area || 'Unassigned'))];
  const sections = [...new Set(e.lines.map((l) => l.section))];
  const cell = (s: string, a: string) => e.lines.filter((l) => l.section === s && (l.area || 'Unassigned') === a).reduce((x, l) => x + sell(l), 0);
  const factors = Object.entries(LABOR_FACTORS).map(([key, f]) => {
    const ls = e.lines.filter((l) => (l.factor ?? 'standard') === key);
    return { key, label: f.label, pct: f.pct, base: ls.reduce((a, l) => a + l.qty * l.laborHours, 0), hours: ls.reduce((a, l) => a + lineLaborHours(l), 0) };
  }).filter((f) => f.hours > 0);
  const bom = explodeLines(e.lines, assemblies, commodities).sort((a, b) => b.qty * b.unitCost - a.qty * a.unitCost);
  return (
    <div className="stack">
      <Card pad={false} title="Sell price by system and area" sub="Set the area on each line to break a bid out by floor, building or phase. GCs often ask for this on bid day.">
        <div className="table-wrap"><table className="table">
          <thead><tr><th>System</th>{areas.map((a) => <th key={a} className="num">{a}</th>)}<th className="num">Total</th></tr></thead>
          <tbody>{sections.map((s) => (
            <tr key={s}><td><b>{s}</b></td>{areas.map((a) => <td key={a} className="num">{cell(s, a) ? money(cell(s, a), 0) : <span className="muted">—</span>}</td>)}<td className="num strong">{money(areas.reduce((x, a) => x + cell(s, a), 0), 0)}</td></tr>
          ))}</tbody>
          <tfoot><tr><td>Total</td>{areas.map((a) => <td key={a} className="num">{money(sections.reduce((x, s) => x + cell(s, a), 0), 0)}</td>)}<td className="num">{money(t.total - t.tax, 0)}</td></tr></tfoot>
        </table></div>
      </Card>
      <div className="grid g2">
        <Card pad={false} title="Labor by condition" sub="Labor factors add hours where the work is slower than the price-list units assume.">
          <table className="table"><thead><tr><th>Condition</th><th className="num">Base hrs</th><th className="num">Factor</th><th className="num">Hours</th></tr></thead>
            <tbody>{factors.map((f) => <tr key={f.key}><td>{f.label}</td><td className="num">{num(f.base, 1)}</td><td className="num">{f.pct ? `+${f.pct}%` : '—'}</td><td className="num">{num(f.hours, 1)}</td></tr>)}</tbody>
            <tfoot><tr><td>Total</td><td className="num">{num(factors.reduce((a, f) => a + f.base, 0), 1)}</td><td /><td className="num">{num(t.laborHours, 1)}</td></tr></tfoot>
          </table>
        </Card>
        <Card pad={false} title="Bill of materials" sub="Assemblies broken into parts, merged across the estimate. This is what purchasing orders from.">
          <div className="table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}><table className="table">
            <thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Material</th></tr></thead>
            <tbody>{bom.map((b) => <tr key={(b.commodityId ?? '') + b.description}><td>{b.description}</td><td className="num">{num(b.qty, b.qty % 1 ? 2 : 0)} {b.unit}</td><td className="num">{money(b.qty * b.unitCost)}</td></tr>)}</tbody>
          </table></div>
        </Card>
      </div>
    </div>
  );
}

export const emptyProposal = (): Proposal => ({
  scope: '',
  inclusions: ['All labor, material and equipment for the electrical scope shown on the drawings', 'Permit and inspections'],
  exclusions: ['Fire alarm, low voltage and data cabling', 'Patching and painting', 'Utility company charges', 'Overtime unless noted'],
  clarifications: ['Pricing is based on the drawings and specifications listed', 'Work performed during normal hours, Monday to Friday'],
  alternates: [],
  validDays: 30,
});

function ListEdit({ label, items, onChange, placeholder }: { label: string; items: string[]; onChange: (v: string[]) => void; placeholder: string }) {
  return (
    <Field label={label}>
      <div className="list-edit">
        {items.map((x, i) => (
          <div className="row" key={i}>
            <input className="input" value={x} onChange={(e) => onChange(items.map((y, j) => (j === i ? e.target.value : y)))} aria-label={`${label} ${i + 1}`} />
            <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => onChange(items.filter((_, j) => j !== i))} aria-label="Remove"><Trash2 size={14} /></button>
          </div>
        ))}
        <button type="button" className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => onChange([...items, ''])}><Plus size={14} />{placeholder}</button>
      </div>
    </Field>
  );
}

/** Estimate > Proposal: what the GC reads. Scope, inclusions, exclusions, clarifications and alternates. */
export function ProposalEditor({ estimate: e, total, onChange }: { estimate: Estimate; total: number; onChange: (p: Proposal) => void }) {
  const p = e.proposal ?? emptyProposal();
  const set = (patch: Partial<Proposal>) => onChange({ ...p, ...patch });
  const setAlt = (id: string, patch: Partial<Alternate>) => set({ alternates: p.alternates.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
  return (
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) 300px', alignItems: 'start', gap: 16 }}>
      <div className="stack">
        <Card title="Scope of work">
          <textarea className="textarea" rows={4} value={p.scope} onChange={(ev) => set({ scope: ev.target.value })} placeholder="Furnish and install the electrical work for…" aria-label="Scope of work" />
        </Card>
        <Card><div className="stack">
          <ListEdit label="Inclusions" items={p.inclusions} onChange={(v) => set({ inclusions: v })} placeholder="Add inclusion" />
          <ListEdit label="Exclusions" items={p.exclusions} onChange={(v) => set({ exclusions: v })} placeholder="Add exclusion" />
          <ListEdit label="Clarifications" items={p.clarifications} onChange={(v) => set({ clarifications: v })} placeholder="Add clarification" />
        </div></Card>
        <Card pad={false} title="Alternates" sub="Priced options the GC can accept or decline. Negative amounts are deducts." actions={<button className="btn btn-ghost btn-sm" onClick={() => set({ alternates: [...p.alternates, { id: uid('alt-'), description: '', amount: 0, status: 'Proposed' }] })}><Plus size={14} />Add alternate</button>}>
          {p.alternates.length ? <table className="table"><tbody>{p.alternates.map((a, i) => (
            <tr key={a.id}>
              <td style={{ width: 36 }}>{i + 1}</td>
              <td><input className="input input-sm" value={a.description} onChange={(ev) => setAlt(a.id, { description: ev.target.value })} aria-label="Alternate description" /></td>
              <td style={{ width: 130 }}><input className="input input-sm mono" style={{ textAlign: 'right' }} value={a.amount} onChange={(ev) => setAlt(a.id, { amount: Number(ev.target.value.replace(/[^0-9.-]/g, '')) || 0 })} aria-label="Amount" /></td>
              <td style={{ width: 130 }}><select className="select input-sm" value={a.status} onChange={(ev) => setAlt(a.id, { status: ev.target.value as Alternate['status'] })} aria-label="Status">{['Proposed', 'Accepted', 'Declined'].map((x) => <option key={x}>{x}</option>)}</select></td>
              <td style={{ width: 40 }}><button className="btn btn-ghost btn-icon btn-sm" onClick={() => set({ alternates: p.alternates.filter((x) => x.id !== a.id) })} aria-label="Remove alternate"><Trash2 size={14} /></button></td>
            </tr>
          ))}</tbody></table> : <div className="card-body muted small">No alternates.</div>}
        </Card>
      </div>
      <div className="card card-pad stack" style={{ position: 'sticky', top: 80 }}>
        <div className="list-row"><span className="muted">Base bid</span><b className="ml-auto mono">{money(total)}</b></div>
        {p.alternates.filter((a) => a.status === 'Accepted').map((a) => <div className="list-row" key={a.id}><span className="muted small">{a.description}</span><span className="ml-auto mono">{money(a.amount)}</span></div>)}
        <Field label="Valid for"><div className="input-group"><input className="input has-post mono" value={p.validDays} onChange={(ev) => set({ validDays: Number(ev.target.value.replace(/\D/g, '')) || 0 })} /><span className="post">days</span></div></Field>
        <Link className="btn btn-primary" to={`/estimates/${e.id}/proposal`}><FileText size={15} />Preview and print</Link>
        <p className="muted small">The proposal shows the total and the breakout by system, not your unit costs or markup.</p>
      </div>
    </div>
  );
}
