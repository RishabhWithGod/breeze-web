import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import type { Takeoff } from '@/api/types';

/** A circular progress meter. Draws approved (green) and rejected (red) arcs, or one live arc when only `value` is given. */
export function Ring({ value, approved, rejected, total, size = 156, stroke = 10, children }: {
  value?: number; approved?: number; rejected?: number; total?: number; size?: number; stroke?: number; children?: ReactNode;
}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const arcs: { len: number; off: number; color: string; glow?: string }[] = [];
  if (total != null) {
    const a = total ? (approved ?? 0) / total : 0;
    const rj = total ? (rejected ?? 0) / total : 0;
    arcs.push({ len: a * c, off: 0, color: '#22c55e', glow: 'rgba(34,197,94,.6)' });
    arcs.push({ len: rj * c, off: a * c, color: '#f87171' });
  } else {
    arcs.push({ len: (Math.max(0, Math.min(100, value ?? 0)) / 100) * c, off: 0, color: 'url(#ring-live)', glow: 'rgba(62,230,255,.7)' });
  }
  return (
    <div className="ring" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <defs><linearGradient id="ring-live" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#5b82ff" /><stop offset="1" stopColor="#3ee6ff" /></linearGradient></defs>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(126,170,255,.14)" strokeWidth={stroke} />
        {arcs.map((a, i) => a.len > 0 && (
          <circle key={i} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={a.color} strokeWidth={stroke} strokeLinecap={arcs.length > 1 ? 'butt' : 'round'}
            strokeDasharray={`${a.len} ${c}`} strokeDashoffset={-a.off} style={{ transition: 'stroke-dasharray .5s ease', filter: a.glow ? `drop-shadow(0 0 6px ${a.glow})` : undefined }} />
        ))}
      </svg>
      <div className="val"><div>{children}</div></div>
    </div>
  );
}

function rng(seed: string) {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}

/** A small blueprint-style floor plan, generated from the takeoff id so each drawing card looks different. */
export function DrawingThumb({ seed, marks = 0 }: { seed: string; marks?: number }) {
  const { rooms, dots, runs } = useMemo(() => {
    const r = rng(seed);
    const W = 300, H = 150, x0 = 26, y0 = 22, w = W - 52, h = H - 44;
    const cols = 3 + Math.floor(r() * 3);
    const splitY = y0 + h * (0.45 + r() * 0.15);
    const rooms: [number, number, number, number][] = [];
    let x = x0;
    for (let i = 0; i < cols; i++) {
      const cw = i === cols - 1 ? x0 + w - x : (w / cols) * (0.7 + r() * 0.6);
      rooms.push([x, y0, cw, splitY - y0]);
      x += cw;
    }
    const lower = 2 + Math.floor(r() * 3);
    x = x0;
    for (let i = 0; i < lower; i++) {
      const cw = i === lower - 1 ? x0 + w - x : (w / lower) * (0.7 + r() * 0.6);
      rooms.push([x, splitY + 10, cw, y0 + h - splitY - 10]);
      x += cw;
    }
    const n = Math.min(40, Math.max(8, marks));
    const palette = ['#3ee6ff', '#5b82ff', '#4ade80', '#fbbf24', '#f472b6'];
    const dots = Array.from({ length: n }, () => ({ x: x0 + 6 + r() * (w - 12), y: y0 + 6 + r() * (h - 12), c: palette[Math.floor(r() * palette.length)] }));
    const runs = Array.from({ length: 3 }, () => { const a = dots[Math.floor(r() * n)], b = dots[Math.floor(r() * n)]; return `M${a.x},${a.y} L${b.x},${a.y} L${b.x},${b.y}`; });
    return { rooms, dots, runs };
  }, [seed, marks]);
  return (
    <svg viewBox="0 0 300 150" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <pattern id={`g-${seed}`} width="10" height="10" patternUnits="userSpaceOnUse"><path d="M10 0H0V10" fill="none" stroke="rgba(126,170,255,.10)" strokeWidth=".6" /></pattern>
        <radialGradient id={`v-${seed}`} cx=".75" cy="0" r="1"><stop offset="0" stopColor="rgba(62,230,255,.18)" /><stop offset="1" stopColor="rgba(62,230,255,0)" /></radialGradient>
      </defs>
      <rect width="300" height="150" fill={`url(#g-${seed})`} />
      <rect width="300" height="150" fill={`url(#v-${seed})`} />
      {rooms.map(([x, y, w, h], i) => <rect key={i} x={x} y={y} width={w} height={h} fill="rgba(126,170,255,.04)" stroke="rgba(200,220,255,.55)" strokeWidth="1.1" />)}
      {runs.map((d, i) => <path key={i} d={d} fill="none" stroke="#3ee6ff" strokeOpacity=".55" strokeWidth="1" strokeDasharray="3 3" />)}
      {dots.map((d, i) => <circle key={i} cx={d.x} cy={d.y} r="2.2" fill={d.c} opacity=".95" />)}
    </svg>
  );
}

/** Review progress for the viewer bar: a segmented meter, and a sign-off link once every item is reviewed. */
export function ReviewMeter({ t }: { t: Takeoff }) {
  const n = t.detections.length;
  const a = t.detections.filter((d) => d.status === 'approved').length;
  const r = t.detections.filter((d) => d.status === 'rejected').length;
  const left = n - a - r;
  if (t.status === 'Approved') return null;
  if (n && !left) return <Link className="btn btn-sm btn-primary review-meter-done" to={`/takeoffs/${t.id}`}><CheckCircle2 size={15} />All reviewed · Sign off</Link>;
  return (
    <div className="review-meter" title={`${a} approved · ${r} rejected · ${left} to review`}>
      <span className="mono"><b>{a + r}</b>/{n}</span>
      <div className="rm-bar"><i className="a" style={{ width: `${n ? (a / n) * 100 : 0}%` }} /><i className="r" style={{ width: `${n ? (r / n) * 100 : 0}%` }} /></div>
      <span className="muted small hide-sm">reviewed</span>
    </div>
  );
}
