import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Plus, Save, Trash2, CheckCircle2, AlertTriangle, Zap } from 'lucide-react';
import api from '@/api';
import { useAction, useList } from '@/api/hooks';
import type { ToolKey } from '@/api/types';
import { Card, Empty, Field, Modal, PageHeader, Seg } from '@/components/ui';
import { fmtDateTime, num } from '@/lib/format';
import { TOOLS } from './Tools';
import { AMPACITY, CMIL, COLOR_SYSTEMS, CONDUIT_AREA, K, SIZES, SWATCH, TRADE_SIZES, WIRE_AREA, fillLimit, sizeLabel, type ColorSystem, type Size } from './necData';

interface SaveReq { inputs: Record<string, unknown>; result: string; label: string }

export default function ToolPage() {
  const { key = '' } = useParams();
  const nav = useNavigate();
  const tool = TOOLS.find((t) => t.key === key);
  const calcs = useList('calcs').data.filter((c) => c.tool === key);
  const projects = useList('projects').data;
  const [saving, setSaving] = useState<SaveReq | null>(null);
  const [pid, setPid] = useState('');
  const [label, setLabel] = useState('');
  const save = useAction(api.calcs.save, { success: 'Calculation saved' });
  const remove = useAction(api.calcs.remove);
  if (!tool) return <div className="page"><Empty icon={<Zap />} title="Tool not found" action={<Link className="btn btn-secondary" to="/tools">All tools</Link>} /></div>;
  const ask = (r: SaveReq) => { setSaving(r); setLabel(r.label); };

  return (
    <div className="page">
      <PageHeader crumbs={[['Electrical tools', '/tools'], [tool.title]]} title={tool.title} sub={tool.desc}
        actions={<Seg value={key as ToolKey} onChange={(k) => nav(`/tools/${k}`)}
          options={TOOLS.map((t) => ({ key: t.key, label: t.title.split(' ')[0] }))} />} />
      {key === 'conduit' && <ConduitFill onSave={ask} />}
      {key === 'voltage' && <VoltageDrop onSave={ask} />}
      {key === 'circuit' && <PanelSchedule onSave={ask} />}
      {key === 'measure' && <Measure onSave={ask} />}
      <Card title="Saved calculations" pad={false} className="mt16">
        {calcs.length ? <table className="table"><thead><tr><th>Label</th><th>Project</th><th>Result</th><th>Saved</th><th /></tr></thead><tbody>
          {calcs.map((c) => <tr key={c.id}><td className="strong">{c.label}</td><td>{projects.find((p) => p.id === c.projectId)?.name ?? '—'}</td><td>{c.result}</td><td className="nowrap">{fmtDateTime(c.createdAt)}</td>
            <td className="right"><button className="btn btn-ghost btn-icon btn-sm" onClick={() => remove.run(c.id)} aria-label="Delete"><Trash2 size={14} /></button></td></tr>)}
        </tbody></table> : <div className="card-body muted">Nothing saved yet. Save a result to keep it with a project.</div>}
      </Card>
      <Modal open={!!saving} onClose={() => setSaving(null)} title="Save calculation" size="narrow"
        footer={<><button className="btn btn-secondary" onClick={() => setSaving(null)}>Cancel</button><button className="btn btn-primary" disabled={label.trim().length < 2} onClick={async () => {
          if (saving && (await save.run({ tool: key as ToolKey, projectId: pid || null, label: label.trim(), inputs: saving.inputs, result: saving.result }))) setSaving(null);
        }}>Save</button></>}>
        <div className="stack">
          <div className="alert info">{saving?.result}</div>
          <Field label="Label"><input className="input" value={label} onChange={(e) => setLabel(e.target.value)} /></Field>
          <Field label="Project" optional><select className="select" value={pid} onChange={(e) => setPid(e.target.value)}><option value="">None</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></Field>
        </div>
      </Modal>
    </div>
  );
}

