// The office screens, used the way the office uses them: company settings and estimating defaults, teams, the
// dashboard's quick actions and search, the phone-sized layout, the schedule (day, week, month, timeline, moving a
// task and the person being told), time review and payroll, part payments on an invoice, purchasing from the
// estimate, clients and contacts, and the in-app guide (help, walkthroughs, asking before it does anything).
import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { test, expect, signIn, open, checkScreen, PASSWORD } from './fixtures';

const api = async <T = unknown>(page: Page, path: string): Promise<T> => (await page.request.get(`/api/${path}`)).json();
type Task = { id: string; title: string; jobId: string; assigneeId: string | null; startDate: string; dueDate: string };
type Entry = { id: string; status: string; memberId: string; hours?: number };
type Invoice = { id: string; number: string; status: string; amountPaid?: number; lines: { qty: number; unitPrice: number }[]; taxPct: number };
const iso = (d: Date) => d.toISOString().slice(0, 10);

test('company profile and estimating defaults are saved and used', async ({ page }) => {
  await signIn(page, 'Owner');
  await open(page, '/settings');
  await checkScreen(page, 'settings');
  await page.locator('input[name=phone]').fill('6145550199');
  await page.locator('input[name=defaultLaborRate]').fill('93');
  await page.locator('input[name=defaultMarkupPct]').fill('17');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.poll(async () => (await api<{ company: { defaultLaborRate: number; defaultMarkupPct: number; phone: string } }>(page, 'account')).company)
    .toMatchObject({ defaultLaborRate: 93, defaultMarkupPct: 17 });
  await open(page, '/settings', { reload: true });
  await expect(page.locator('input[name=defaultLaborRate]')).toHaveValue('93');
  await expect(page.locator('input[name=phone]')).toHaveValue(/614.?555.?0199/);
  // Every settings tab opens cleanly.
  for (const tab of ['Plan & billing', 'My profile', 'Integrations', 'Preferences & data', 'Failures']) {
    await page.getByRole('tab', { name: tab, exact: true }).click();
    await checkScreen(page, `settings ${tab}`);
  }
  // A field role can't change company settings, on screen or through the server.
  await page.context().clearCookies();
  await signIn(page, 'Foreman');
  const r = await page.request.patch('/api/account/company', { data: { defaultLaborRate: 1 } });
  expect(r.status()).toBeGreaterThanOrEqual(400);
});

test('teams: create a team and remove it', async ({ page }) => {
  await signIn(page, 'Owner');
  await open(page, '/team');
  await page.getByRole('textbox', { name: 'New team name' }).fill('Service crew');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove Service crew' })).toBeVisible();
  await page.getByRole('button', { name: 'Remove Service crew' }).click();
  const yes = page.getByRole('dialog').getByRole('button', { name: /Remove|Delete|Yes/ });
  if (await yes.isVisible().catch(() => false)) await yes.click();
  await expect(page.getByRole('button', { name: 'Remove Service crew' })).toHaveCount(0);
});

