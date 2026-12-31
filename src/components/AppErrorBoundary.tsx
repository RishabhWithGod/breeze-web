import { Component, type ReactNode } from 'react';

const KEY = 'breeze:reloaded-for-update';

/** Reload the page once to pick up a newer version (its files changed after an update). */
export function reloadOnceForNewVersion() {
  let last = 0;
  try { last = Number(sessionStorage.getItem(KEY) || 0); } catch { /* storage blocked */ }
  if (Date.now() - last < 30_000) return false; // already tried just now: don't loop
  try { sessionStorage.setItem(KEY, String(Date.now())); } catch { /* storage blocked */ }
  window.location.reload();
  return true;
}

const isLoadError = (e: unknown) => /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|ChunkLoadError/i.test(String((e as Error)?.message ?? e));

/** Shows a friendly "reload" card instead of a blank page when a screen fails to draw. */
export class AppErrorBoundary extends Component<{ children: ReactNode; resetKey?: string; inline?: boolean }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch(error: unknown) {
    console.error(error);
    if (isLoadError(error)) reloadOnceForNewVersion();
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className={this.props.inline ? 'page' : ''} style={this.props.inline ? undefined : { minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 16 }}>
        <div className="card" style={{ maxWidth: 440, margin: '48px auto', padding: 24, textAlign: 'center' }}>
          <h2 style={{ marginTop: 0 }}>This page didn't load</h2>
          <p className="muted">Please reload to try again. Your work is saved.</p>
          <button className="btn btn-primary" onClick={() => window.location.reload()}>Reload</button>
        </div>
      </div>
    );
  }
}
