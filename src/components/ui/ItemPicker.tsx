import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { money } from '@/lib/format';

/** Every typed word must appear somewhere in the item, so "12 str" finds "#12 THHN Stranded". */
type Item = { id: string; name: string; unit: string; unitCost: number; category?: string; sku?: string };

export function matchItems<T extends { name: string; category?: string; sku?: string }>(items: T[], q: string): T[] {
  const words = q.toLowerCase().replace(/[#"”]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  // Whole-word hits rank first, so "2 emt" puts 2" EMT ahead of 1/2" EMT.
  const scored = items.map((c, i) => {
    const hay = `${c.name} ${c.category ?? ''} ${c.sku ?? ''}`.toLowerCase();
    if (!words.every((w) => hay.includes(w))) return null;
    const tokens = hay.replace(/[#"”,()]/g, ' ').split(/\s+/);
    const score = words.reduce((a, w) => a + (tokens.includes(w) ? 2 : tokens.some((t) => t.startsWith(w)) ? 1 : 0), 0);
    return { c, i, score };
  }).filter((x): x is { c: T; i: number; score: number } => !!x);
  return scored.sort((a, b) => b.score - a.score || a.i - b.i).map((x) => x.c);
}

interface Props {
  items: Item[];
  value: string | null;
  onChange: (id: string | null) => void;
  placeholder?: string;
  noneLabel?: string;
  disabled?: boolean;
  className?: string;
  showPrice?: boolean;
  ariaLabel?: string;
}

/** A type-to-search price list picker. Shows the chosen item; typing filters the list as you go. */
export function ItemPicker({ items, value, onChange, placeholder = 'Type to search the price list…', noneLabel, disabled, className, showPrice = true, ariaLabel }: Props) {
  const chosen = items.find((c) => c.id === value);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; up: boolean } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const matches = matchItems(items, q).slice(0, 60);
  const rows: (Item | null)[] = noneLabel && !q.trim() ? [null, ...matches] : matches;

  // The list is drawn over the page, so a table or card that scrolls can't clip it.
  useLayoutEffect(() => {
    if (!open || !input.current) return;
    const place = () => {
      const r = input.current!.getBoundingClientRect();
      const up = r.bottom + 280 > window.innerHeight && r.top > 300;
      setPos({ left: r.left, top: up ? r.top - 4 : r.bottom + 4, width: Math.max(r.width, 300), up });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => { window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [open]);
  useEffect(() => { setHi(0); }, [q]);
  useEffect(() => { list.current?.querySelector<HTMLElement>(`[data-i="${hi}"]`)?.scrollIntoView({ block: 'nearest' }); }, [hi]);

  const pick = (c: Item | null) => { onChange(c?.id ?? null); setOpen(false); setQ(''); input.current?.blur(); };
  return (
    <>
      <input
        ref={input}
        className={`input ${className ?? ''}`}
        disabled={disabled}
        aria-label={ariaLabel ?? 'Price list item'}
        role="combobox"
        aria-expanded={open}
        autoComplete="off"
        placeholder={chosen ? chosen.name : noneLabel ?? placeholder}
        value={open ? q : chosen ? (showPrice ? `${chosen.name} · ${money(chosen.unitCost)}/${chosen.unit}` : chosen.name) : ''}
        onFocus={() => { setQ(''); setOpen(true); }}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(rows.length - 1, h + 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
          else if (e.key === 'Enter') { e.preventDefault(); if (rows.length) pick(rows[hi] ?? null); }
          else if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); input.current?.blur(); }
        }}
      />
      {open && pos && createPortal(
        <div ref={list} className="item-picker" role="listbox"
          style={{ left: pos.left, width: pos.width, ...(pos.up ? { bottom: window.innerHeight - pos.top } : { top: pos.top }) }}
          onMouseDown={(e) => e.preventDefault()}>
          {rows.map((c, i) => (
            <div key={c?.id ?? 'none'} data-i={i} role="option" aria-selected={i === hi} className={`item-picker-row ${i === hi ? 'on' : ''} ${c && c.id === value ? 'chosen' : ''}`}
              onMouseEnter={() => setHi(i)} onClick={() => pick(c)}>
              {c ? <><span className="item-picker-name">{c.name}{c.category && <small className="muted"> · {c.category}</small>}</span>{showPrice && <span className="mono small muted">{money(c.unitCost)}/{c.unit}</span>}</>
                : <span className="muted">{noneLabel}</span>}
            </div>
          ))}
          {!matches.length && <div className="item-picker-row muted">No items match “{q}”.</div>}
        </div>,
        document.body,
      )}
    </>
  );
}