test('dashboard: summaries, quick actions and search across the app', async ({ page }) => {
  await signIn(page, 'Owner');
  await open(page, '/');
  for (const h of ['Jobs at a glance', 'Needs your attention', 'Crew hours', 'On site today', 'Recent activity']) await expect(page.getByRole('heading', { name: h })).toBeVisible();
  await page.getByRole('link', { name: 'New job' }).first().click();
  await expect(page).toHaveURL(/\/jobs\/new/);
  await open(page, '/');
  const job = (await api<{ id: string; name: string }[]>(page, 'jobs'))[0];
  await page.getByRole('button', { name: /Search jobs, clients, estimates/ }).click();
  await page.keyboard.type(job.name.slice(0, 10));
  const hit = page.getByRole('button', { name: new RegExp(`^${job.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).first();
  await expect(hit).toBeVisible();
  await hit.click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${job.id}`));
  // The keyboard shortcut opens it too.
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('textbox', { name: 'Search or jump to…' })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('phone-sized screens: the menu opens, navigates, and pages fit the width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, 'Owner');
  await open(page, '/');
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.locator('.sidebar').getByRole('link', { name: /^Jobs/ }).click();
  await expect(page).toHaveURL(/\/jobs$/);
  for (const path of ['/', '/jobs', '/billing', '/time', '/schedule', '/clients', '/settings']) {
    await open(page, path);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(over, `${path} scrolls sideways on a phone`).toBeLessThanOrEqual(1);
    await checkScreen(page, `phone ${path}`);
  }
});

test('schedule: day, week, month and timeline; drag a task to another day; the person is told and it is in the history', async ({ page }) => {
  await signIn(page, 'Owner');
  const tasks = await api<Task[]>(page, 'tasks');
  const members = await api<{ id: string; name: string; email: string; role: string }[]>(page, 'members');
  const task = tasks.find((x) => x.assigneeId && members.find((m) => m.id === x.assigneeId)?.role === 'Journeyman') ?? tasks.find((x) => x.assigneeId)!;
  const who = members.find((m) => m.id === task.assigneeId)!;
  // Put the task on today so it's in this week.
  const now = new Date(); const today = iso(new Date(now.getTime() - now.getTimezoneOffset() * 60000));
  await page.request.patch(`/api/tasks/${task.id}`, { data: { startDate: today, dueDate: today } });
  await open(page, '/schedule');
  const views = page.locator('.seg');
  await views.getByRole('button', { name: 'Day' }).click();
  await expect(page.locator('h2').first()).toContainText(new Date(today + 'T12:00').toLocaleDateString('en-US', { weekday: 'long' }));
  await expect(page.locator(`[data-person="${who.name}"]`)).toContainText(task.title);
  await checkScreen(page, 'schedule day');
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.locator('h2').first()).not.toContainText(new Date(today + 'T12:00').toLocaleDateString('en-US', { weekday: 'long' }));
  await page.getByRole('button', { name: 'Today' }).click();

  await views.getByRole('button', { name: 'Week' }).click();
  await expect(page.locator('.cal-week .day')).toHaveCount(7);
  const ev = page.locator(`.cal-week .day[data-day="${today}"] .ev`, { hasText: task.title });
  await expect(ev).toBeVisible();
  const dow = new Date(today + 'T12:00').getDay(); // 0 Sunday
  const target = new Date(new Date(today + 'T12:00').getTime() + (dow === 0 ? -1 : 1) * 86400000).toISOString().slice(0, 10);
  await ev.dragTo(page.locator(`.cal-week .day[data-day="${target}"]`));
  await expect.poll(async () => (await api<Task[]>(page, 'tasks')).find((x) => x.id === task.id)?.startDate).toBe(target);
  await expect(page.locator(`.cal-week .day[data-day="${target}"] .ev`, { hasText: task.title })).toBeVisible();
  await checkScreen(page, 'schedule week');

  await views.getByRole('button', { name: 'Month' }).click();
  await expect(page.locator('.cal .day')).toHaveCount(42);
  await views.getByRole('button', { name: 'Timeline' }).click();
  await expect(page.locator('.gantt')).toBeVisible();
  await views.getByRole('button', { name: /^Checks/ }).click();
  await expect(page.getByText('Schedule history')).toBeVisible();
  await expect(page.locator('.timeline')).toContainText(task.title);

  // The person whose task moved is told.
  await page.context().clearCookies();
  await signIn(page, who.email, PASSWORD);
  await expect.poll(async () => JSON.stringify(await api(page, 'notifications'))).toContain(task.title);
});

test('time review: filter by person, approve several at once, reject one, payroll export', async ({ page }) => {
  await signIn(page, 'Owner');
  await open(page, '/time');
  await page.getByRole('tab', { name: /To approve/ }).click();
  const submitted = (await api<Entry[]>(page, 'time-entries')).filter((e) => e.status === 'Submitted');
  expect(submitted.length, 'sample time waiting for approval').toBeGreaterThan(1);
  // Filter by one person: only their rows.
  const members = await api<{ id: string; name: string }[]>(page, 'members');
  const person = members.find((m) => m.id === submitted[0].memberId)!;
  await page.getByLabel('Filter by person').selectOption(person.id);
  await expect(page.locator('.main tbody tr').first()).toContainText(person.name.split(' ')[0]);
  await page.getByLabel('Filter by person').selectOption('');
  // Reject one with the checkbox, then approve the rest together.
  const boxes = page.locator('.main tbody input[type=checkbox]');
  await boxes.first().check();
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  const dlg = page.getByRole('dialog');
  if (await dlg.isVisible().catch(() => false)) {
    const reason = dlg.locator('textarea, input').first();
    if (await reason.isVisible().catch(() => false)) await reason.fill('Wrong job: this was on Northside');
    await dlg.getByRole('button', { name: /Reject|Send|Confirm/ }).last().click();
  }
  await expect.poll(async () => (await api<Entry[]>(page, 'time-entries')).filter((e) => e.status === 'Rejected').length).toBe(1);
  await page.getByLabel('Select all submitted').check();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect.poll(async () => (await api<Entry[]>(page, 'time-entries')).filter((e) => e.status === 'Submitted').length).toBe(0);
  await checkScreen(page, 'time after review');

  await open(page, '/time/payroll');
  await page.getByRole('button', { name: 'Last two weeks' }).click();
  const [csv] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download CSV' }).click()]);
  const body = await readFile((await csv.path())!, 'utf8');
  expect(body.split(/\r?\n/)[0].toLowerCase()).toMatch(/regular|hours/);
});

test('invoice: a part payment leaves a balance, the rest pays it off, and both are listed', async ({ page }) => {
  await signIn(page, 'Owner');
  const inv = (await api<Invoice[]>(page, 'invoices')).find((i) => i.status === 'Sent')!;
  expect(inv, 'a sent invoice in the sample data').toBeTruthy();
  const total = Math.round(inv.lines.reduce((a, l) => a + l.qty * l.unitPrice, 0) * (1 + inv.taxPct / 100) * 100) / 100;
  const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  await open(page, `/billing/${inv.id}`);
  await page.getByRole('button', { name: 'Record payment' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg.getByLabel('Amount received')).toHaveValue(total.toFixed(2));
  // Too much is refused before it is sent.
  await dlg.getByLabel('Amount received').fill(String(total + 1));
  await expect(dlg.getByRole('button', { name: /Record/ })).toBeDisabled();
  await dlg.getByLabel('Amount received').fill('100');
  await dlg.getByLabel('Payment method').selectOption('Check');
  await dlg.getByLabel('Payment reference').fill('#5521');
  await dlg.getByRole('button', { name: 'Record part payment' }).click();
  await expect(page.getByTestId('balance')).toHaveText(money(total - 100));
  await expect(page.locator('.main')).toContainText('Paid so far');
  await expect(page.locator('.main')).toContainText('#5521');
  await expect(page.locator('.page-header, .main').first()).toContainText(/Sent|Overdue/);
  await open(page, '/billing');
  await expect(page.locator('.main tbody tr', { hasText: inv.number })).toContainText(`${money(total - 100)} left`);
  await open(page, `/billing/${inv.id}`);
  await page.getByRole('button', { name: 'Record payment' }).click();
  await expect(dlg.getByLabel('Amount received')).toHaveValue((total - 100).toFixed(2));
  await dlg.getByRole('button', { name: 'Record payment in full' }).click();
  await expect(page.getByTestId('balance')).toHaveText('$0.00');
  await expect(page.getByRole('button', { name: 'Record payment' })).toHaveCount(0);
  await expect(page.locator('.main tbody tr').filter({ hasText: /Check|ACH|Card|Cash|Other/ })).toHaveCount(2);
  expect((await api<Invoice[]>(page, 'invoices')).find((i) => i.id === inv.id)).toMatchObject({ status: 'Paid', amountPaid: total });
  await checkScreen(page, 'invoice paid');
});

test('purchasing: the still-to-order list comes from the estimate and fills the order', async ({ page }) => {
  await signIn(page, 'Owner');
  await open(page, '/purchasing/new');
  const job = page.locator('.main select').first();
  const options = await job.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
  let found = false;
  for (const v of options) {
    await job.selectOption(v);
    if (await page.getByRole('button', { name: 'Add all to this PO' }).isVisible().catch(() => false)) { found = true; break; }
  }
  expect(found, 'a job with estimate material still to order').toBe(true);
  const before = await page.locator('.main').getByRole('row').count();
  await page.getByRole('button', { name: 'Add all to this PO' }).click();
  await expect.poll(() => page.locator('.main').getByRole('row').count()).toBeGreaterThan(before);
  await page.getByPlaceholder('Graybar, CED, Crescent…').fill('Graybar');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page).toHaveURL(/\/purchasing\/[0-9a-f-]{36}/);
  await checkScreen(page, 'new PO');
});

test('clients: add a client with a contact, find it, open it', async ({ page }) => {
  await signIn(page, 'Owner');
  const name = `Hilltop Builders ${Date.now() % 100000}`;
  await open(page, '/clients');
  await page.getByRole('button', { name: 'Add client' }).click();
  const dlg = page.getByRole('dialog');
  const fill = async (label: RegExp, v: string) => { const f = dlg.getByLabel(label).first(); if (await f.count()) await f.fill(v); };
  await fill(/^(Company|Client|Name)/i, name);
  await fill(/Contact/i, 'Rita Moreno');
  await fill(/Email/i, 'rita@hilltop.test');
  await fill(/Phone/i, '6145550123');
  await dlg.getByRole('button', { name: /Save|Add client|Create/ }).last().click();
  await expect(dlg).toHaveCount(0);
  // Saving opens the new client; it can also be found from the list.
  await expect(page).toHaveURL(/\/clients\/[0-9a-f-]{36}/);
  const url = page.url();
  await open(page, '/clients');
  await page.getByPlaceholder('Search clients').fill(name);
  await page.getByText(name).first().click();
  await expect(page).toHaveURL(url);
  await expect(page.locator('.main')).toContainText('Rita Moreno');
  await expect(page.locator('.main')).toContainText('rita@hilltop.test');
  await checkScreen(page, 'client detail');
});

test('the guide: answers questions, works out a calc, shows where things are, and asks before doing anything', async ({ page }) => {
  await signIn(page, 'Owner');
  await open(page, '/billing');
  await page.getByRole('button', { name: /^Open Breezy/ }).click();
  const bubble = page.getByRole('dialog', { name: 'Breezy, your guide' });
  await expect(bubble).toBeVisible();
  const say = bubble.locator('.breezy-say');
  const ask = async (q: string) => {
    await bubble.getByLabel('Ask Breezy a question').fill(q);
    await bubble.getByRole('button', { name: 'Ask', exact: true }).click();
  };
  await ask('voltage drop 20A 150ft #12');
  await expect(say, 'a calc answered on the spot').toHaveText(/\d+(\.\d+)?\s?%|\d+(\.\d+)?\s?V/, { timeout: 15_000 });
  await checkScreen(page, 'guide answer');
  // Asked to do something, it says what it will do and waits; Cancel changes nothing.
  const jobs = await api<{ number: string }[]>(page, 'jobs');
  const cos = (await api<unknown[]>(page, 'change-orders')).length;
  await ask(`Draft a change order for job ${jobs[0].number}: add 4 receptacles, 6 hours`);
  await expect(bubble.getByRole('button', { name: 'Draft it' })).toBeVisible({ timeout: 15_000 });
  await bubble.getByRole('button', { name: 'Cancel' }).click();
  await expect(say).toContainText('Nothing changed');
  expect((await api<unknown[]>(page, 'change-orders')).length).toBe(cos);
  // "How do I" takes you there step by step.
  await ask('how do I create an invoice');
  await expect(page.getByRole('button', { name: 'Stop the walkthrough' })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Stop the walkthrough' }).click();
  await page.getByRole('button', { name: /^Open Breezy/ }).click().catch(() => undefined);
  await bubble.getByRole('button', { name: /All topics/ }).click();
  const show = bubble.locator('.breezy-chips button', { hasText: 'SHOW ME' }).first();
  await expect(show, 'a walkthrough is offered').toBeVisible();
  await show.click();
  await expect(page.getByRole('button', { name: 'Stop the walkthrough' })).toBeVisible();
  await page.getByRole('button', { name: 'Stop the walkthrough' }).click();
});
