// Shared test helpers: who can sign in, a signed-in page per role, and the checks every page must pass
// (no console errors, no crashed screens, no AI-vendor wording).
import { test as base, expect, type Page } from '@playwright/test';

export const PASSWORD = process.env.E2E_PASSWORD ?? 'Breeze2026!';

export const ROLES = {
  Owner: 'john@abcelectric.com',
  Admin: 'admin@abcelectric.com',
  'Project Manager': 'pm@abcelectric.com',
  Estimator: 'sarah@abcelectric.com',
  Foreman: 'matt@abcelectric.com',
  Journeyman: 'adam@abcelectric.com',
  Apprentice: 'brian@abcelectric.com',
} as const;
export type RoleName = keyof typeof ROLES;
export const OFFICE_ROLES: RoleName[] = ['Owner', 'Admin', 'Project Manager', 'Estimator'];
export const FIELD_ROLES: RoleName[] = ['Foreman', 'Journeyman', 'Apprentice'];
export const ALL_ROLES = [...OFFICE_ROLES, ...FIELD_ROLES];

/** The mandate: users never see the AI vendor's name. "AI" on its own (AI Takeoff) is the product and is fine. */
export const VENDOR_WORDS = /\b(claude|anthropic|openai|chatgpt|gpt-?\d|gemini|sonnet|opus|haiku|llm)\b/i;

/** Console noise that is expected and harmless: the session check before anyone has signed in. */
const IGNORED_CONSOLE = [/status of 401/i, /Download the React DevTools/i];

/** Sign in through the API (fast; the sign-in form itself is tested in auth.spec.ts). The page then shares the cookie. */
export async function signIn(page: Page, who: RoleName | string, password = PASSWORD) {
  const email = who in ROLES ? ROLES[who as RoleName] : who;
  const r = await page.request.post('/api/auth/login', { data: { email, password } });
  expect(r.status(), `sign-in for ${email}`).toBe(200);
  return r.json();
}

/** Opens a path and waits until the screen has drawn: the app shell is up and no loading spinners remain. */
export async function open(page: Page, path: string, { reload = false } = {}) {
  // Inside the app, move like a user clicking a link (no full reload); the first visit loads the page for real.
  // After signing in as someone else, pass reload so the app doesn't keep the last person's data.
  const inApp = !reload && await page.locator('.topbar').isVisible().catch(() => false);
  if (inApp) await page.evaluate((p) => { window.history.pushState({}, '', p); window.dispatchEvent(new PopStateEvent('popstate')); }, path);
  else await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.topbar')).toBeVisible();
  await settle(page);
}

export async function settle(page: Page) {
  // The app polls (takeoff progress, crew on site), so "network idle" never comes: wait for spinners to go instead.
  await expect(page.locator('.main .skeleton')).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(150);
}

/** Checks the screen in front of us: nothing crashed, and no vendor wording anywhere in the visible text. */
export async function checkScreen(page: Page, label: string) {
  const text = await page.locator('body').innerText();
  expect(text, `${label}: crashed screen`).not.toMatch(/Something went wrong|Unexpected Application Error|Cannot read propert/i);
  const vendor = text.match(VENDOR_WORDS);
  expect(vendor?.[0] ?? null, `${label}: AI-vendor wording on screen ("${vendor?.[0]}")`).toBeNull();
  // Titles and labels count too: tooltips, alt text and aria labels are read aloud and shown on hover.
  const attrs = await page.evaluate(() => Array.from(document.querySelectorAll('[title],[alt],[aria-label],[placeholder]'))
    .flatMap((el) => ['title', 'alt', 'aria-label', 'placeholder'].map((a) => el.getAttribute(a) ?? '')).join('\n'));
  const vendorAttr = attrs.match(VENDOR_WORDS);
  expect(vendorAttr?.[0] ?? null, `${label}: AI-vendor wording in a label or tooltip`).toBeNull();
}

type Fixtures = { consoleErrors: string[] };

export const test = base.extend<Fixtures>({
  // Every test fails if the page logged an error or threw, so a broken screen can't pass quietly.
  consoleErrors: [async ({ page }, use, info) => {
    const errors: string[] = [];
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const t = m.text();
      if (IGNORED_CONSOLE.some((r) => r.test(t))) return;
      errors.push(`[console] ${t} (${page.url()})`);
    });
    page.on('pageerror', (e) => errors.push(`[page error] ${e.message} (${page.url()})`));
    await use(errors);
    if (info.status === info.expectedStatus) expect(errors, 'console errors').toEqual([]);
  }, { auto: true }],
});
export { expect };
