import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, HashRouter, MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@/components/ui/Toast';
import { ConfirmProvider } from '@/components/ui/Modal';
import { applyStoredTheme } from '@/lib/theme';
import App from './App';
import { ApiError } from '@/api/errors';
import { AppErrorBoundary, reloadOnceForNewVersion } from '@/components/AppErrorBoundary';
import './styles/global.css';
import './styles/theme.css';

applyStoredTheme();

// After an update the old page's lazy-loaded files are gone: load the new version instead of showing a blank page.
window.addEventListener('vite:preloadError', (e) => { e.preventDefault(); reloadOnceForNewVersion(); });

// Retry a request that hit a server restart or a dropped connection (no status, or 5xx); never retry 4xx answers.
const transient = (err: unknown) => !(err instanceof ApiError) || !err.status || err.status >= 500;

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: false, retry: (n, err) => n < 3 && transient(err), retryDelay: (n) => Math.min(1000 * 2 ** n, 5000) } },
});

// VITE_ROUTER picks the router: 'browser' (default, needs the server to serve index.html for every path),
// 'hash' for static hosting without rewrites, or 'memory' for the embedded single-file preview.
const Router = { hash: HashRouter, memory: MemoryRouter, browser: BrowserRouter }[(import.meta.env.VITE_ROUTER as string) || 'browser'] ?? BrowserRouter;

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <ConfirmProvider>
          <AppErrorBoundary>
            <Router>
              <App />
            </Router>
          </AppErrorBoundary>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
