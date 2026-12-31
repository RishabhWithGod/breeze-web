import { cloneElement, type ReactElement } from 'react';
import type { PlanModel } from './model';
import { phaseTotals } from './model';
import { num } from '@/lib/format';

/** Panel L1BA3 laid out the way a panel schedule sheet reads: odd circuits left, even right. */
export default function PanelSchedule({ model, selected, onSelect, visible }: { model: PlanModel; selected: string | null; onSelect: (detId: string) => void; visible: (detId: string) => boolean }) {
  const slots = new Map<number, { c: (typeof model.circuits)[number]; first: boolean }>();
  model.circuits.forEach((c) => { for (let i = 0; i < c.poles; i++) slots.set(c.ckt + i * 2, { c, first: i === 0 }); });
  const totals = phaseTotals(model.circuits);
  const total = totals.A + totals.B + totals.C;
  const max = Math.max(totals.A, totals.B, totals.C), min = Math.min(totals.A, totals.B, totals.C);
  const imbalance = max ? ((max - min) / max) * 100 : 0;
  const cell = (n: number, side: 'L' | 'R') => {
    const s = slots.get(n);
    const c = s?.c;
    const on = c?.detId && visible(c.detId);
    const sel = c?.detId && c.detId === selected;
    const desc = <td className={`ps-desc ${side}`}>{c ? (s!.first ? c.desc : '〃') : <span className="muted">Space</span>}</td>;
    const brk = <td className="ps-brk">{c && s!.first ? `${c.amps}/${c.poles}${c.gfci ? ' GF' : ''}` : ''}</td>;
    const va = <td className="num ps-va">{c && s!.first ? num(c.va) : ''}</td>;
    const ckt = <td className="ps-ckt">{n}</td>;
    const cls = `${on ? 'ps-on' : ''} ${sel ? 'ps-sel' : ''}`;
    const click = () => c?.detId && onSelect(c.detId);
    return { cls, click, cells: side === 'L' ? [desc, va, brk, ckt] : [ckt, brk, va, desc] };
  };
  return (
    <div className="panel-sched">
      <div className="ps-head">
        <div><div className="ps-title">PANEL L1BA3</div><div className="muted small">Electrical 107 · Recessed · Sheet E-501</div></div>
        <div className="ps-specs">
          <span><b>208Y/120V</b> 3PH 4W</span><span><b>60A</b> MLO</span><span><b>10k</b> AIC</span><span><b>{model.circuits.length}</b> breakers</span>
        </div>
      </div>
      <div className="table-wrap">
        <table className="ps-table">
          <thead><tr><th>Description</th><th className="num">VA</th><th>Bkr</th><th>Ckt</th><th className="ps-ph">Ph</th><th>Ckt</th><th>Bkr</th><th className="num">VA</th><th>Description</th></tr></thead>
          <tbody>
            {Array.from({ length: 21 }, (_, r) => {
              const L = cell(r * 2 + 1, 'L');
              const R = cell(r * 2 + 2, 'R');
              return (
                <tr key={r}>
                  {L.cells.map((c, i) => tag(c, `l${i}`, L.cls, L.click))}
                  <td className="ps-ph">{'ABC'[r % 3]}</td>
                  {R.cells.map((c, i) => tag(c, `r${i}`, R.cls, R.click))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="ps-foot">
        {(['A', 'B', 'C'] as const).map((p) => (
          <div key={p}><span className="muted small">Phase {p}</span><b>{num(Math.round(totals[p]))} VA</b><span className="muted small">{num(Math.round(totals[p] / 120))} A</span></div>
        ))}
        <div><span className="muted small">Connected load</span><b>{num(Math.round(total))} VA</b><span className="muted small">{num(Math.round(total / (208 * 1.732)))} A at 208V 3Ø</span></div>
        <div><span className="muted small">Phase imbalance</span><b style={{ color: imbalance > 20 ? 'var(--warn)' : 'var(--ok)' }}>{imbalance.toFixed(0)}%</b><span className="muted small">{imbalance > 20 ? 'Rebalance circuits' : 'Within 20%'}</span></div>
      </div>
    </div>
  );
}

const tag = (el: ReactElement<{ className?: string }>, key: string, cls: string, onClick: () => void) =>
  cloneElement(el as ReactElement<{ className?: string; onClick?: () => void }>, { key, className: `${el.props.className ?? ''} ${cls}`.trim(), onClick });
