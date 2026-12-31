// Flows that cross roles or change settings: time approval and the crew's notice, Field App permissions turned off
// by the office, the first-run setup wizard, and two-step sign-in. Each one puts things back when it is done.
import type { Browser, Page } from '@playwright/test';
import { test, expect, signIn, open, checkScreen, settle, ROLES, PASSWORD } from './fixtures';
import { hotp, stepAt } from '../server/src/lib/totp';

async function asRole(browser: Browser, role: keyof typeof ROLES | string) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, role);
  return { ctx, page };
}

const today = () => new Date().toISOString().slice(0, 10);
const newMenu = async (page: Page) => {
  await page.locator('.topbar').getByRole('button', { name: /New/ }).click();
};

test('a journeyman submits time, the office approves it, and the journeyman is told', async ({ page, browser }) => {
  await signIn(page, 'Journeyman');
  const members = await (await page.request.get('/api/members')).json() as { id: string; email: string }[];
  const me = members.find((m) => m.email === ROLES.Journeyman)!;
  const jobs = await (await page.request.get('/api/jobs')).json() as { id: string }[];
  expect(jobs.length, 'the journeyman has a job').toBeGreaterThan(0);
  const r = await page.request.post('/api/time-entries', { data: {
    memberId: me.id, jobId: jobs[0].id, taskId: null, date: today(), start: '07:00', end: '15:30', breakMin: 30, billable: true,
    description: 'E2E test entry', status: 'Submitted', source: 'Web', history: [],
  } });
  expect(r.status(), await r.text()).toBeLessThan(300);
  const entry = await r.json() as { id: string; number: number };

  const office = await asRole(browser, 'Owner');
  await open(office.page, '/time');
  await office.page.getByRole('checkbox', { name: `Select entry ${entry.number}` }).check();
  await office.page.getByRole('button', { name: 'Approve' }).click();
  await expect.poll(async () => (await (await office.page.request.get(`/api/time-entries/${entry.id}`)).json()).status).toBe('Approved');
  await checkScreen(office.page, 'time after approval');
  await office.ctx.close();

  await open(page, '/notifications');
  await expect(page.locator('.main')).toContainText(`time entry #${entry.number}`);
  await expect(page.getByRole('button', { name: /unread notifications/ })).toBeVisible();
  await checkScreen(page, 'journeyman notifications');
});

test('the field New menu follows each role, and a permission the office turns off disappears', async ({ page, browser }) => {
  const expectMenu = async (role: keyof typeof ROLES, tm: boolean, report: boolean) => {
    await page.context().clearCookies();
    await signIn(page, role);
    await open(page, '/', { reload: true });
    await newMenu(page);
    const menu = page.locator('.topbar [role="menu"]');
    await expect(menu.getByRole('button', { name: 'Time entry' })).toBeVisible();
    await expect(menu.getByRole('button', { name: 'T&M ticket' }), `${role} T&M ticket`).toHaveCount(tm ? 1 : 0);
    await expect(menu.getByRole('button', { name: 'Daily report' }), `${role} daily report`).toHaveCount(report ? 1 : 0);
    // Office-only actions never show for the field.
    await expect(menu.getByRole('button', { name: 'Invoice' })).toHaveCount(0);
    await newMenu(page);
  };
  await expectMenu('Foreman', true, true);
  await expectMenu('Journeyman', true, false);
  await expectMenu('Apprentice', false, false);

  const office = await asRole(browser, 'Owner');
  const off = await office.page.request.put('/api/account/permissions', { data: { Journeyman: { writeTM: false } } });
  expect(off.status(), await off.text()).toBeLessThan(300);
  try {
    await expectMenu('Journeyman', false, false);
    await open(page, '/tm/new');
    await expect(page.getByText('Not available in the field view')).toBeVisible();
    // The office sees the change on the Team page's permissions table.
    await open(office.page, '/team');
    await checkScreen(office.page, 'team with a permission off');
  } finally {
    await office.page.request.put('/api/account/permissions', { data: {} });
    await office.ctx.close();
  }
  await expectMenu('Journeyman', true, false);
});

test('a new company gets the setup wizard and can finish it', async ({ page }) => {
  await signIn(page, 'owner@newstart.test');
  await page.goto('/');
  const wizard = page.getByRole('dialog');
  await expect(wizard).toBeVisible();
  await expect(wizard).toContainText('Welcome to Breeze');
  await checkScreen(page, 'setup wizard');
  for (let i = 0; i < 12; i++) {
    if (await page.getByRole('button', { name: 'Go to dashboard' }).isVisible()) break;
    const skip = page.getByRole('button', { name: 'Skip this step' });
    if (await skip.isVisible()) await skip.click();
    else await wizard.locator('button[type="submit"]').click();
    await page.waitForTimeout(300);
  }
  await expect(wizard).toContainText('all set');
  await checkScreen(page, 'setup wizard finished');
  await page.getByRole('button', { name: 'Go to dashboard' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // Done means done: it doesn't come back.
  await open(page, '/');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('two-step sign-in: turn it on, sign in with a code, turn it off', async ({ page }) => {
  const email = 'owner@twostep.test';
  await signIn(page, email);
  await open(page, '/settings?tab=profile');
  await page.getByRole('button', { name: 'Use an authenticator app' }).click();
  const setup = page.getByRole('dialog');
  // The key appears once the server has made it ("Preparing your code…" until then).
  const key = setup.locator('div.mono');
  await expect(key).toHaveText(/[A-Z2-7]{4}/);
  const secret = (await key.innerText()).replace(/\s/g, '');
  expect(secret).toMatch(/^[A-Z2-7]{16,}$/);
  await setup.getByRole('textbox').fill(hotp(secret, stepAt()));
  await setup.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByRole('dialog')).toContainText('Save your backup codes');
  await checkScreen(page, 'backup codes');
  await page.getByRole('button', { name: 'I saved them' }).click();

  await page.getByRole('button', { name: 'Account' }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel('Email').fill(email);
  await page.locator('input[autocomplete="current-password"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const code = page.locator('input[autocomplete="one-time-code"]');
  await expect(code).toBeVisible();
  await checkScreen(page, 'two-step code page');
  // A code can be used once, and turning it on used this 30-second step's code: wait for the next one.
  const used = stepAt();
  await expect.poll(() => stepAt(), { timeout: 35_000, intervals: [1000] }).toBeGreaterThan(used);
  await code.fill(hotp(secret, stepAt()));
  await page.getByRole('button', { name: 'Verify and sign in' }).click();
  await expect(page.locator('.topbar')).toBeVisible();
  await settle(page);

  await open(page, '/settings?tab=profile');
  await page.getByRole('button', { name: 'Turn off' }).click();
  await page.getByRole('dialog').locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByRole('button', { name: 'Use an authenticator app' })).toBeVisible();
  // Password alone works again.
  await page.context().clearCookies();
  await signIn(page, email);
});