function Result({ ok, title, children }: { ok: boolean; title: string; children?: React.ReactNode }) {
  return (
    <div className={`alert ${ok ? 'ok' : 'danger'}`} style={{ alignItems: 'flex-start' }}>
      {ok ? <CheckCircle2 size={20} /> : <AlertTriangle size={20} />}
      <div><b style={{ fontSize: 15 }}>{title}</b>{children && <div className="mt8" style={{ fontWeight: 400 }}>{children}</div>}</div>
    </div>
  );
}
const Big = ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
  <div className="card stat" style={{ background: 'var(--surface-2)' }}><div className="label">{label}</div><div className="value">{value}</div>{sub && <div className="delta">{sub}</div>}</div>
);

/* ------------------------------------------------------------------ conduit fill */
type Run = { n: number; size: Size; ins: 'THHN' | 'XHHW' };
function ConduitFill({ onSave }: { onSave: (r: SaveReq) => void }) {
  const [type, setType] = useState<keyof typeof CONDUIT_AREA>('EMT');
  const [trade, setTrade] = useState<(typeof TRADE_SIZES)[number]>('3/4');
  const [runs, setRuns] = useState<Run[]>([{ n: 4, size: '12', ins: 'THHN' }]);
  const count = runs.reduce((a, r) => a + (r.n || 0), 0);
  const area = runs.reduce((a, r) => a + (r.n || 0) * WIRE_AREA[r.ins][r.size], 0);
  const limit = fillLimit(count);
  const conduitArea = CONDUIT_AREA[type][trade];
  const fill = (area / conduitArea) * 100;
  const ok = count > 0 && fill <= limit;
  const smallest = TRADE_SIZES.find((t) => (area / CONDUIT_AREA[type][t]) * 100 <= limit);
  const desc = runs.map((r) => `${r.n} × ${sizeLabel(r.size)} ${r.ins}`).join(' + ');
  const result = `${type} ${trade}": ${fill.toFixed(1)}% fill (max ${limit}%) — ${ok ? 'OK' : 'over fill'}`;
  return (
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', alignItems: 'start' }}>
      <Card title="Inputs">
        <div className="stack">
          <div className="grid g2">
            <Field label="Conduit type"><select className="select" value={type} onChange={(e) => setType(e.target.value as typeof type)}>{Object.keys(CONDUIT_AREA).map((k) => <option key={k}>{k}</option>)}</select></Field>
            <Field label="Trade size"><select className="select" value={trade} onChange={(e) => setTrade(e.target.value as typeof trade)}>{TRADE_SIZES.map((t) => <option key={t} value={t}>{t}"</option>)}</select></Field>
          </div>
          <Field label="Conductors">
            <div className="stack" style={{ gap: 8 }}>
              {runs.map((r, i) => (
                <div key={i} className="row">
                  <input className="input mono" style={{ width: 70 }} inputMode="numeric" value={r.n} onChange={(e) => setRuns(runs.map((x, j) => (j === i ? { ...x, n: Math.min(99, parseInt(e.target.value.replace(/\D/g, '') || '0', 10)) } : x)))} aria-label="Count" />
                  <span className="muted">×</span>
                  <select className="select" value={r.size} onChange={(e) => setRuns(runs.map((x, j) => (j === i ? { ...x, size: e.target.value as Size } : x)))} aria-label="Size">{SIZES.map((s) => <option key={s} value={s}>{sizeLabel(s)}</option>)}</select>
                  <select className="select" style={{ width: 110 }} value={r.ins} onChange={(e) => setRuns(runs.map((x, j) => (j === i ? { ...x, ins: e.target.value as Run['ins'] } : x)))} aria-label="Insulation"><option>THHN</option><option>XHHW</option></select>
                  <button className="btn btn-ghost btn-icon btn-sm" disabled={runs.length === 1} onClick={() => setRuns(runs.filter((_, j) => j !== i))} aria-label="Remove"><Trash2 size={14} /></button>
                </div>
              ))}
              <button className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => setRuns([...runs, { n: 1, size: '12', ins: 'THHN' }])}><Plus size={14} />Add conductors (e.g. ground)</button>
            </div>
          </Field>
        </div>
      </Card>
      <Card title="Result" actions={<button className="btn btn-secondary btn-sm" onClick={() => onSave({ inputs: { type, trade, runs }, result, label: `${desc} in ${trade}" ${type}` })}><Save size={14} />Save</button>}>
        <div className="grid g2 mb16" style={{ marginBottom: 16 }}>
          <Big label="Calculated fill" value={`${fill.toFixed(1)}%`} sub={`${num(area, 4)} of ${num(conduitArea, 3)} sq in`} />
          <Big label="Allowed (Ch. 9, Table 1)" value={`${limit}%`} sub={`${count} conductor${count === 1 ? '' : 's'}`} />
        </div>
        <div className="progress lg mb16" style={{ marginBottom: 16 }}><i style={{ width: `${Math.min(100, (fill / limit) * 100)}%`, background: ok ? 'var(--ok)' : 'var(--danger)' }} /></div>
        <Result ok={ok} title={ok ? `${trade}" ${type} works` : `${trade}" ${type} is over fill`}>
          {smallest ? <>Smallest {type} that works: <b>{smallest}"</b> ({((area / CONDUIT_AREA[type][smallest]) * 100).toFixed(1)}% fill).</> : `Nothing up to 4" ${type} fits these conductors. Split the run.`}
        </Result>
        <p className="muted small mt16">Areas from NEC Chapter 9, Tables 4 and 5. Doesn't account for jam ratio or derating; check 310.15(C)(1) when more than 3 current-carrying conductors share a raceway.</p>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ voltage drop */
function VoltageDrop({ onSave }: { onSave: (r: SaveReq) => void }) {
  const [phase, setPhase] = useState<'1' | '3'>('1');
  const [volts, setVolts] = useState('240');
  const [amps, setAmps] = useState('40');
  const [len, setLen] = useState('150');
  const [mat, setMat] = useState<'Copper' | 'Aluminum'>('Copper');
  const [size, setSize] = useState<Size>('8');
  const [target, setTarget] = useState<'3' | '5'>('3');
  const V = +volts || 0, I = +amps || 0, L = +len || 0;
  const vdFor = (s: Size) => ((phase === '1' ? 2 : Math.sqrt(3)) * K[mat] * I * L) / CMIL[s];
  const vd = vdFor(size);
  const p = V ? (vd / V) * 100 : 0;
  const ampacity = AMPACITY[mat][size];
  const ok = p <= +target && !!ampacity && ampacity >= I;
  const best = SIZES.find((s) => V && (vdFor(s) / V) * 100 <= +target && (AMPACITY[mat][s] ?? 0) >= I);
  const result = `${sizeLabel(size)} ${mat}, ${L} ft, ${I} A @ ${V} V ${phase}φ: ${vd.toFixed(2)} V (${p.toFixed(2)}%)`;
  const inp = (label: string, v: string, set: (s: string) => void, post: string) => (
    <Field label={label}><div className="input-group"><input className="input has-post mono" inputMode="decimal" value={v} onChange={(e) => set(e.target.value.replace(/[^0-9.]/g, ''))} /><span className="post">{post}</span></div></Field>
  );
  return (
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', alignItems: 'start' }}>
      <Card title="Inputs">
        <div className="stack">
          <div className="grid g2">
            <Field label="System"><Seg value={phase} onChange={setPhase} options={[{ key: '1', label: 'Single phase' }, { key: '3', label: 'Three phase' }]} /></Field>
            {inp('Voltage', volts, setVolts, 'V')}
            {inp('Load current', amps, setAmps, 'A')}
            {inp('One-way length', len, setLen, 'ft')}
            <Field label="Conductor"><select className="select" value={mat} onChange={(e) => setMat(e.target.value as typeof mat)}><option>Copper</option><option>Aluminum</option></select></Field>
            <Field label="Size"><select className="select" value={size} onChange={(e) => setSize(e.target.value as Size)}>{SIZES.map((s) => <option key={s} value={s}>{sizeLabel(s)}</option>)}</select></Field>
          </div>
          <Field label="Target"><Seg value={target} onChange={setTarget} options={[{ key: '3', label: '3% branch circuit' }, { key: '5', label: '5% feeder + branch' }]} /></Field>
        </div>
      </Card>
      <Card title="Result" actions={<button className="btn btn-secondary btn-sm" onClick={() => onSave({ inputs: { phase, V, I, L, mat, size }, result, label: `${I} A at ${L} ft` })}><Save size={14} />Save</button>}>
        <div className="grid g2 mb16" style={{ marginBottom: 16 }}>
          <Big label="Voltage drop" value={`${vd.toFixed(2)} V`} sub={`${p.toFixed(2)}% of ${V} V`} />
          <Big label="Voltage at load" value={`${(V - vd).toFixed(1)} V`} sub={`Ampacity ${ampacity ?? '—'} A at 75°C`} />
        </div>
        <Result ok={ok} title={ok ? `${sizeLabel(size)} ${mat.toLowerCase()} works` : p > +target ? `Drop is over ${target}%` : `${sizeLabel(size)} is too small for ${I} A`}>
          {best ? <>Smallest size within {target}% and ampacity: <b>{sizeLabel(best)}</b> ({((vdFor(best) / V) * 100).toFixed(2)}%).</> : 'No size up to 500 kcmil meets the target. Consider parallel runs or a higher voltage.'}
        </Result>
        <p className="muted small mt16">VD = {phase === '1' ? '2' : '√3'} × K × I × L ÷ CM, with K = {K[mat]} for {mat.toLowerCase()} and CM from NEC Chapter 9, Table 8. The 3% / 5% targets come from the informational notes to 210.19(A) and 215.2(A).</p>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ panel schedule */
type Ckt = { desc: string; poles: 1 | 2 | 3; va: number };
function PanelSchedule({ onSave }: { onSave: (r: SaveReq) => void }) {
  const [sys, setSys] = useState<ColorSystem>('120/208V 3-phase');
  const [panel, setPanel] = useState('L1BA3');
  const [ckts, setCkts] = useState<Ckt[]>([
    { desc: 'Lighting, north wing', poles: 1, va: 1440 }, { desc: 'Receptacles, office 101', poles: 1, va: 1800 }, { desc: 'RTU-1', poles: 3, va: 4800 },
    { desc: 'Lighting, south wing', poles: 1, va: 1200 }, { desc: 'Receptacles, break room', poles: 1, va: 1500 }, { desc: 'Exterior lighting', poles: 1, va: 960 },
  ]);
  const S = COLOR_SYSTEMS[sys];
  const nPh = S.phases.length;
  // Lay circuits out on breaker positions: odd/even pairs share a phase, phases rotate every two positions.
  let pos = 1;
  const laid = ckts.map((c) => {
    const start = pos;
    const phases = Array.from({ length: c.poles }, (_, k) => Math.floor((start - 1 + k * 2) / 2) % nPh);
    pos += c.poles * 2 > 2 ? c.poles * 2 : 2;
    return { ...c, number: start, phases: phases.map((i) => S.phases[i]), phaseIdx: phases };
  });
  const load = S.phases.map((_, i) => laid.reduce((a, c) => a + (c.phaseIdx.includes(i) ? c.va / c.poles : 0), 0));
  const max = Math.max(...load), avg = load.reduce((a, b) => a + b, 0) / nPh;
  const imbalance = avg ? ((max - avg) / avg) * 100 : 0;
  const total = load.reduce((a, b) => a + b, 0);
  const amps = sys.includes('3-phase') ? total / (S.vln * 3) : total / (S.vln * 2);
  const result = `Panel ${panel}: ${num(total)} VA, ${amps.toFixed(1)} A per phase avg, ${imbalance.toFixed(1)}% imbalance`;
  const set = (i: number, p: Partial<Ckt>) => setCkts(ckts.map((c, j) => (j === i ? { ...c, ...p } : c)));
  return (
    <div className="stack">
      <Card title="Panel" actions={<button className="btn btn-secondary btn-sm" onClick={() => onSave({ inputs: { sys, panel, ckts }, result, label: `Panel ${panel}` })}><Save size={14} />Save</button>}>
        <div className="grid g3">
          <Field label="Panel name"><input className="input" value={panel} onChange={(e) => setPanel(e.target.value)} /></Field>
          <Field label="System"><select className="select" value={sys} onChange={(e) => setSys(e.target.value as ColorSystem)}>{Object.keys(COLOR_SYSTEMS).map((k) => <option key={k}>{k}</option>)}</select></Field>
          <Field label="Conductor colors">
            <div className="row wrap" style={{ gap: 6, minHeight: 38 }}>
              {[...S.phases.map((c, i) => [`Phase ${'ABC'[i]}`, c]), ['Neutral', S.neutral], ['Ground', S.ground]].map(([a, c]) => (
                <span key={a} className="badge b-gray plain"><span className="swatch" style={{ background: SWATCH[c], border: '1px solid var(--border-strong)' }} />{a}: {c}</span>
              ))}
            </div>
          </Field>
        </div>
      </Card>
      <div className="grid g4">
        {S.phases.map((c, i) => <Big key={c} label={`Phase ${'ABC'[i]} (${c})`} value={`${num(load[i])} VA`} sub={`${(load[i] / S.vln).toFixed(1)} A`} />)}
        <Big label="Imbalance" value={`${imbalance.toFixed(1)}%`} sub={imbalance > 10 ? 'Move a load to the lightest phase' : 'Within 10%'} />
      </div>
      <Card title="Circuits" pad={false} actions={<button className="btn btn-ghost btn-sm" onClick={() => setCkts([...ckts, { desc: '', poles: 1, va: 0 }])}><Plus size={14} />Add circuit</button>}>
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Ckt</th><th>Description</th><th>Poles</th><th>Phase / color</th><th className="num">Load (VA)</th><th /></tr></thead>
          <tbody>{laid.map((c, i) => (
            <tr key={i}>
              <td className="mono">{c.poles > 1 ? `${c.number}, ${Array.from({ length: c.poles - 1 }, (_, k) => c.number + (k + 1) * 2).join(', ')}` : c.number}</td>
              <td><input className="input input-sm" value={c.desc} placeholder="Description" onChange={(e) => set(i, { desc: e.target.value })} aria-label="Description" /></td>
              <td><select className="select input-sm" style={{ width: 70 }} value={c.poles} onChange={(e) => set(i, { poles: +e.target.value as Ckt['poles'] })} aria-label="Poles">{[1, 2, 3].filter((p) => p <= nPh).map((p) => <option key={p}>{p}</option>)}</select></td>
              <td><div className="row" style={{ gap: 6 }}>{c.phases.map((ph, k) => <span key={k} className="badge b-gray plain"><span className="swatch" style={{ background: SWATCH[ph] }} />{'ABC'[c.phaseIdx[k]]} · {ph}</span>)}</div></td>
              <td className="num"><input className="input input-sm mono" style={{ width: 90, textAlign: 'right' }} value={c.va} onChange={(e) => set(i, { va: parseInt(e.target.value.replace(/\D/g, '') || '0', 10) })} aria-label="Load" /></td>
              <td><button className="btn btn-ghost btn-icon btn-sm" onClick={() => setCkts(ckts.filter((_, j) => j !== i))} aria-label="Remove"><Trash2 size={14} /></button></td>
            </tr>
          ))}</tbody>
          <tfoot><tr><td colSpan={4}>Connected load</td><td className="num">{num(total)} VA</td><td /></tr></tfoot>
        </table></div>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ measurements */
const CONV = [
  { q: 'Length', a: 'ft', b: 'm', f: 0.3048 }, { q: 'Length', a: 'in', b: 'mm', f: 25.4 }, { q: 'Area', a: 'sq ft', b: 'sq m', f: 0.09290304 },
  { q: 'Volume', a: 'cu ft', b: 'cu m', f: 0.0283168 }, { q: 'Volume', a: 'cu yd', b: 'cu m', f: 0.764555 },
];
function Measure({ onSave }: { onSave: (r: SaveReq) => void }) {
  const [vals, setVals] = useState<string[]>(CONV.map((_, i) => ['100', '12', '500', '10', '2'][i]));
  const [flip, setFlip] = useState<boolean[]>(CONV.map(() => false));
  const [pull, setPull] = useState({ runs: '6', length: '85', conductors: '3', makeup: '10', reel: '500' });
  const perRun = (+pull.length || 0) * (1 + (+pull.makeup || 0) / 100);
  const totalFt = perRun * (+pull.runs || 0) * (+pull.conductors || 0);
  const reels = (+pull.reel || 0) ? Math.ceil(totalFt / +pull.reel) : 0;
  const result = `${pull.runs} runs × ${pull.conductors} conductors × ${perRun.toFixed(0)} ft = ${num(totalFt)} ft (${reels} × ${pull.reel} ft reels)`;
  return (
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', alignItems: 'start' }}>
      <Card title="Convert" sub="Type any value. Click the arrow to switch direction.">
        <table className="table"><tbody>{CONV.map((c, i) => {
          const v = +vals[i] || 0;
          const out = flip[i] ? v / c.f : v * c.f;
          return (
            <tr key={i}>
              <td className="muted">{c.q}</td>
              <td><div className="row" style={{ gap: 6 }}><input className="input input-sm mono" style={{ width: 100 }} value={vals[i]} inputMode="decimal" onChange={(e) => setVals(vals.map((x, j) => (j === i ? e.target.value.replace(/[^0-9.]/g, '') : x)))} aria-label={`${c.q} input`} />{flip[i] ? c.b : c.a}</div></td>
              <td><button className="btn btn-ghost btn-sm" onClick={() => setFlip(flip.map((x, j) => (j === i ? !x : x)))} aria-label="Swap units">⇄</button></td>
              <td className="num strong">{num(out, out < 10 ? 3 : 2)} {flip[i] ? c.a : c.b}</td>
            </tr>
          );
        })}</tbody></table>
      </Card>
      <Card title="Wire pull" sub="How much wire to order for a set of runs." actions={<button className="btn btn-secondary btn-sm" onClick={() => onSave({ inputs: pull, result, label: `Wire pull: ${pull.runs} runs` })}><Save size={14} />Save</button>}>
        <div className="grid g2">
          {([['runs', 'Number of runs', ''], ['length', 'Length per run', 'ft'], ['conductors', 'Conductors per run', ''], ['makeup', 'Makeup & waste', '%'], ['reel', 'Reel size', 'ft']] as const).map(([k, l, u]) => (
            <Field key={k} label={l}><div className="input-group"><input className={`input mono ${u ? 'has-post' : ''}`} inputMode="decimal" value={pull[k]} onChange={(e) => setPull({ ...pull, [k]: e.target.value.replace(/[^0-9.]/g, '') })} />{u && <span className="post">{u}</span>}</div></Field>
          ))}
        </div>
        <div className="grid g2 mt16">
          <Big label="Wire to order" value={`${num(totalFt)} ft`} sub={`${num(totalFt * 0.3048)} m`} />
          <Big label="Reels" value={String(reels)} sub={`${pull.reel} ft each`} />
        </div>
      </Card>
    </div>
  );
}
