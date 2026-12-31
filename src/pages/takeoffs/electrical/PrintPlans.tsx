// Printable electrical plans: one landscape sheet per floor with the devices, the worked-out branch runs, homeruns and
// feeders, circuit numbers beside each device, run lengths, a legend, a circuit schedule, the material list and a title
// block (company, project, sheet number, drawing and revision). Everything is labeled on the sheet, so nothing depends
// on hovering, and black-and-white mode tells runs apart by line pattern and devices by symbol shape.
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Printer, Zap } from 'lucide-react';
import { useAccount, useList } from '@/api/hooks';
import { OPEN, isCircuitDevice, r1, type Route } from '@/api/electrical';
import type { CalcLine, ElecCircuit, ElecNode, ElectricalData, Redline } from '@/api/types';
import { cloudPath } from '@/api/redlines';
import { Empty, PageHeader, Spinner } from '@/components/ui';
import { fmtDate, num, today } from '@/lib/format';
import type { BFloor, BItem } from '../building/scene';
import { useElectrical } from './useElectrical';

type LayerKey = 'rooms' | 'devices' | 'branch' | 'homerun' | 'feeder' | 'circuits' | 'lengths' | 'redlines' | 'schedule' | 'materials';
const LAYERS: [LayerKey, string][] = [
  ['rooms', 'Rooms'], ['devices', 'Devices'], ['branch', 'Branch runs'], ['homerun', 'Homeruns'], ['feeder', 'Feeders'],
  ['circuits', 'Circuit numbers'], ['lengths', 'Run lengths and sizes'], ['redlines', 'Redlines'], ['schedule', 'Circuit schedule'], ['materials', 'Material list'],
];
const PALETTE = ['#1d4ed8', '#c2410c', '#15803d', '#be185d', '#6d28d9', '#0e7490', '#a16207', '#b91c1c', '#0f766e', '#7e22ce', '#4d7c0f', '#9a3412'];
/** Line patterns that stay apart on a black-and-white copy. */
const DASH: Record<Route['kind'], string | undefined> = { branch: undefined, homerun: '6 2', feeder: '10 3 2 3', whip: '1 2' };
const WIDTH: Record<Route['kind'], number> = { branch: 0.6, homerun: 1.2, feeder: 1.8, whip: 0.5 };
/** Rows that fit beside the plan on one sheet. */
const MAX_ROWS = 22;
const RED = '#dc2626';
const SYMBOL_TXT: Partial<Record<string, string>> = { switch: 'S', gfci: 'G', junction: 'J', exit: 'X' };

