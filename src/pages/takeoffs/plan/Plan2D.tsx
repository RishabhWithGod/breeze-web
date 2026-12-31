import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Maximize, Minus, Plus, Ruler, Hand } from 'lucide-react';
import type { DetPlan, Inst, Kind, PlanModel, Run, SheetKey } from './model';
import { SHEETS, fmtFtIn, wallSegments, roomLabel, gridRef } from './model';

export interface Hover { detId: string; inst?: Inst; run?: Run; cx: number; cy: number }
export interface Focus { key: number; bounds: [number, number, number, number] }

const PW = 172;
const PH = 114;
const OX = 14;
const OY = 22;
const FIT = { x: 0, y: 0, w: PW, h: PH };

/** One drawing symbol, in plan feet. Shapes follow common electrical plan conventions. */
export function Glyph({ kind, color, label }: { kind: Kind; color: string; label?: string }) {
  const sw = 0.22;
  switch (kind) {
    case 'troffer': return <g><rect x={-1} y={-2} width={2} height={4} fill={color} fillOpacity={0.22} stroke={color} strokeWidth={sw} /><path d="M-1 -2 L1 2 M1 -2 L-1 2" stroke={color} strokeWidth={0.12} /></g>;
    case 'receptacle': case 'gfci': return <g><circle r={0.85} fill="var(--plan-paper)" stroke={color} strokeWidth={sw} /><path d="M-0.3 -1.4 V1.4 M0.3 -1.4 V1.4" stroke={color} strokeWidth={sw} />{kind === 'gfci' && <text x={1.1} y={-0.6} fontSize={1} fill={color} fontWeight={700}>GFI</text>}</g>;
    case 'switch': return <text x={0} y={0.8} fontSize={2.3} textAnchor="middle" fill={color} fontWeight={700} fontFamily="serif">$</text>;
    case 'exit': return <g><rect x={-1.3} y={-0.7} width={2.6} height={1.4} fill="var(--plan-paper)" stroke={color} strokeWidth={sw} /><text x={0} y={0.35} fontSize={0.9} textAnchor="middle" fill={color} fontWeight={700}>EXIT</text></g>;
    case 'panel': return <g><rect x={-2.6} y={-0.7} width={5.2} height={1.4} fill={color} stroke={color} strokeWidth={sw} /><text x={0} y={-1.3} fontSize={1.3} textAnchor="middle" fill={color} fontWeight={700}>L1BA3</text></g>;
    case 'junction': return <g><circle r={1} fill="var(--plan-paper)" stroke={color} strokeWidth={sw} /><text x={0} y={0.42} fontSize={1.1} textAnchor="middle" fill={color} fontWeight={700}>J</text>{label && <text x={1.4} y={-0.8} fontSize={1} fill={color} fontWeight={700}>{label}</text>}</g>;
    case 'pullbox': return <g><rect x={-0.8} y={-0.8} width={1.6} height={1.6} fill="var(--plan-paper)" stroke={color} strokeWidth={sw} /><text x={0} y={0.3} fontSize={0.75} textAnchor="middle" fill={color} fontWeight={700}>PB</text></g>;
    case 'fitting': return <path d="M0 -0.45 L0.45 0 L0 0.45 L-0.45 0 Z" fill={color} />;
    case 'splice': return <circle r={0.32} fill={color} />;
    case 'groundrod': return <g><circle r={0.9} fill="var(--plan-paper)" stroke={color} strokeWidth={sw} /><path d="M-0.9 0 H0.9 M0 -0.9 V0.9" stroke={color} strokeWidth={0.15} /><path d="M-0.8 1.4 H0.8 M-0.5 1.8 H0.5 M-0.2 2.2 H0.2" stroke={color} strokeWidth={0.18} /></g>;
    case 'lightningrod': return <g><path d="M0 -1.2 L1 0.8 L-1 0.8 Z" fill={color} fillOpacity={0.3} stroke={color} strokeWidth={sw} /><text x={1.3} y={0.3} fontSize={0.9} fill={color} fontWeight={700}>AT</text></g>;
    default: return <circle r={0.5} fill={color} />;
  }
}

const RUN_STYLE: Partial<Record<Kind, { w: number; dash?: string }>> = {
  conduit: { w: 0.5 }, wire: { w: 0.16, dash: '1 0.5' }, mc: { w: 0.28, dash: '2 0.8' },
  groundring: { w: 0.35, dash: '3 0.8 0.6 0.8' }, groundwire: { w: 0.28, dash: '1.6 0.6' },
};

