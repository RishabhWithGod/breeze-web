import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { Maximize, Minus, Plus } from 'lucide-react';
import type { Detection, DrawingMark, DrawingRun, DrawingSheet } from '@/api/types';
import { pageMapper, type Box } from './drawing';

export interface SheetHover { detId: string | null; cx: number; cy: number; mark?: DrawingMark; run?: DrawingRun }
export interface SheetFocus { key: number; page: number; box: Box }
/** Review tools: click a spot, or drag a box round a symbol. Points come back in the sheet's shown page units. */
export interface SheetPick { mode: 'point' | 'box'; color?: string; onPick: (p: { point: [number, number]; box?: Box }) => void }
type Mapped = { w: number; h: number; pt: (x: number, y: number) => [number, number] };

const PAD = 12;
const MAX_CANVAS = 8192;
const NO_LINE = '#64748b';

/** One PDF page with the AI's marks drawn over it at their boxes. Wheel zooms at the cursor, drag pans. */
export default function PdfSheet({ doc, page, sheet, marks, runs, dets, show, selected, flagLow = true, focus, mini, scanning, pick, onSelect, onHover }: {
  doc: PDFDocumentProxy; page: number; sheet?: DrawingSheet; marks: DrawingMark[]; runs: DrawingRun[]; dets: Record<string, Detection>;
  show: (detId: string | null, excluded?: string | null) => boolean; selected: string | null; flagLow?: boolean; focus?: SheetFocus | null;
  mini?: boolean; scanning?: boolean; pick?: SheetPick | null; onSelect?: (detId: string | null, box?: Box) => void; onHover?: (h: SheetHover | null) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const task = useRef<RenderTask | null>(null);
  const [view, setView] = useState({ w: 0, h: 0 });
  const [map, setMap] = useState<Mapped | null>(null);
  const [zoom, setZoom] = useState(1);
  const [rendered, setRendered] = useState(false);
  const [band, setBand] = useState<{ a: [number, number]; b: [number, number] } | null>(null);
  const pendingScroll = useRef<{ x: number; y: number; sx: number; sy: number } | null>(null);
  const drag = useRef<{ x: number; y: number; sl: number; st: number; moved: boolean } | null>(null);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setView({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let off = false;
    setMap(null); setRendered(false);
    doc.getPage(page).then((p) => { if (!off) setMap(pageMapper(p, sheet)); });
    return () => { off = true; };
  }, [doc, page, sheet]);
  useEffect(() => { if (!mini) setZoom(1); }, [page, mini]);

  const fit = map && view.w ? Math.max(0.05, Math.min((view.w - PAD * 2) / map.w, (view.h - PAD * 2) / map.h)) : 0;
  const scale = fit * zoom;
  // The page sits centred while it's smaller than the view, with a margin once it's bigger.
  const pw = map ? map.w * scale : 0, ph = map ? map.h * scale : 0;
  const offX = Math.max(PAD, (view.w - pw) / 2), offY = Math.max(PAD, (view.h - ph) / 2);
  const off = useRef({ x: PAD, y: PAD });
  off.current = { x: offX, y: offY };

  // Draw the page. While zooming, the old bitmap stretches until the sharper one is ready.
  useEffect(() => {
    if (!map || !scale || !canvas.current) return;
    let off = false;
    const h = window.setTimeout(() => {
      doc.getPage(page).then((p) => {
        if (off || !canvas.current) return; // the view was closed while the page loaded
        const vp = p.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2, MAX_CANVAS / Math.max(vp.width, vp.height));
        const c = canvas.current;
        c.width = Math.floor(vp.width * dpr); c.height = Math.floor(vp.height * dpr);
        task.current?.cancel();
        const t = p.render({ canvasContext: c.getContext('2d')!, viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
        task.current = t;
        t.promise.then(() => { if (!off) setRendered(true); }).catch(() => undefined);
      });
    }, rendered ? 140 : 0);
    return () => { off = true; window.clearTimeout(h); };
  }, [doc, page, map, scale]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Zoom so page point (x, y) sits at screen point (sx, sy) inside the scroller. */
  const zoomAt = useCallback((z: number, x: number, y: number, sx: number, sy: number) => {
    pendingScroll.current = { x, y, sx, sy };
    setZoom(Math.min(24, Math.max(1, z)));
  }, []);
  useLayoutEffect(() => {
    const el = wrap.current, p = pendingScroll.current;
    if (!el || !p || !scale) return;
    pendingScroll.current = null;
    el.scrollLeft = off.current.x + p.x * scale - p.sx;
    el.scrollTop = off.current.y + p.y * scale - p.sy;
  }, [scale]);

  // Fly to a box: fit it in about a third of the view, centred.
  useEffect(() => {
    if (!focus || focus.page !== page || !map || !fit || mini) return;
    const b = focus.box;
    const [x0, y0] = map.pt(b[0], b[1]), [x1, y1] = map.pt(b[2], b[3]);
    const bw = Math.max(Math.abs(x1 - x0), 24), bh = Math.max(Math.abs(y1 - y0), 24);
    const z = Math.min(24, Math.max(1, Math.min(view.w / 3 / (bw * fit), view.h / 3 / (bh * fit))));
    pendingScroll.current = { x: (x0 + x1) / 2, y: (y0 + y1) / 2, sx: view.w / 2, sy: view.h / 2 };
    if (Math.abs(z - zoom) < 1e-6) { setZoom(z + 1e-6); } else setZoom(z);
  }, [focus?.key, map, fit]); // eslint-disable-line react-hooks/exhaustive-deps

  const onWheel = (e: React.WheelEvent) => {
    if (mini || !map || !wrap.current) return;
    const r = wrap.current.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const x = (wrap.current.scrollLeft + sx - offX) / scale, y = (wrap.current.scrollTop + sy - offY) / scale;
    zoomAt(zoom * Math.exp(-e.deltaY * 0.0018), x, y, sx, sy);
  };
  // React's wheel listener is passive; attach a real one so the page doesn't scroll while zooming.
  useEffect(() => {
    const el = wrap.current;
    if (!el || mini) return;
    const stop = (e: WheelEvent) => e.preventDefault();
    el.addEventListener('wheel', stop, { passive: false });
    return () => el.removeEventListener('wheel', stop);
  }, [mini]);

  const step = (k: number) => {
    if (!wrap.current || !map) return;
    const el = wrap.current;
    zoomAt(zoom * k, (el.scrollLeft + view.w / 2 - offX) / scale, (el.scrollTop + view.h / 2 - offY) / scale, view.w / 2, view.h / 2);
  };

  const down = (e: React.PointerEvent) => {
    if (mini || !wrap.current || e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, sl: wrap.current.scrollLeft, st: wrap.current.scrollTop, moved: false };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || !wrap.current) return;
    if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 4) d.moved = true;
    if (d.moved) { wrap.current.scrollLeft = d.sl - (e.clientX - d.x); wrap.current.scrollTop = d.st - (e.clientY - d.y); onHover?.(null); }
  };
  const up = () => { setTimeout(() => { drag.current = null; }, 0); };
  const clicked = () => !drag.current?.moved;

  // Marks in screen-ready page units, the selected line's on top.
  const shapes = useMemo(() => {
    if (!map) return { boxes: [], lines: [] };
    const mp = (m: { method?: string }) => (m.method === 'manual' ? (x: number, y: number): [number, number] => [x, y] : map.pt);
    const boxes = marks.filter((m) => show(m.detId, m.excluded)).map((m) => {
      const f = mp(m);
      const a = f(m.box[0], m.box[1]), b = f(m.box[2], m.box[3]);
      return { m, box: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])] as Box };
    }).sort((p, q) => Number(p.m.detId === selected) - Number(q.m.detId === selected));
    const lines = runs.filter((r) => show(r.detId)).map((r) => { const f = mp(r as { method?: string }); return { r, pts: r.path.map(([x, y]) => f(x, y)) }; });
    return { boxes, lines };
  }, [map, marks, runs, show, selected]);

  const anySel = !!selected && (shapes.boxes.some((s) => s.m.detId === selected) || shapes.lines.some((s) => s.r.detId === selected));
  const hoverAt = (e: React.PointerEvent | React.MouseEvent, h: Omit<SheetHover, 'cx' | 'cy'>) => { if (!drag.current?.moved) onHover?.({ ...h, cx: e.clientX, cy: e.clientY }); };
  const pad = map ? Math.max(2, 3 / Math.max(scale, 0.01)) : 2;

  /** Screen point to the sheet's shown page units. */
  const toPage = (e: { clientX: number; clientY: number }): [number, number] | null => {
    const svg = svgRef.current, m = svg?.getScreenCTM();
    if (!svg || !m) return null;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    return [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10];
  };
  const pickDown = (e: React.PointerEvent<SVGRectElement>) => {
    if (!pick || e.button !== 0) return;
    if (pick.mode === 'point') return; // a click; dragging still pans
    e.stopPropagation();
    const a = toPage(e);
    if (!a) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setBand({ a, b: a });
  };
  const pickMove = (e: React.PointerEvent<SVGRectElement>) => { if (band) { const b = toPage(e); if (b) setBand({ ...band, b }); } };
  const pickUp = (e: React.PointerEvent<SVGRectElement>) => {
    if (!pick || !band) return;
    e.stopPropagation();
    const b = toPage(e) ?? band.b;
    setBand(null);
    const box: Box = [Math.min(band.a[0], b[0]), Math.min(band.a[1], b[1]), Math.max(band.a[0], b[0]), Math.max(band.a[1], b[1])];
    if (box[2] - box[0] < 3 || box[3] - box[1] < 3) return;
    pick.onPick({ point: [Math.round((box[0] + box[2]) * 5) / 10, Math.round((box[1] + box[3]) * 5) / 10], box });
  };
  const pickClick = (e: React.MouseEvent<SVGRectElement>) => {
    e.stopPropagation();
    if (!pick || pick.mode !== 'point' || !clicked()) return;
    const p = toPage(e);
    if (p) pick.onPick({ point: p });
  };

  return (
    <div className={`pdfsheet ${mini ? 'mini' : ''}`}>
      <div ref={wrap} className="pdfsheet-scroll" onWheel={onWheel} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={() => { up(); onHover?.(null); }}>
        {map && scale > 0 && (
          <div style={{ width: pw + offX * 2, height: ph + offY * 2, position: 'relative' }}>
          <div className="pdfsheet-page" style={{ width: pw, height: ph, position: 'absolute', left: offX, top: offY }}>
            <canvas ref={canvas} style={{ width: map.w * scale, height: map.h * scale }} aria-label={`Drawing page ${page}`} role="img" />
            <svg ref={svgRef} width={map.w * scale} height={map.h * scale} viewBox={`0 0 ${map.w} ${map.h}`} onClick={() => { if (clicked() && !mini) onSelect?.(null); }}>
              {shapes.lines.map(({ r, pts }) => {
                const d = r.detId ? dets[r.detId] : undefined;
                const dim = anySel && r.detId !== selected;
                return <polyline key={r.id} points={pts.map((p) => p.join(',')).join(' ')} fill="none" stroke={d?.color ?? NO_LINE} strokeWidth={r.detId === selected ? 5 : 3}
                  strokeOpacity={dim ? 0.25 : d?.status === 'rejected' ? 0.35 : 0.85} strokeDasharray={d?.status === 'pending' ? '8 5' : undefined} vectorEffect="non-scaling-stroke" strokeLinejoin="round"
                  className="pdfsheet-hit" onPointerMove={(e) => hoverAt(e, { detId: r.detId, run: r })} onPointerLeave={() => onHover?.(null)}
                  onClick={(e) => { e.stopPropagation(); if (clicked()) onSelect?.(r.detId, boxFrom(r.path)); }} />;
              })}
              {shapes.boxes.map(({ m, box }) => {
                const d = m.detId ? dets[m.detId] : undefined;
                const color = d?.color ?? NO_LINE;
                const sel = m.detId === selected && !!selected;
                const dim = anySel && !sel;
                const status = d?.status ?? 'pending';
                const low = flagLow && !m.excluded && m.method !== 'manual' && m.confidence < 0.8;
                const [x0, y0, x1, y1] = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
                return (
                  <g key={m.id} className="pdfsheet-hit" opacity={dim ? 0.3 : m.excluded ? 0.55 : status === 'rejected' ? 0.45 : 1}
                    onPointerMove={(e) => hoverAt(e, { detId: m.detId, mark: m })} onPointerLeave={() => onHover?.(null)}
                    onClick={(e) => { e.stopPropagation(); if (clicked()) onSelect?.(m.detId, m.box); }}>
                    {low && <rect x={x0 - pad * 1.6} y={y0 - pad * 1.6} width={x1 - x0 + pad * 3.2} height={y1 - y0 + pad * 3.2} rx={pad * 2} fill="none" stroke="var(--warn)" strokeWidth={1.5} strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
                    <rect x={x0} y={y0} width={x1 - x0} height={y1 - y0} rx={pad * 0.6}
                      fill={m.excluded ? 'transparent' : color} fillOpacity={sel ? 0.28 : 0.14}
                      stroke={m.excluded ? NO_LINE : status === 'rejected' ? 'var(--danger)' : color} strokeWidth={sel ? 3 : 1.8}
                      strokeDasharray={m.excluded ? '2 3' : status === 'pending' ? '5 3' : undefined} vectorEffect="non-scaling-stroke" />
                    {status === 'rejected' && !m.excluded && <path d={`M${x0} ${y0}L${x1} ${y1}M${x1} ${y0}L${x0} ${y1}`} stroke="var(--danger)" strokeWidth={1.2} vectorEffect="non-scaling-stroke" />}
                  </g>
                );
              })}
              {pick && !mini && (
                <rect className="pdfsheet-pick" data-testid="sheet-pick" x={0} y={0} width={map.w} height={map.h} fill="transparent" style={{ cursor: 'crosshair' }}
                  onPointerDown={pickDown} onPointerMove={pickMove} onPointerUp={pickUp} onClick={pickClick} />
              )}
              {band && (
                <rect x={Math.min(band.a[0], band.b[0])} y={Math.min(band.a[1], band.b[1])} width={Math.abs(band.b[0] - band.a[0])} height={Math.abs(band.b[1] - band.a[1])}
                  fill={pick?.color ?? 'var(--accent)'} fillOpacity={0.12} stroke={pick?.color ?? 'var(--accent)'} strokeWidth={2} strokeDasharray="5 3" vectorEffect="non-scaling-stroke" pointerEvents="none" />
              )}
            </svg>
            {scanning && <div className="pdfsheet-scan" />}
          </div>
          </div>
        )}
        {(!map || !rendered) && <div className="pdfsheet-loading">Loading sheet…</div>}
      </div>
      {!mini && (
        <div className="pdfsheet-zoom" onPointerDown={(e) => e.stopPropagation()}>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => step(1 / 1.4)} aria-label="Zoom out" disabled={zoom <= 1}><Minus size={15} /></button>
          <span className="mono small">{Math.round(scale * 100)}%</span>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => step(1.4)} aria-label="Zoom in"><Plus size={15} /></button>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setZoom(1)} aria-label="Fit sheet" title="Fit sheet"><Maximize size={14} /></button>
        </div>
      )}
    </div>
  );
}

const boxFrom = (pts: [number, number][]): Box => [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
