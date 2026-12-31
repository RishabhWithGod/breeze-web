// Formatting and date helpers used across the app.

export const money = (n: number, digits = 2) =>
  (n < 0 ? '-$' : '$') +
  Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });

export const num = (n: number, digits = 0) =>
  n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });

export const pct = (n: number, digits = 1) => `${n.toFixed(digits)}%`;

export const uid = (prefix = '') => prefix + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

const pad = (n: number) => String(n).padStart(2, '0');

export const toISODate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const today = () => toISODate(new Date());
/** "12 Main St, Columbus, OH 43215" with no stray commas when a part is blank. */
export const fmtAddress = (a?: { address?: string | null; city?: string | null; state?: string | null; zip?: string | null } | null) => {
  if (!a) return '';
  const stateZip = [a.state, a.zip].map((x) => x?.trim()).filter(Boolean).join(' ');
  return [a.address, a.city, stateZip].map((x) => x?.trim()).filter(Boolean).join(', ');
};
export const parseDate = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
export const addDays = (s: string, days: number) => {
  const d = parseDate(s);
  d.setDate(d.getDate() + days);
  return toISODate(d);
};
export const daysBetween = (a: string, b: string) =>
  Math.round((parseDate(b).getTime() - parseDate(a).getTime()) / 86_400_000);

export const fmtDate = (s?: string | null, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' }) =>
  s ? parseDate(s.slice(0, 10)).toLocaleDateString('en-US', opts) : '—';
export const fmtShort = (s?: string | null) => fmtDate(s, { month: 'short', day: 'numeric' });
export const fmtDateTime = (s: string) =>
  new Date(s).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export const timeAgo = (s: string) => {
  const diff = (Date.now() - new Date(s).getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
  return fmtDate(s);
};

/** Minutes worked between two HH:mm times, minus a break. Handles shifts past midnight. */
export const workedMinutes = (start: string, end: string, breakMin: number) => {
  const [h1, m1] = start.split(':').map(Number);
  const [h2, m2] = end.split(':').map(Number);
  let t = h2 * 60 + m2 - (h1 * 60 + m1);
  if (t < 0) t += 1440;
  return Math.max(0, t - (breakMin || 0));
};
export const hm = (min: number) => {
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return m ? `${h}h ${m}m` : `${h}h`;
};
export const to12h = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
};

export const initials = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]!.toUpperCase()).join('');

/** 6145551234 → (614) 555-1234; anything else is shown as typed. */
export const fmtPhone = (s?: string | null) => {
  const d = (s ?? '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (s ?? '');
};

/** Formats as the user types, capped at 10 digits: 614 → (614) 555 → (614) 555-1234. */
export const inputPhone = (s: string) => {
  const d = s.replace(/\D/g, '').slice(0, 10);
  if (d.length <= 3) return d;
  if (d.length <= 6) return `(${d.slice(0, 3)}) ${d.slice(3)}`;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
};
