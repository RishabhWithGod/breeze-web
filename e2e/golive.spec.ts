// The go-live checks: changing your password, the guard on erasing a workspace for sample data, QuickBooks exports and
// the backup reading the server's data, and "Send to client" on invoices and pay applications. Each one puts things
// back when it is done.
import type { Download, Page } from '@playwright/test';
import { test, expect, signIn, open, checkScreen, settle, PASSWORD } from './fixtures';

const readDownload = async (d: Download) => {
  const chunks: Buffer[] = [];
  for await (const c of (await d.createReadStream())!) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};
const download = async (page: Page, click: () => Promise<void>) => {
  const [d] = await Promise.all([page.waitForEvent('download'), click()]);
  return { name: d.suggestedFilename(), text: await readDownload(d) };
};

test('change your password from My profile, and other devices are signed out', async ({ page, browser, consoleErrors }) => {
  const email = 'owner@newpass.test';
  const NEW = 'Fresh-Pass-2026';
  await signIn(page, email);
  const other = await browser.newContext();
  const otherPage = await other.newPage();
  await signIn(otherPage, email);
  try {
    await open(page, '/settings?tab=profile');
    const form = page.getByRole('form', { name: 'Change password' });
    await expect(form).toBeVisible();
    await checkScreen(page, 'change password');
    // Wrong current password: the server says so next to the field.
    await form.getByLabel('Current password').fill('not-my-password');
    await form.getByLabel('New password', { exact: true }).fill(NEW);
    await form.getByLabel('Confirm new password').fill(NEW);
    await form.getByRole('button', { name: 'Change password' }).click();
    await expect(form).toContainText('Current password is incorrect');
    // The browser logs the server's 400 for the wrong password. That one is expected; anything else still fails.
    const expected = consoleErrors.findIndex((e) => /status of 400/.test(e));
    if (expected >= 0) consoleErrors.splice(expected, 1);
    // Mismatched confirmation is caught before anything is sent.
    await form.getByLabel('Current password').fill(PASSWORD);
    await form.getByLabel('Confirm new password').fill(NEW + 'x');
    await form.getByRole('button', { name: 'Change password' }).click();
    await expect(form).toContainText("The passwords don't match");
    await form.getByLabel('Confirm new password').fill(NEW);
    await form.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByText('Password changed')).toBeVisible();
    await expect(form.getByLabel('Current password')).toHaveValue('');
    await checkScreen(page, 'password changed');
    // Still signed in here; the other device is signed out; only the new password works.
    expect((await page.request.get('/api/auth/session')).status()).toBe(200);
    expect((await otherPage.request.get('/api/account')).status()).toBe(401);
    expect((await otherPage.request.post('/api/auth/login', { data: { email, password: PASSWORD } })).status()).toBe(400);
    expect((await otherPage.request.post('/api/auth/login', { data: { email, password: NEW } })).status()).toBe(200);
  } finally {
    // Put the password back for the next browser's run.
    await page.request.post('/api/auth/change-password', { data: { current: NEW, password: PASSWORD } });
    await other.close();
  }
});

