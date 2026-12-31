// Browser tests for the whole web app against the real API and a throwaway Postgres (see e2e/README.md).
// Every role signs in and walks every module in Chromium, Firefox, WebKit (Safari's engine) and an iPhone-sized WebKit.
import { defineConfig, devices } from '@playwright/test';

const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 4173);
const API_PORT = Number(process.env.E2E_API_PORT ?? 4100);
const DB = process.env.E2E_DATABASE_URL ?? 'postgres://breeze:breeze@localhost:5432/breeze_e2e';

export default defineConfig({
  testDir: './e2e',
  timeout: 240_000,
  expect: { timeout: 10_000 },
  // One shared database per run: tests that change settings (permissions, two-step sign-in) must not race the rest.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    video: 'off',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'iphone', use: { ...devices['iPhone 14'] } },
  ],
  webServer: [
    {
      // Wipes and seeds the test database, then serves the API.
      command: 'npx tsx src/scripts/seedE2e.ts && npx tsx src/index.ts',
      cwd: './server',
      url: `http://127.0.0.1:${API_PORT}/api/health`,
      timeout: 120_000,
      reuseExistingServer: !!process.env.E2E_REUSE,
      stdout: 'ignore',
      stderr: 'pipe',
      env: {
        NODE_ENV: 'development', DATABASE_URL: DB, PORT: String(API_PORT), HOST: '127.0.0.1',
        APP_URL: `http://localhost:${WEB_PORT}`, API_URL: `http://localhost:${WEB_PORT}`, CORS_ORIGINS: `http://localhost:${WEB_PORT}`,
        STORAGE_DRIVER: 'local', STORAGE_DIR: './.e2e-storage', AI_SIMULATOR: 'true', AUTH_RATE_LIMIT: '1000', SMTP_URL: '',
      },
    },
    {
      // The production build, pointed at the API like the live site (no demo box, no role preview).
      command: `npx vite build --outDir dist-e2e && npx vite preview --outDir dist-e2e --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      timeout: 240_000,
      reuseExistingServer: !!process.env.E2E_REUSE,
      stdout: 'ignore',
      stderr: 'pipe',
      env: { VITE_API_URL: '/api', API_PROXY: `http://127.0.0.1:${API_PORT}` },
    },
  ],
});
