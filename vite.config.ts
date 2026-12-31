import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { fileURLToPath, URL } from 'node:url';

// `npm run build:preview` produces one self-contained HTML file (hash routing, everything inlined)
// for sharing a preview. `npm run build` produces a normal multi-file production build.
export default defineConfig(({ mode }) => ({
  plugins: [react(), ...(mode === 'preview' ? [viteSingleFile()] : [])],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // three.js (3D viewer) and pdf.js (PDF measuring, worker inlined) are big but only load when those screens open.
  // With VITE_API_URL=/api, `npm run dev` forwards API calls to the Node server (server/, port 4000 by default).
  // cors: false stops Vite's own CORS preflight handler from answering /api OPTIONS requests with a wildcard
  // Access-Control-Allow-Origin before the proxy below ever sees them, which browsers reject for credentialed requests.
  server: { cors: false, proxy: { '/api': { target: process.env.API_PROXY ?? 'http://localhost:4000', changeOrigin: true } } },
  build: mode === 'preview' ? { outDir: 'dist-preview', assetsInlineLimit: 100_000_000 } : { chunkSizeWarningLimit: 1800 },
}));