export default function PrintPlans() {
  const { id = '' } = useParams();
  const t = useList('takeoffs').data.find((x) => x.id === id);
  const project = useList('projects').data.find((p) => p.id === t?.projectId);
  const company = useAccount().data?.company;
  const { scene, res } = useElectrical(t);
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>(() => Object.fromEntries(LAYERS.map(([k]) => [k, true])) as Record<LayerKey, boolean>);
  const [bw, setBw] = useState(false);
  const floors = useMemo(() => (scene ? scene.floors.filter((f) => scene.items.some((i) => i.floor === f.lvl)) : []), [scene]);
  const [pick, setPick] = useState<number[] | null>(null);
  const shown = floors.filter((f) => !pick || pick.includes(f.lvl));

  if (!t) return <div className="page"><Empty icon={<Zap />} title="Takeoff not found" action={<Link className="btn btn-secondary" to="/takeoffs">Back</Link>} /></div>;
  if (!scene || !res) return <div className="page"><PageHeader title="Printable plans" /><div className="row" style={{ gap: 8 }}><Spinner small />Building the plans…</div></div>;
  const { data, routes, lines } = res;
  const colorOf = (cid: string | null | undefined) => (bw || !cid ? '#111' : PALETTE[Math.max(0, data.circuits.findIndex((c) => c.id === cid)) % PALETTE.length]);
  const sheetNo = (i: number) => `E-${101 + i}`;

  return (
    <div className="page print-plans">
      <style>{'@media print { @page { size: letter landscape; margin: 0.3in; } .main { display: block !important; padding: 0 !important; margin: 0 !important; } .print-plans { margin: 0 !important; padding: 0 !important; max-width: none !important; width: auto !important; } .print-plans .plan-sheet { width: 10.4in; height: 7.85in; aspect-ratio: auto !important; margin: 0 !important; } .breezy, [class*="breezy"] { display: none !important; } }'}</style>
      <div className="no-print">
        <PageHeader crumbs={[['AI Takeoff', '/takeoffs'], [t.fileName, `/takeoffs/${t.id}`], ['Printable plans']]} title="Printable plans"
          sub="One sheet per floor. Pick what to show, then print or save as PDF (landscape)."
          actions={<button className="btn btn-primary" onClick={() => window.print()}><Printer size={15} />Print or save PDF</button>} />
        <div className="card card-pad" style={{ marginBottom: 16 }}>
          <div className="row wrap" style={{ gap: 14 }}>
            {LAYERS.map(([k, label]) => <label key={k} className="row" style={{ gap: 6 }}><input type="checkbox" checked={layers[k]} onChange={(e) => setLayers({ ...layers, [k]: e.target.checked })} />{label}</label>)}
            <label className="row" style={{ gap: 6, marginLeft: 'auto' }}><input type="checkbox" checked={bw} onChange={(e) => setBw(e.target.checked)} />Black and white</label>
          </div>
          {floors.length > 1 && <div className="row wrap mt8" style={{ gap: 14 }}>
            <span className="muted small">Floors:</span>
            {floors.map((f) => <label key={f.lvl} className="row" style={{ gap: 6 }}><input type="checkbox" checked={!pick || pick.includes(f.lvl)} onChange={(e) => {
              const cur = pick ?? floors.map((x) => x.lvl);
              setPick(e.target.checked ? [...cur, f.lvl] : cur.filter((x) => x !== f.lvl));
            }} />{f.name}</label>)}
          </div>}
          {!data.approved && <div className="alert warn mt8">These runs aren't approved yet. The sheets say so in the title block.</div>}
        </div>
      </div>

      {!shown.length && <div className="card card-pad no-print"><Empty icon={<Zap />} title={floors.length ? 'No floors picked' : 'Nothing placed on the plans yet'}>
        {floors.length ? 'Tick at least one floor above to print it.' : 'None of the reviewed items could be placed on a floor of these drawings. Check the takeoff review, or open Circuits & wiring to place them, then come back to print.'}
      </Empty></div>}
      {shown.map((f, i) => (
        <Sheet key={f.lvl} floor={f} items={scene.items.filter((x) => x.floor === f.lvl)} routes={routes.filter((r) => r.floor === f.lvl)} data={data}
          redlines={layers.redlines ? (t.redlines ?? []).filter((r) => f.pages.includes(r.page) || f.page === r.page) : []}
          layers={layers} bw={bw} colorOf={colorOf} sheet={sheetNo(floors.indexOf(f))}
          title={{ company: company?.name ?? '', project: project?.name ?? '', address: project?.address ?? '', drawing: t.fileName, revision: t.revision ?? 'Original', approved: !!data.approved }}
          last={i === shown.length - 1} materials={layers.materials && i === shown.length - 1 ? lines : []} />
      ))}
    </div>
  );
}

function Sheet({ floor, items, routes, data, redlines, layers, bw, colorOf, sheet, title, materials, last }: {
  floor: BFloor; items: BItem[]; routes: Route[]; data: ElectricalData; redlines: Redline[]; layers: Record<LayerKey, boolean>; bw: boolean;
  colorOf: (cid: string | null | undefined) => string; sheet: string; last: boolean;
  title: { company: string; project: string; address: string; drawing: string; revision: string; approved: boolean };
  materials: CalcLine[];
}) {
  const nodes = data.nodes, circuits = data.circuits;
  const ck = (c: ElecCircuit) => `${nodes.find((n: ElecNode) => n.id === c.nodeId)?.name ?? '?'}-${c.ckt}`;
  const cOf = (itemId: string) => { const l = data.links[itemId]; return l && l.circuitId !== OPEN ? circuits.find((c) => c.id === l.circuitId) : undefined; };
  const xs = items.map((i) => i.x), ys = items.map((i) => i.y);
  const pad = 6;
  const x0 = Math.min(...xs, ...floor.rooms.map((r) => r.x)) - pad, y0 = Math.min(...ys, ...floor.rooms.map((r) => r.y)) - pad;
  const x1 = Math.max(...xs, ...floor.rooms.map((r) => r.x + r.w)) + pad, y1 = Math.max(...ys, ...floor.rooms.map((r) => r.y + r.h)) + pad;
  const w = Math.max(20, x1 - x0), h = Math.max(20, y1 - y0);
  const u = Math.max(w, h) / 160; // one drawing unit: symbol and text sizes scale with the plan
  const bar = [5, 10, 20, 25, 50, 100].find((b) => b >= w / 8) ?? 100;
  const onFloor = circuits.filter((c) => items.some((i) => data.links[i.id]?.circuitId === c.id));
  const rows = materials.length ? MAX_ROWS - 8 : MAX_ROWS;
  const homeruns = routes.filter((r) => r.kind === 'homerun' && r.pts.length > 1);
  return (
    <section className="plan-sheet" style={{ breakAfter: last ? 'auto' : 'page', pageBreakAfter: last ? 'auto' : 'always', border: '1px solid #222', background: '#fff', color: '#111', marginBottom: 24, display: 'grid', gridTemplateColumns: '1fr 230px', aspectRatio: '10.5 / 7.9', overflow: 'hidden' }}>
      <div style={{ padding: 8, borderRight: '1px solid #222', minHeight: 0, display: 'flex' }}>
        <svg viewBox={`${x0} ${y0} ${w} ${h + u * 8}`} preserveAspectRatio="xMidYMid meet" style={{ width: '100%', height: '100%' }} role="img" aria-label={`Electrical plan, ${floor.name}`} fontFamily="Arial, Helvetica, sans-serif">
          {layers.rooms && floor.rooms.map((r, k) => <g key={k}>
            <rect x={r.x} y={r.y} width={r.w} height={r.h} fill="none" stroke="#999" strokeWidth={u * 0.25} />
            {!r.walkway && <text x={r.x + r.w / 2} y={r.y + r.h / 2} fontSize={u * 2.2} textAnchor="middle" fill="#888">{r.name} {r.no}</text>}
          </g>)}
          {layers.rooms && floor.walls.map((wl, k) => <line key={`w${k}`} x1={wl.a[0]} y1={wl.a[1]} x2={wl.b[0]} y2={wl.b[1]} stroke="#666" strokeWidth={u * (wl.exterior ? 0.6 : 0.35)} />)}
          {routes.filter((r) => r.kind !== 'whip' && layers[r.kind as LayerKey]).map((r) => (
            <polyline key={r.id} points={r.pts.map((p) => `${p[0]},${p[1]}`).join(' ')} fill="none" stroke={r.kind === 'feeder' ? '#111' : colorOf(r.circuitId)}
              strokeWidth={u * WIDTH[r.kind]} strokeDasharray={r.status === 'open' || r.status === 'proposed' ? `${u} ${u}` : DASH[r.kind]?.split(' ').map((n) => +n * u * 0.5).join(' ')} />
          ))}
          {layers.lengths && layers.homerun && homeruns.map((r) => {
            const c = circuits.find((x) => x.id === r.circuitId);
            const p = r.pts[Math.floor(r.pts.length / 2)];
            return <text key={`hl${r.id}`} x={p[0] + u} y={p[1] - u * 0.6} fontSize={u * 1.5} fill={bw ? '#111' : colorOf(r.circuitId)}>
              {c ? ck(c) : ''} · {r.conductors}#{(r.wire ?? '').replace(/^#/, '').replace(/ .*/, '')} {r.size ?? ''} {r.conduit ?? ''} · {num(r1(r.lengthFt))}′
            </text>;
          })}
          {layers.lengths && layers.feeder && routes.filter((r) => r.kind === 'feeder').map((r) => {
            const p = r.pts[0];
            return <text key={`fl${r.id}`} x={p[0] + u} y={p[1] + u * 2.5} fontSize={u * 1.6} fontWeight={700} fill="#111">Feeder {r.conductors}#{(r.wire ?? '').replace(/^#/, '').replace(/ .*/, '')} {r.size ?? ''} {r.conduit ?? ''} · {num(r1(r.lengthFt))}′{r.vertFt ? ` (${num(r1(r.vertFt))}′ riser)` : ''}</text>;
          })}
          {layers.devices && items.map((i) => {
            const c = cOf(i.id);
            const col = i.kind === 'panel' ? '#111' : colorOf(c?.id);
            const s = u * 1.1;
            const txt = SYMBOL_TXT[i.kind];
            return <g key={i.id}>
              {i.kind === 'panel' ? <rect x={i.x - s * 1.6} y={i.y - s * 0.7} width={s * 3.2} height={s * 1.4} fill="#111" />
                : i.kind === 'troffer' ? <rect x={i.x - s * 1.2} y={i.y - s * 0.6} width={s * 2.4} height={s * 1.2} fill="#fff" stroke={col} strokeWidth={u * 0.35} />
                : txt ? <><circle cx={i.x} cy={i.y} r={s * 0.85} fill="#fff" stroke={col} strokeWidth={u * 0.3} /><text x={i.x} y={i.y + s * 0.4} fontSize={s * 1.1} textAnchor="middle" fill={col} fontWeight={700}>{txt}</text></>
                : isCircuitDevice(i.kind) ? <><circle cx={i.x} cy={i.y} r={s * 0.7} fill="#fff" stroke={col} strokeWidth={u * 0.3} /><line x1={i.x - s * 0.3} y1={i.y - s * 0.7} x2={i.x - s * 0.3} y2={i.y + s * 0.7} stroke={col} strokeWidth={u * 0.2} /><line x1={i.x + s * 0.3} y1={i.y - s * 0.7} x2={i.x + s * 0.3} y2={i.y + s * 0.7} stroke={col} strokeWidth={u * 0.2} /></>
                : <rect x={i.x - s * 0.4} y={i.y - s * 0.4} width={s * 0.8} height={s * 0.8} fill={col} />}
              {i.kind === 'panel' && <text x={i.x} y={i.y - s * 1.2} fontSize={u * 1.8} textAnchor="middle" fontWeight={700} fill="#111">{(i.label ?? 'Panel').replace(/,.*$/, '').replace(/^Panel /, '')}</text>}
              {layers.circuits && c && <text x={i.x + s * 1.1} y={i.y - s * 0.7} fontSize={u * 1.2} fill={col}>{c.ckt}</text>}
            </g>;
          })}
          {/* Redlines sit on the sheet in page points; this floor's scale puts them in feet. Red in color, black dashed in B&W. */}
          {redlines.map((r) => {
            const k = floor.ppf || 1;
            const pts = r.pts.map(([a, b]) => [a / k, b / k] as [number, number]);
            const col = bw ? '#111' : RED, sw = u * 0.35, dash = bw ? `${u * 0.8} ${u * 0.4}` : undefined;
            if (r.kind === 'cloud') return <path key={r.id} d={cloudPath(pts[0], pts[1], u * 1.2)} fill="none" stroke={col} strokeWidth={sw} strokeDasharray={dash} />;
            if (r.kind === 'text') return <text key={r.id} x={pts[0][0]} y={pts[0][1]} fontSize={u * 1.8} fontWeight={700} fill={col}>{r.text}</text>;
            const last = pts[pts.length - 1], prev = pts[pts.length - 2];
            const ang = Math.atan2(last[1] - prev[1], last[0] - prev[0]), hd = u * 1.4;
            return <g key={r.id}>
              <polyline points={pts.map((p) => `${p[0]},${p[1]}`).join(' ')} fill="none" stroke={col} strokeWidth={sw} strokeDasharray={dash} />
              {r.kind === 'arrow' && <polygon points={`${last[0]},${last[1]} ${last[0] - hd * Math.cos(ang - 0.4)},${last[1] - hd * Math.sin(ang - 0.4)} ${last[0] - hd * Math.cos(ang + 0.4)},${last[1] - hd * Math.sin(ang + 0.4)}`} fill={col} />}
            </g>;
          })}
          {/* Graphic scale: stays right however the sheet is printed. */}
          <g transform={`translate(${x0 + u * 2}, ${y0 + h + u * 4})`}>
            {[0, 1, 2, 3].map((k) => <rect key={k} x={(bar / 4) * k} y={0} width={bar / 4} height={u * 0.8} fill={k % 2 ? '#fff' : '#111'} stroke="#111" strokeWidth={u * 0.1} />)}
            <text x={0} y={u * 2.6} fontSize={u * 1.4} fill="#111">0</text>
            <text x={bar} y={u * 2.6} fontSize={u * 1.4} fill="#111" textAnchor="middle">{bar} ft</text>
          </g>
        </svg>
      </div>
      <aside style={{ padding: 8, fontSize: 9, lineHeight: 1.25, display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, overflow: 'hidden' }}>
        <div>
          <b style={{ fontSize: 11.5 }}>Legend</b>
          <svg width="200" height="150" style={{ display: 'block', marginTop: 4 }} fontFamily="Arial, Helvetica, sans-serif" fontSize="10">
            {([['branch', 'Branch run (in ceiling)'], ['homerun', 'Homerun to panel'], ['feeder', 'Feeder'], ['open', 'Left open / proposed']] as const).map(([k, label], n) => (
              <g key={k} transform={`translate(0, ${8 + n * 16})`}>
                <line x1={0} y1={0} x2={34} y2={0} stroke="#111" strokeWidth={k === 'feeder' ? 2.6 : k === 'homerun' ? 1.8 : 1} strokeDasharray={k === 'open' ? '3 3' : k === 'branch' ? undefined : DASH[k as Route['kind']]} />
                <text x={42} y={3.5}>{label}</text>
              </g>
            ))}
            <g transform="translate(0, 78)"><rect x={8} y={-4} width={16} height={8} fill="#fff" stroke="#111" /><text x={42} y={3.5}>Light fixture</text></g>
            <g transform="translate(0, 94)"><circle cx={16} cy={0} r={5} fill="#fff" stroke="#111" /><line x1={14} y1={-5} x2={14} y2={5} stroke="#111" /><line x1={18} y1={-5} x2={18} y2={5} stroke="#111" /><text x={42} y={3.5}>Receptacle</text></g>
            <g transform="translate(0, 110)"><circle cx={16} cy={0} r={6} fill="#fff" stroke="#111" /><text x={16} y={3.5} textAnchor="middle" fontWeight={700}>S</text><text x={42} y={3.5}>Switch (G: GFCI, J: box, X: exit)</text></g>
            <g transform="translate(0, 126)"><rect x={6} y={-4} width={20} height={8} fill="#111" /><text x={42} y={3.5}>Panel</text></g>
          </svg>
          <div className="muted" style={{ color: '#444' }}>Small numbers beside devices are circuit numbers. Lengths include drops and rises.</div>
        </div>
        {layers.schedule && onFloor.length > 0 && <div>
          <b style={{ fontSize: 11.5 }}>Circuits on this floor</b>
          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 4 }}><tbody>
            {onFloor.slice(0, rows).map((c) => {
              const len = routes.filter((r) => r.circuitId === c.id).reduce((a, r) => a + r.lengthFt, 0);
              return <tr key={c.id} style={{ borderBottom: '1px solid #ddd' }}>
                <td style={{ padding: '1px 2px', whiteSpace: 'nowrap' }}>{!bw && <span style={{ display: 'inline-block', width: 8, height: 8, background: colorOf(c.id), marginRight: 4 }} />}<b>{ck(c)}</b></td>
                <td style={{ padding: '1px 2px' }}>{c.desc}</td><td style={{ padding: '1px 2px', textAlign: 'right', whiteSpace: 'nowrap' }}>{num(r1(len))}′</td>
              </tr>;
            })}
          </tbody></table>
          {onFloor.length > rows && <div>and {onFloor.length - rows} more (see Circuits & wiring)</div>}
        </div>}
        {materials.length > 0 && <div>
          <b style={{ fontSize: 11.5 }}>Material (all floors)</b>
          {materials.slice(0, 12).map((l) => <div key={l.key} style={{ display: 'flex', gap: 6 }}><span style={{ flex: 1 }}>{l.name}</span><span>{num(l.qty)} {l.unit}</span></div>)}
        </div>}
        <div style={{ marginTop: 'auto', borderTop: '2px solid #111', paddingTop: 6 }}>
          <div style={{ fontWeight: 700, fontSize: 12 }}>{title.company}</div>
          <div>{title.project}</div>
          {title.address && <div>{title.address}</div>}
          <div style={{ marginTop: 6, fontWeight: 700, fontSize: 12 }}>Electrical plan, {floor.name}</div>
          <table style={{ width: '100%', marginTop: 4, borderCollapse: 'collapse' }}><tbody>
            <tr><td>Sheet</td><td style={{ textAlign: 'right' }}><b style={{ fontSize: 14 }}>{sheet}</b></td></tr>
            <tr><td>Drawing</td><td style={{ textAlign: 'right', wordBreak: 'break-all' }}>{title.drawing}</td></tr>
            <tr><td>Revision</td><td style={{ textAlign: 'right' }}>{title.revision}</td></tr>
            <tr><td>Printed</td><td style={{ textAlign: 'right' }}>{fmtDate(today())}</td></tr>
            <tr><td>Runs</td><td style={{ textAlign: 'right' }}>{title.approved ? 'Approved' : 'Not approved yet'}</td></tr>
          </tbody></table>
          <div style={{ marginTop: 4, color: '#444' }}>Runs are worked out from the takeoff for estimating. Check routes on site.</div>
        </div>
      </aside>
    </section>
  );
}
