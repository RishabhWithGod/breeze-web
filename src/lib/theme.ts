export type Theme = 'light' | 'dark';
const KEY = 'breeze.theme';

export function getTheme(): Theme {
  try {
    const t = localStorage.getItem(KEY);
    if (t === 'light' || t === 'dark') return t;
  } catch { /* ignore */ }
  // Light is the default look; dark is one click away in the top bar.
  return 'light';
}
export function setTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem(KEY, t); } catch { /* ignore */ }
}
export function applyStoredTheme() {
  document.documentElement.dataset.theme = getTheme();
}