test('erasing a workspace for sample data needs the owner to type the company name', async ({ page, browser }) => {
  await signIn(page, 'Owner');
  await open(page, '/settings?tab=preferences');
  await expect(page.locator('.main')).toContainText('saved on the Breeze server');
  await page.getByRole('button', { name: 'Erase and load sample data' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText("It can't be undone");
  await checkScreen(page, 'erase workspace dialog');
  const go = dialog.getByRole('button', { name: 'Erase and load sample data' });
  await expect(go).toBeDisabled();
  await dialog.getByRole('textbox').fill('ABC Electric');
  await expect(go).toBeDisabled();
  await dialog.getByRole('textbox').fill('abc electric co');
  await expect(go).toBeEnabled();
  // Don't really erase: the other tests use this workspace.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // The server refuses without the name too, whatever the screen does.
  const r = await page.request.post('/api/account/reset-sample-data', { data: {} });
  expect(r.status()).toBe(400);
  expect((await r.json()).field).toBe('confirm');

  // Only the owner gets the button.
  const admin = await browser.newContext();
  const adminPage = await admin.newPage();
  await signIn(adminPage, 'Admin');
  await open(adminPage, '/settings?tab=preferences');
  await expect(adminPage.getByRole('button', { name: 'Download a backup (JSON)' })).toBeVisible();
  await expect(adminPage.getByRole('button', { name: /Erase and load sample data/ })).toHaveCount(0);
  await admin.close();
});

test('QuickBooks exports and the backup come from the server', async ({ page }) => {
  await signIn(page, 'Owner');
  const clients = await (await page.request.get('/api/clients')).json() as { name: string }[];
  const bills = await (await page.request.get('/api/bills')).json() as { invoiceNo: string }[];
  expect(clients.length).toBeGreaterThan(0);

  await open(page, '/settings?tab=integrations');
  const customers = page.getByRole('button', { name: `Customers (${clients.length})` });
  await expect(customers).toBeVisible();
  await checkScreen(page, 'integrations');
  const csv = await download(page, () => customers.click());
  expect(csv.name).toMatch(/^breeze-qbo-customers-\d{4}-\d{2}-\d{2}\.csv$/);
  expect(csv.text.split('\n')[0]).toBe('Name,Company,Email,Phone,Billing Address,Notes');
  for (const c of clients) expect(csv.text).toContain(c.name);
  const billsCsv = await download(page, () => page.getByRole('button', { name: `Supplier bills (${bills.length})` }).click());
  for (const b of bills) expect(billsCsv.text).toContain(b.invoiceNo);

  await open(page, '/settings?tab=preferences');
  const backup = await download(page, () => page.getByRole('button', { name: 'Download a backup (JSON)' }).click());
  expect(backup.name).toMatch(/^breeze-backup-\d{4}-\d{2}-\d{2}\.json$/);
  const db = JSON.parse(backup.text);
  expect(db.account.company.name).toBe('ABC Electric CO');
  expect(db.clients.map((c: { name: string }) => c.name).sort()).toEqual(clients.map((c) => c.name).sort());
});

test('send an invoice to the client: marked sent, with the link to send by hand while email is off', async ({ page }) => {
  await signIn(page, 'Owner');
  const clients = await (await page.request.get('/api/clients')).json() as { id: string; name: string; email: string }[];
  const client = clients.find((c) => c.email.includes('@'))!;
  const today = new Date().toISOString().slice(0, 10);
  const r = await page.request.post('/api/invoices', { data: { data: { clientId: client.id, jobId: null, lines: [{ id: 'l1', description: 'Service call', qty: 1, unitPrice: 250 }], taxPct: 0, issueDate: today, dueDate: today, status: 'Draft', notes: '' }, coIds: [] } });
  expect(r.status(), await r.text()).toBeLessThan(300);
  const inv = await r.json() as { id: string; number: string };
  try {
    await open(page, `/billing/${inv.id}`);
    await page.getByRole('button', { name: 'Send to client' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('To')).toHaveValue(client.email);
    await checkScreen(page, 'send invoice dialog');
    await dialog.getByLabel('To').fill('not an email');
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(dialog).toContainText('Enter a valid email');
    await dialog.getByLabel('To').fill(client.email);
    await dialog.getByLabel('Message').fill('Thanks for the work.');
    await dialog.getByRole('button', { name: 'Send', exact: true }).click();
    // The e2e server has no email set up, so the fallback shows: marked sent, and a link to send by hand.
    await expect(dialog).toContainText(`${inv.number} is marked as sent`);
    await expect(dialog.getByRole('textbox')).toHaveValue(/\/api\/public\/invoice\/\S+\.pdf$/);
    await checkScreen(page, 'send invoice fallback');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await settle(page);
    await expect(page.locator('.page-head, .main').first()).toContainText('Sent');
    await expect(page.getByRole('button', { name: 'Email again' })).toBeVisible();
    expect((await (await page.request.get(`/api/invoices/${inv.id}`)).json()).status).toBe('Sent');
  } finally {
    await page.request.post(`/api/invoices/${inv.id}/status`, { data: { status: 'Void' } });
  }
});