/** Breaks a title into lines that fit the title block, at most two. */
function wrap(text: string, max: number) {
  const lines: string[] = [];
  for (const w of text.split(' ')) {
    const last = lines[lines.length - 1];
    if (last && (last + ' ' + w).length <= max) lines[lines.length - 1] = `${last} ${w}`;
    else lines.push(w);
  }
  return lines.length > 2 ? [lines[0], `${lines.slice(1).join(' ').slice(0, max - 1)}…`] : lines;
}

const pts2 = (r: Run) => r.pts.map((p) => `${p[0]},${p[1]}`).join(' ');

export default function Plan2D({ model, sheet, projectName, fileName, visible, selected, focus, flagLow, onHover, onSelect, mini, scanning }: {
  model: PlanModel; sheet: SheetKey; projectName: string; fileName: string;
  visible: (p: DetPlan) => boolean; selected: string | null; focus?: Focus | null; flagLow?: boolean;
  onHover?: (h: Hover | null) => void; onSelect?: (detId: string | null, inst?: Inst) => void; mini?: boolean; scanning?: boolean;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const [vb, setVb] = useState(FIT);
  const [tool, setTool] = useState<'pan' | 'measure'>('pan');
  const [measure, setMeasure] = useState<[number, number][]>([]);
  const [cursor, setCursor] = useState<[number, number] | null>(null);
  const drag = useRef<{ x: number; y: number; vb: typeof FIT; moved: boolean } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragged = useRef(false);
  const pinch = useRef<{ d: number; vb: typeof FIT } | null>(null);
  const segs = useMemo(() => wallSegments(), []);
  const sheetInfo = SHEETS.find((s) => s.key === sheet)!;

  const toSvg = useCallback((cx: number, cy: number) => {
    const el = svg.current;
    const m = el?.getScreenCTM();
    if (!el || !m) return { x: 0, y: 0 };
    const p = new DOMPoint(cx, cy).matrixTransform(m.inverse());
    return { x: p.x, y: p.y };
  }, []);

  const zoomAt = useCallback((cx: number, cy: number, f: number) => {
    const p = toSvg(cx, cy);
    setVb((v) => {
      const w = Math.min(PW * 1.4, Math.max(12, v.w * f));
      const k = w / v.w;
      return { x: p.x - (p.x - v.x) * k, y: p.y - (p.y - v.y) * k, w, h: v.h * k };
    });
  }, [toSvg]);

  useEffect(() => {
    const el = svg.current;
    if (!el || mini) return;
    const wheel = (e: WheelEvent) => { e.preventDefault(); zoomAt(e.clientX, e.clientY, Math.exp(e.deltaY * 0.0015)); };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [zoomAt, mini]);

  useEffect(() => {
    if (!focus) return;
    const [x0, y0, x1, y1] = focus.bounds;
    const w = Math.max(28, (x1 - x0) * 1.5 + 10);
    const h = Math.max(w * (PH / PW), (y1 - y0) * 1.5 + 10);
    const ww = Math.max(w, h * (PW / PH));
    setVb({ x: OX + (x0 + x1) / 2 - ww / 2, y: OY + (y0 + y1) / 2 - (ww * PH / PW) / 2, w: ww, h: ww * PH / PW });
  }, [focus]);

  const down = (e: React.PointerEvent) => {
    if (mini) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    dragged.current = false;
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), vb };
      drag.current = null;
      return;
    }
    drag.current = { x: e.clientX, y: e.clientY, vb, moved: false };
  };
  const move = (e: React.PointerEvent) => {
    if (mini) return;
    if (tool === 'measure') { const p = toSvg(e.clientX, e.clientY); setCursor([p.x - OX, p.y - OY]); }
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const v = pinch.current.vb;
      const w = Math.min(PW * 1.4, Math.max(12, v.w * (pinch.current.d / d)));
      const k = w / v.w;
      setVb({ x: v.x + (v.w - w) / 2, y: v.y + (v.h - v.h * k) / 2, w, h: v.h * k });
      return;
    }
    const g = drag.current;
    if (!g) return;
    if (!g.moved && Math.abs(e.clientX - g.x) + Math.abs(e.clientY - g.y) > 4) { g.moved = true; svg.current?.setPointerCapture(e.pointerId); }
    if (!g.moved) return;
    const rect = svg.current!.getBoundingClientRect();
    const scale = Math.max(g.vb.w / rect.width, g.vb.h / rect.height);
    setVb({ ...g.vb, x: g.vb.x - (e.clientX - g.x) * scale, y: g.vb.y - (e.clientY - g.y) * scale });
  };
  const up = (e: React.PointerEvent) => {
    if (mini) return;
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const g = drag.current;
    drag.current = null;
    if (g?.moved) dragged.current = true;
    if (g && !g.moved) {
      if (tool === 'measure') {
        const p = toSvg(e.clientX, e.clientY);
        const q: [number, number] = [p.x - OX, p.y - OY];
        setMeasure((m) => (m.length >= 2 ? [q] : [...m, q]));
      } else if ((e.target as Element).closest('[data-det]') == null) onSelect?.(null);
    }
  };

  const items = model.items.filter((i) => (sheet === 'all' || i.sheet === sheet) && visible(i));
  const dimmed = (id: string) => selected != null && selected !== id;
  const hoverProps = (detId: string, inst?: Inst, run?: Run) => ({
    'data-det': detId,
    style: { cursor: mini ? 'default' : 'pointer' },
    onPointerEnter: (e: React.PointerEvent) => onHover?.({ detId, inst, run, cx: e.clientX, cy: e.clientY }),
    onPointerMove: (e: React.PointerEvent) => onHover?.({ detId, inst, run, cx: e.clientX, cy: e.clientY }),
    onPointerLeave: () => onHover?.(null),
    onClick: (e: React.MouseEvent) => { if (tool === 'measure' || mini || dragged.current) return; e.stopPropagation(); onSelect?.(detId, inst); },
  });

  const m0 = measure[0], m1 = measure[1] ?? (tool === 'measure' && measure.length === 1 ? cursor : null);
  const legend = items.filter((i) => i.kind !== 'lump' && i.kind !== 'breaker').slice(0, 14);

  return (
    <div className={`plan2d ${mini ? 'mini' : ''} ${tool === 'measure' ? 'measuring' : ''}`}>
      <svg ref={svg} viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`} preserveAspectRatio="xMidYMid meet" role="img" aria-label={`${sheet} ${sheetInfo.title}`}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={() => setCursor(null)}>
        <rect x={0} y={0} width={PW} height={PH} className="p-paper" />
        <rect x={2} y={2} width={PW - 4} height={PH - 4} className="p-border" />

        {/* Title block */}
        <g className="p-tb">
          <line x1={144} y1={2} x2={144} y2={PH - 2} />
          {wrap(projectName.toUpperCase(), 20).map((l, i, a) => <text key={i} x={146} y={(a.length > 1 ? 6.5 : 8) + i * 2.6} className="p-tb-h">{l}</text>)}
          <text x={146} y={12.2} className="p-tb-s">ABC Electric CO · Electrical</text>
          <line x1={144} y1={14} x2={PW - 2} y2={14} />
          {!mini && <>
            <text x={146} y={19} className="p-tb-l">LEGEND</text>
            {legend.map((i, n) => (
              <g key={i.det.id} transform={`translate(148 ${23 + n * 4.2})`} opacity={dimmed(i.det.id) ? 0.35 : 1}>
                {RUN_STYLE[i.kind] ? <line x1={-1.6} x2={1.6} stroke={i.det.color} strokeWidth={RUN_STYLE[i.kind]!.w * 1.4} strokeDasharray={RUN_STYLE[i.kind]!.dash} /> : <g transform="scale(0.8)"><Glyph kind={i.kind} color={i.det.color} /></g>}
                <text x={3} y={0.5} className="p-tb-s">{i.det.name.length > 24 ? `${i.det.name.slice(0, 23)}…` : i.det.name}</text>
              </g>
            ))}
          </>}
          <line x1={144} y1={PH - 28} x2={PW - 2} y2={PH - 28} />
          <text x={146} y={PH - 23} className="p-tb-s">{fileName.length > 30 ? `${fileName.slice(0, 29)}…` : fileName}</text>
          <text x={146} y={PH - 19} className="p-tb-s">AI takeoff markup · Breeze.Ai</text>
          <text x={146} y={PH - 15} className="p-tb-s">Scale 1/8″ = 1′-0″</text>
          <text x={146} y={PH - 6} className="p-tb-no">{sheet === 'all' ? 'E-ALL' : sheet}</text>
          <text x={146} y={PH - 11} className="p-tb-l">{sheetInfo.title.toUpperCase()}</text>
        </g>

        <g transform={`translate(${OX} ${OY})`}>
          {/* Column and row grid */}
          {model.gridX.map((x, i) => (
            <g key={`gx${x}`} className="p-grid"><line x1={x} y1={-8} x2={x} y2={model.H + 6} /><circle cx={x} cy={-10} r={2} /><text x={x} y={-9.3} textAnchor="middle">{i + 1}</text></g>
          ))}
          {model.gridY.map((y, i) => (
            <g key={`gy${y}`} className="p-grid"><line x1={-8} y1={y} x2={model.W + 6} y2={y} /><circle cx={-10} cy={y} r={2} /><text x={-10} y={y + 0.7} textAnchor="middle">{String.fromCharCode(65 + i)}</text></g>
          ))}
          {/* Overall dimension */}
          <g className="p-dim">
            <line x1={0} y1={-4} x2={model.W} y2={-4} /><line x1={0} y1={-5} x2={0} y2={-3} /><line x1={model.W} y1={-5} x2={model.W} y2={-3} />
            <text x={model.W / 2} y={-4.6} textAnchor="middle">{fmtFtIn(model.W)}</text>
          </g>

          {/* Architecture underlay */}
          {model.rooms.map((r) => <rect key={r.no} x={r.x} y={r.y} width={r.w} height={r.h} className={`p-room ${r.type === 'corridor' ? 'corr' : ''}`} />)}
          {segs.map((s, i) => <line key={i} x1={s.a[0]} y1={s.a[1]} x2={s.b[0]} y2={s.b[1]} className={s.exterior ? 'p-wall ext' : 'p-wall'} />)}
          {model.doors.map((d, i) => {
            const r = d.w;
            return d.dir === 'h'
              ? <path key={i} className="p-door" d={`M${d.x - r / 2} ${d.y} L${d.x - r / 2} ${d.y + (d.y >= 40 || d.exterior ? -r : r)} A${r} ${r} 0 0 ${d.y >= 40 || d.exterior ? 1 : 0} ${d.x + r / 2} ${d.y}`} />
              : <path key={i} className="p-door" d={`M${d.x} ${d.y - r / 2} L${d.x + r} ${d.y - r / 2} A${r} ${r} 0 0 1 ${d.x} ${d.y + r / 2}`} />;
          })}
          {model.rooms.map((r) => (
            <g key={r.no} className="p-roomtag" transform={`translate(${r.x + r.w / 2} ${r.y + (r.type === 'corridor' ? r.h / 2 - 1 : r.h / 2 + (r.h > 20 ? 6 : 0))})`}>
              <text y={0} textAnchor="middle" className="nm">{r.name.toUpperCase()}</text>
              <rect x={-2.6} y={0.8} width={5.2} height={2.4} rx={0.3} /><text y={2.6} textAnchor="middle" className="no">{r.no}</text>
            </g>
          ))}

          {/* Markups: runs first, then symbols on top */}
          {items.flatMap((i) => i.runs.map((r) => {
            const st = RUN_STYLE[i.kind] ?? { w: 0.3 };
            const sel = selected === i.det.id;
            const low = flagLow && i.det.confidence < 0.8;
            return (
              <g key={r.id} {...hoverProps(i.det.id, undefined, r)} opacity={dimmed(i.det.id) ? 0.16 : i.det.status === 'rejected' ? 0.35 : 1}>
                {low && <polyline points={pts2(r)} fill="none" stroke="var(--warn)" strokeOpacity={0.35} strokeWidth={st.w + 1.4} strokeLinejoin="round" />}
                {sel && <polyline points={pts2(r)} fill="none" stroke={i.det.color} strokeOpacity={0.25} strokeWidth={st.w + 1.6} strokeLinejoin="round" />}
                <polyline points={pts2(r)} fill="none" stroke={i.det.color} strokeWidth={sel ? st.w * 1.8 : st.w} strokeDasharray={st.dash} strokeLinejoin="round" strokeLinecap="round" />
                <polyline points={pts2(r)} fill="none" stroke="transparent" strokeWidth={2.2} />
                {i.kind === 'mc' && <path transform={`translate(${r.pts[0][0]} ${r.pts[0][1]}) rotate(${Math.atan2(r.pts[1][1] - r.pts[0][1], r.pts[1][0] - r.pts[0][0]) * 180 / Math.PI})`} d="M0 0 L1.4 -0.6 L1.4 0.6 Z" fill={i.det.color} />}
              </g>
            );
          }))}
          {items.flatMap((i) => i.kind === 'breaker' ? [] : i.insts.map((n) => {
            const sel = selected === i.det.id;
            const low = flagLow && i.det.confidence < 0.8;
            const label = i.kind === 'junction' ? (/fan/i.test(i.det.name) ? 'EF' : 'EH') : undefined;
            return (
              <g key={n.id} transform={`translate(${n.x} ${n.y})`} {...hoverProps(i.det.id, n)} opacity={dimmed(i.det.id) ? 0.16 : i.det.status === 'rejected' ? 0.35 : 1}>
                {sel && <circle r={mini ? 3.4 : 2.6} fill={i.det.color} fillOpacity={0.18} stroke={i.det.color} strokeWidth={0.15} />}
                {low && <circle r={2.4} fill="none" stroke="var(--warn)" strokeWidth={0.25} strokeDasharray="0.7 0.45" />}
                <g transform={mini ? 'scale(1.5)' : undefined}><Glyph kind={i.kind} color={i.det.color} label={label} /></g>
                <circle r={2} fill="transparent" />
              </g>
            );
          }))}

          {/* Measure tool */}
          {m0 && (
            <g className="p-measure">
              <circle cx={m0[0]} cy={m0[1]} r={0.5} />
              {m1 && <>
                <line x1={m0[0]} y1={m0[1]} x2={m1[0]} y2={m1[1]} />
                <circle cx={m1[0]} cy={m1[1]} r={0.5} />
                <g transform={`translate(${(m0[0] + m1[0]) / 2} ${(m0[1] + m1[1]) / 2 - 1.6})`}>
                  <rect x={-5} y={-1.6} width={10} height={2.4} rx={0.4} />
                  <text textAnchor="middle" y={0.2}>{fmtFtIn(Math.hypot(m1[0] - m0[0], m1[1] - m0[1]))}</text>
                </g>
              </>}
            </g>
          )}

          {/* North arrow and scale bar */}
          <g transform={`translate(4 ${model.H + 12})`} className="p-scale">
            {[0, 8, 16, 32].map((ft, i, a) => i < a.length - 1 && <rect key={ft} x={ft} y={0} width={a[i + 1] - ft} height={1} className={i % 2 ? 'b' : 'w'} />)}
            {[0, 8, 16, 32].map((ft) => <text key={ft} x={ft} y={3} textAnchor="middle">{ft}′</text>)}
            <text x={36} y={1} >SCALE 1/8″ = 1′-0″</text>
          </g>
          <g transform={`translate(${model.W - 4} ${model.H + 13})`} className="p-north"><circle r={2.6} /><path d="M0 -2.6 L1.2 1.6 L0 0.8 L-1.2 1.6 Z" /><text y={-3.4} textAnchor="middle">N</text></g>
        </g>
        {scanning && <rect className="p-scan" x={0} width={PW} height={14} />}
      </svg>

      {!mini && (
        <div className="plan-tools">
          <button className={`btn btn-icon btn-sm ${tool === 'pan' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => { setTool('pan'); setMeasure([]); }} title="Pan and select" aria-label="Pan and select"><Hand size={15} /></button>
          <button className={`btn btn-icon btn-sm ${tool === 'measure' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => { setTool('measure'); setMeasure([]); }} title="Measure distance" aria-label="Measure distance"><Ruler size={15} /></button>
          <span className="plan-tools-sep" />
          <button className="btn btn-icon btn-sm btn-secondary" onClick={() => { const r = svg.current!.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, 0.75); }} title="Zoom in" aria-label="Zoom in"><Plus size={15} /></button>
          <button className="btn btn-icon btn-sm btn-secondary" onClick={() => { const r = svg.current!.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, 1.33); }} title="Zoom out" aria-label="Zoom out"><Minus size={15} /></button>
          <button className="btn btn-icon btn-sm btn-secondary" onClick={() => setVb(FIT)} title="Fit sheet" aria-label="Fit sheet"><Maximize size={15} /></button>
        </div>
      )}
      {!mini && tool === 'measure' && (
        <div className="plan-hint">{measure.length === 2 && m1 ? `${fmtFtIn(Math.hypot(m1[0] - m0![0], m1[1] - m0![1]))} · ${roomLabel(m0![0], m0![1])} → ${roomLabel(m1[0], m1[1])}` : measure.length === 1 ? 'Click the end point' : 'Click two points to measure'}{cursor && ` · ${gridRef(cursor[0], cursor[1])}`}</div>
      )}
    </div>
  );
}
