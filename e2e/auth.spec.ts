// The sign-in page itself: what a live visitor sees, wrong and right passwords, signing out, and locked pages.
import { test, expect, checkScreen, ROLES, PASSWORD } from './fixtures';

test('sign-in page is clean and shows no demo account', async ({ page }) => {
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByText('Explore with sample data')).toHaveCount(0);
  await checkScreen(page, 'login');
});

test('a locked page sends you to sign in', async ({ page }) => {
  await page.goto('/billing');
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('wrong password is refused, right password signs in, sign out works', async ({ page, consoleErrors }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ROLES.Owner);
  await page.locator('input[autocomplete="current-password"]').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('.field-error, .error, [role="alert"]').first()).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
  // The browser logs the refused sign-in (400) as a console error: expected here.
  consoleErrors.splice(0);

  await page.locator('input[autocomplete="current-password"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('.topbar')).toBeVisible();
  await expect(page).not.toHaveURL(/\/login/);
  await checkScreen(page, 'dashboard after sign-in');

  await page.getByRole('button', { name: 'Account' }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto('/jobs');
  await expect(page).toHaveURL(/\/login/);
});

test('field crew sign in through the same page', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(ROLES.Apprentice);
  await page.locator('input[autocomplete="current-password"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('.topbar')).toBeVisible();
  await expect(page.locator('.sidebar nav')).not.toContainText('Billing');
});
