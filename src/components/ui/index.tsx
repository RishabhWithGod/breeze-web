import { cloneElement, isValidElement, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ChevronRight, Search, MoreHorizontal, ArrowUp, ArrowDown } from 'lucide-react';
import { initials } from '@/lib/format';
import { AddressInput } from './AddressInput';

export { Modal, useConfirm } from './Modal';
export { ItemPicker, matchItems } from './ItemPicker';
export { AddressInput } from './AddressInput';
export { useToast } from './Toast';

/* ------------------------------------------------------------------ page */
export function PageHeader({ title, sub, crumbs, actions, badge }: {
  title: ReactNode; sub?: ReactNode; crumbs?: [string, string?][]; actions?: ReactNode; badge?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div style={{ minWidth: 0 }}>
        {crumbs && (
          <div className="crumbs">
            {crumbs.map(([label, to], i) => (
              <span key={i} className="row" style={{ gap: 6 }}>
                {to ? <Link to={to}>{label}</Link> : <span>{label}</span>}
                {i < crumbs.length - 1 && <ChevronRight size={13} />}
              </span>
            ))}
          </div>
        )}
        <div className="row wrap"><h1>{title}</h1>{badge}</div>
        {sub && <div className="sub">{sub}</div>}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </div>
  );
}

export function Card({ title, sub, actions, children, pad = true, className = '', footer }: {
  title?: ReactNode; sub?: ReactNode; actions?: ReactNode; children?: ReactNode; pad?: boolean; className?: string; footer?: ReactNode;
}) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <div className="card-head">
          <div><h2>{title}</h2>{sub && <div className="sub">{sub}</div>}</div>
          {actions && <div className="row">{actions}</div>}
        </div>
      )}
      {pad ? <div className="card-body">{children}</div> : children}
      {footer && <div className="card-foot">{footer}</div>}
    </section>
  );
}

/* ------------------------------------------------------------------ status */
const STATUS_TONE: Record<string, string> = {
  Active: 'ok', Approved: 'ok', Paid: 'ok', Done: 'ok', Completed: 'ok', 'In Progress': 'brand', 'In progress': 'brand',
  Scheduled: 'info', Sent: 'info', Submitted: 'warn', 'Ready for review': 'warn', Invited: 'warn', Bidding: 'violet',
  Analyzing: 'violet', Draft: 'gray', 'To do': 'gray', Uploaded: 'gray', 'On Hold': 'warn', Rejected: 'danger', Declined: 'danger',
  Overdue: 'danger', Void: 'gray', pending: 'warn', approved: 'ok', rejected: 'danger',
  Received: 'ok', 'Partially received': 'warn', Open: 'info', Signed: 'brand', Converted: 'ok', Passed: 'ok', Failed: 'danger',
  'Not scheduled': 'gray', Won: 'ok', Lost: 'danger', Preparing: 'gray', trialing: 'violet', Issued: 'ok', Pending: 'warn',
};
export const toneOf = (s: string) => STATUS_TONE[s] ?? 'gray';
export function Badge({ children, tone, plain }: { children: ReactNode; tone?: string; plain?: boolean }) {
  const t = tone ?? (typeof children === 'string' ? toneOf(children) : 'gray');
  return <span className={`badge b-${t} ${plain ? 'plain' : ''}`}>{children}</span>;
}

const AV_COLORS = ['#2563eb', '#0891b2', '#7c3aed', '#db2777', '#ea580c', '#16a34a', '#0f766e', '#9333ea'];
export function Avatar({ name, size }: { name: string; size?: 'lg' }) {
  const c = AV_COLORS[[...name].reduce((a, ch) => a + ch.charCodeAt(0), 0) % AV_COLORS.length];
  return <span className={`avatar ${size ?? ''}`} style={{ background: c }} title={name}>{initials(name)}</span>;
}
export function AvatarStack({ names, max = 4 }: { names: string[]; max?: number }) {
  return (
    <span className="avatar-stack">
      {names.slice(0, max).map((n) => <Avatar key={n} name={n} />)}
      {names.length > max && <span className="avatar" style={{ background: '#94a3b8' }}>+{names.length - max}</span>}
    </span>
  );
}

