// Every role signs in and opens every screen it is allowed to. Office roles see every module and its detail pages;
// field roles see their day, and every money screen is closed to them (in the menu, by address, and from the API).
import type { Page } from '@playwright/test';
import { test, expect, signIn, open, checkScreen, OFFICE_ROLES, FIELD_ROLES, ALL_ROLES } from './fixtures';

const OFFICE_PAGES = ['/', '/clients', '/projects', '/takeoffs', '/estimates', '/jobs', '/tasks', '/schedule', '/field', '/change-orders',
  '/time', '/billing', '/purchasing', '/documents', '/commodities', '/tools', '/team', '/settings', '/settings?tab=profile', '/notifications'];
const FIELD_PAGES = ['/', '/jobs', '/tasks', '/schedule', '/field', '/time', '/documents', '/tools', '/profile', '/notifications'];
const MONEY_PAGES = ['/clients', '/projects', '/takeoffs', '/estimates', '/billing', '/billing/new', '/purchasing', '/commodities', '/team', '/settings', '/change-orders'];
const OFFICE_NAV = ['Dashboard', 'Clients', 'Projects', 'AI Takeoff', 'Estimates', 'Jobs', 'Tasks', 'Schedule', 'Crew on Site', 'Change orders', 'Time', 'Billing', 'Purchasing', 'Documents', 'Price list', 'Electrical tools', 'Team', 'Settings'];
const FIELD_NAV = ['Dashboard', 'Jobs', 'Tasks', 'Schedule', 'Field App', 'Time', 'Documents', 'Electrical tools'];
const FIELD_HIDDEN_NAV = ['Clients', 'Projects', 'AI Takeoff', 'Estimates', 'Change orders', 'Billing', 'Purchasing', 'Price list', 'Team', 'Settings'];

const navLink = (page: Page, label: string) => page.locator('.sidebar nav .nav-link').filter({ hasText: new RegExp(`^\\s*${label}\\s*\\d*$`) });

/** Detail pages for the sample records, found through the API as the signed-in office user. */
async function detailPages(page: Page) {
  const first = async (path: string) => ((await (await page.request.get(`/api/${path}`)).json()) as { id: string }[])[0]?.id;
  const [client, project, takeoff, estimate, job, invoice, po, co, payApp] = await Promise.all(
    ['clients', 'projects', 'takeoffs', 'estimates', 'jobs', 'invoices', 'purchase-orders', 'change-orders', 'pay-apps'].map(first));
  return [
    client && `/clients/${client}`, project && `/projects/${project}`, takeoff && `/takeoffs/${takeoff}`, takeoff && `/takeoffs/${takeoff}/review`,
    estimate && `/estimates/${estimate}`, estimate && `/estimates/${estimate}/proposal`, job && `/jobs/${job}`, invoice && `/billing/${invoice}`,
    po && `/purchasing/${po}`, co && `/change-orders/${co}`, payApp && `/billing/payapps/${payApp}`, '/jobs/new', '/change-orders/new', '/purchasing/new', '/tools/circuit',
  ].filter(Boolean) as string[];
}

/** The account menu in the top bar. */
async function accountMenu(page: Page) {
  await page.getByRole('button', { name: 'Account' }).click();
  const menu = page.locator('.menu, [role="menu"]').filter({ hasText: 'Sign out' }).first();
  await expect(menu).toBeVisible();
  return menu;
}

for (const role of OFFICE_ROLES) {
  test(`${role}: signs in and opens every module`, async ({ page }) => {
    await signIn(page, role);
    await open(page, '/');
    for (const label of OFFICE_NAV) await expect(navLink(page, label), `menu link ${label}`).toHaveCount(1);
    for (const path of [...OFFICE_PAGES, ...(await detailPages(page))]) {
      await test.step(path, async () => {
        await open(page, path);
        await expect(page.getByText('Not available in the field view')).toHaveCount(0);
        await checkScreen(page, `${role} ${path}`);
      });
    }
    // Live builds never offer "Preview the app as" (ROLE_PREVIEW is off unless a staging build turns it on).
    const menu = await accountMenu(page);
    await expect(menu).toContainText(role);
    await expect(menu.getByText('Preview the app as')).toHaveCount(0);
  });
}

for (const role of FIELD_ROLES) {
  test(`${role}: sees the field app and never prices or billing`, async ({ page }) => {
    await signIn(page, role);
    await open(page, '/');
    for (const label of FIELD_NAV) await expect(navLink(page, label), `menu link ${label}`).toHaveCount(1);
    for (const label of FIELD_HIDDEN_NAV) await expect(navLink(page, label), `hidden menu link ${label}`).toHaveCount(0);
    for (const path of FIELD_PAGES) {
      await test.step(path, async () => {
        await open(page, path);
        await expect(page.getByText('Not available in the field view')).toHaveCount(0);
        await checkScreen(page, `${role} ${path}`);
        const money = (await page.locator('.main').innerText()).match(/\$\s?\d[\d,]*(\.\d\d)?/);
        expect(money?.[0] ?? null, `${role} ${path}: a price or amount is on screen`).toBeNull();
      });
    }
    for (const path of MONEY_PAGES) {
      await test.step(`blocked ${path}`, async () => {
        await open(page, path);
        await expect(page.getByText('Not available in the field view')).toBeVisible();
      });
    }
    // The server never sends money to the field either.
    for (const path of ['estimates', 'invoices', 'pay-apps', 'purchase-orders', 'change-orders', 'bills']) {
      const r = await page.request.get(`/api/${path}`);
      if (r.status() === 200) expect(await r.json(), `/api/${path} for ${role}`).toEqual([]);
      else expect(r.status(), `/api/${path} for ${role}`).toBeGreaterThanOrEqual(400);
    }
    const menu = await accountMenu(page);
    await expect(menu).toContainText(role);
    await expect(menu.getByText('Preview the app as')).toHaveCount(0);
    await expect(menu.getByRole('button', { name: 'Settings' })).toHaveCount(0);
  });
}

test('every role lands on a working dashboard with no setup wizard', async ({ page }) => {
  for (const role of ALL_ROLES) {
    await test.step(role, async () => {
      await page.context().clearCookies();
      await signIn(page, role);
      await open(page, '/', { reload: true });
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await checkScreen(page, `${role} dashboard`);
    });
  }
});
