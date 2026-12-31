import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Zap } from 'lucide-react';
import { isElectricalSheet, resolveSheet } from './sheetText';

/** "Go to" box: type a page ("90") or a sheet ("E101") and press Enter, or pick from the list of sheets. */
export function SheetJump({ pages, page, names, onPage }: { pages: number; page: number; names: Map<number, string | null | undefined>; onPage: (p: number) => void }) {
  const [q, setQ] = useState('');
  const [bad, setBad] = useState(false);
  const [open, setOpen] = useState(false);
  const [elecOnly, setElecOnly] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);
  const go = () => {
    const p = resolveSheet(q, pages, names);
    if (p) { onPage(p); setQ(''); setBad(false); setOpen(false); } else setBad(true);
  };
  const all = Array.from({ length: pages }, (_, i) => i + 1);
  const elec = all.filter((p) => isElectricalSheet(names.get(p)));
  const list = (elecOnly && elec.length ? elec : all).filter((p) => !q.trim() || /^\d+$/.test(q.trim()) || (names.get(p) ?? '').toUpperCase().replace(/[\s\-.]/g, '').includes(q.toUpperCase().replace(/[\s\-.]/g, '')));
  return (
    <div className="sheet-jump" ref={box}>
      <input className={`input input-sm mono ${bad ? 'invalid' : ''}`} style={{ width: 150 }} value={q} placeholder="Go to page or sheet"
        title='Type a page number like "90" or a sheet like "E101", then press Enter' aria-label="Go to page or sheet"
        onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setBad(false); setOpen(true); }}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } if (e.key === 'Escape') { setOpen(false); (e.target as HTMLInputElement).blur(); } }} />
      <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={() => setOpen((o) => !o)} aria-label="List of sheets"><ChevronDown size={15} /></button>
      {open && (
        <div className="sheet-jump-list">
          {elec.length > 0 && <label className="sheet-jump-filter"><input type="checkbox" checked={elecOnly} onChange={(e) => setElecOnly(e.target.checked)} /><Zap size={13} />Electrical sheets only ({elec.length})</label>}
          {bad && <div className="muted small" style={{ padding: '6px 10px' }}>No page or sheet “{q}”.</div>}
          {list.map((p) => (
            <button key={p} type="button" className={`sheet-jump-row ${p === page ? 'on' : ''}`} onClick={() => { onPage(p); setQ(''); setOpen(false); }}>
              <span className="mono">{names.get(p) ?? '—'}</span><span className="muted small">page {p}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
