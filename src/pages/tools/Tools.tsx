import { Link } from 'react-router-dom';
import { Palette, Cable, TrendingDown, Ruler, ArrowRight } from 'lucide-react';
import { useList } from '@/api/hooks';
import type { ToolKey } from '@/api/types';
import { PageHeader } from '@/components/ui';

export const TOOLS: { key: ToolKey; icon: JSX.Element; title: string; desc: string }[] = [
  { key: 'circuit', icon: <Palette size={26} />, title: 'Panel schedule & circuit colors', desc: 'Lay out a panel, color-code conductors by phase and check phase balance.' },
  { key: 'conduit', icon: <Cable size={26} />, title: 'Conduit fill', desc: 'Check fill against NEC Chapter 9 and find the smallest conduit that works.' },
  { key: 'voltage', icon: <TrendingDown size={26} />, title: 'Voltage drop', desc: 'Voltage drop for branch circuits and feeders, with the right wire size.' },
  { key: 'measure', icon: <Ruler size={26} />, title: 'Measurements & wire pulls', desc: 'Convert length, area and volume, and size a wire pull with makeup.' },
];

export default function Tools() {
  const calcs = useList('calcs').data;
  return (
    <div className="page">
      <PageHeader title="Electrical tools" sub="NEC-based calculators for the field and for estimating. Save results to a project." />
      <div className="grid g2">
        {TOOLS.map((t) => (
          <Link key={t.key} to={`/tools/${t.key}`} className="card card-pad" style={{ color: 'inherit', textDecoration: 'none' }}>
            <div className="row" style={{ alignItems: 'flex-start', gap: 16 }}>
              <span style={{ width: 54, height: 54, borderRadius: 14, background: 'var(--brand-50)', color: 'var(--brand)', display: 'grid', placeItems: 'center', flex: 'none' }}>{t.icon}</span>
              <div style={{ flex: 1 }}><h2>{t.title}</h2><p className="muted mt8">{t.desc}</p><div className="muted small mt8">{calcs.filter((c) => c.tool === t.key).length} saved calculations</div></div>
              <ArrowRight size={18} className="muted" />
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