export function Empty({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="ic">{icon}</div>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Stat({ label, value, delta, icon, tone }: { label: ReactNode; value: ReactNode; delta?: ReactNode; icon?: ReactNode; tone?: string }) {
  return (
    <div className="card stat">
      <div className="label" style={tone ? { color: `var(--${tone})` } : undefined}>{icon}{label}</div>
      <div className="value">{value}</div>
      {delta && <div className="delta">{delta}</div>}
    </div>
  );
}

export function Progress({ value, tone, size }: { value: number; tone?: 'ok'; size?: 'lg' }) {
  return <div className={`progress ${tone ?? ''} ${size ?? ''}`}><i style={{ width: `${Math.max(0, Math.min(100, value))}%` }} /></div>;
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { key: T; label: string; count?: number }[]; value: T; onChange: (k: T) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.key} role="tab" aria-selected={value === t.key} className={value === t.key ? 'on' : ''} onClick={() => onChange(t.key)}>
          {t.label}{t.count !== undefined && <span className="n">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Seg<T extends string>({ options, value, onChange }: { options: { key: T; label: ReactNode }[]; value: T; onChange: (k: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => <button key={o.key} type="button" className={value === o.key ? 'on' : ''} onClick={() => onChange(o.key)}>{o.label}</button>)}
    </div>
  );
}

export function Stepper({ steps, current }: { steps: string[]; current: number }) {
  return (
    <div className="stepper">
      {steps.map((s, i) => (
        <div key={s} className="row" style={{ flex: i < steps.length - 1 ? 1 : 'none', gap: 0 }}>
          <div className={`s ${i === current ? 'on' : i < current ? 'done' : ''}`}><i>{i < current ? '✓' : i + 1}</i><span>{s}</span></div>
          {i < steps.length - 1 && <div className={`ln ${i < current ? 'done' : ''}`} />}
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ menu */
export function Menu({ children, trigger }: { children: ReactNode; trigger?: ReactNode }) {
  const [open, setOpen] = useState(false);
  // Fixed-position, viewport coordinates: a table's horizontal-scroll wrapper clips absolutely
  // positioned children, which cut the dropdown off when the row was near the bottom of the table.
  const [pos, setPos] = useState({ top: 0, right: 0 });
  const ref = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]') ?? [])];
  const close = (refocus = true) => { setOpen(false); if (refocus) ref.current?.querySelector<HTMLElement>('button, a')?.focus(); };
  const toggle = () => setOpen((o) => {
    if (!o && ref.current) { const r = ref.current.getBoundingClientRect(); setPos({ top: r.bottom + 6, right: window.innerWidth - r.right }); }
    return !o;
  });
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) setOpen(false); };
    const onScroll = () => setOpen(false);
    document.addEventListener('mousedown', h);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', onScroll);
    items()[0]?.focus();
    return () => { document.removeEventListener('mousedown', h); window.removeEventListener('scroll', onScroll, true); window.removeEventListener('resize', onScroll); };
  }, [open]);
  // Escape closes and returns focus to the trigger; arrow keys, Home and End move between items.
  const onKey = (e: ReactKeyboardEvent) => {
    if (!open) { if (e.key === 'ArrowDown') { e.preventDefault(); toggle(); } return; }
    const list = items(); const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); list[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); list[list.length - 1]?.focus(); }
    else if (e.key === 'Tab') setOpen(false);
  };
  return (
    <div className="menu-wrap" ref={ref} onClick={(e) => e.stopPropagation()} onKeyDown={onKey}>
      <span onClick={toggle} aria-haspopup="menu" aria-expanded={open}>
        {trigger ?? <button className="btn btn-ghost btn-icon btn-sm" aria-label="More actions"><MoreHorizontal size={18} /></button>}
      </span>
      {open && createPortal(
        <div className="menu" role="menu" ref={menu} style={{ position: 'fixed', top: pos.top, right: pos.right }} onClick={() => close(false)}>{children}</div>,
        document.body,
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ forms */
export function Field({ label, error, hint, children, optional, className }: {
  label?: ReactNode; error?: string; hint?: ReactNode; children: ReactNode; optional?: boolean; className?: string;
}) {
  // Link the label, hint and error to the control when the control is a plain input, select or textarea (or AddressInput).
  const uid = useId();
  const note = error || hint ? `${uid}-note` : undefined;
  let control = children;
  let forId: string | undefined;
  if (isValidElement<Record<string, unknown>>(children) && ((typeof children.type === 'string' && ['input', 'select', 'textarea'].includes(children.type)) || children.type === AddressInput)) {
    forId = (children.props.id as string | undefined) ?? uid;
    control = cloneElement(children, { id: forId, 'aria-invalid': error ? true : undefined, 'aria-describedby': note });
  }
  return (
    <div className={`field ${className ?? ''}`}>
      {label && <label htmlFor={forId}>{label}{optional && <span className="opt"> (optional)</span>}</label>}
      {control}
      {error ? <span className="err" role="alert" id={note}>{error}</span> : hint ? <span className="hint" id={note}>{hint}</span> : null}
    </div>
  );
}

export function SearchInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <div className="input-group">
      <span className="pre" style={{ top: 10 }}><Search size={15} /></span>
      <input className="input has-icon" style={{ height: 36 }} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder ?? 'Search'} />
    </div>
  );
}

/* ------------------------------------------------------------------ table sorting */
export type SortState<K extends string> = { key: K; dir: 1 | -1 };
export function useSort<T, K extends string>(rows: T[], get: Record<K, (r: T) => string | number>, initial: SortState<NoInfer<K>>) {
  const [sort, setSort] = useState(initial);
  const sorted = [...rows].sort((a, b) => {
    const x = get[sort.key](a), y = get[sort.key](b);
    return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
  });
  const th = (key: K, label: ReactNode, className = '') => (
    <th className={`sortable ${className}`} onClick={() => setSort((s) => ({ key, dir: s.key === key ? (-s.dir as 1 | -1) : 1 }))}>
      <span className="row" style={{ gap: 4, display: 'inline-flex' }}>
        {label}{sort.key === key && (sort.dir === 1 ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
      </span>
    </th>
  );
  return { sorted, th };
}

export function Kv({ items, cols1 }: { items: [ReactNode, ReactNode][]; cols1?: boolean }) {
  return <div className={`kv ${cols1 ? 'cols1' : ''}`}>{items.map(([a, b], i) => <div key={i}><small>{a}</small><b>{b}</b></div>)}</div>;
}

/** Placeholder while a page loads: shimmering blocks in the shape of a page header, tiles and a list. */
export function Spinner({ small }: { small?: boolean } = {}) {
  if (small) return <div className="empty"><div className="muted">Loading…</div></div>;
  return (
    <div className="skeleton" role="status" aria-label="Loading">
      <i className="sk h" /><i className="sk s" />
      <div className="sk-row"><i className="sk t" /><i className="sk t" /><i className="sk t" /></div>
      <i className="sk b" />
    </div>
  );
}
