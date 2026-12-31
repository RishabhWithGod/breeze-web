// An estimator prices a bid: adds a line with material, labor units and an install condition, reads the breakdown by
// system and area with the bill of materials, writes the proposal (scope, inclusions, exclusions, clarifications,
// alternates), and the GC's copy shows all of it without unit costs or markup. Everything saves on its own.
import type { Page } from '@playwright/test';
import { test, expect, signIn, open, checkScreen } from './fixtures';

type Line = { id: string; description: string; qty: number; unitCost: number; laborHours?: number; area?: string };
type Estimate = { id: string; number: string; status: string; jobId?: string | null; lines: Line[]; proposal?: { scope: string; inclusions: string[]; exclusions: string[]; clarifications: string[]; alternates: { description: string; amount: number; status: string }[] } };
const estimates = async (page: Page): Promise<Estimate[]> => (await page.request.get('/api/estimates')).json();

test('estimate: add a priced line with labor and condition, read the breakdown and bill of materials', async ({ page }) => {
  await signIn(page, 'Estimator');
  const e = (await estimates(page)).find((x) => x.status === 'Draft' && !x.jobId)!;
  expect(e, 'a draft estimate in the sample data').toBeTruthy();
  await open(page, `/estimates/${e.id}`);
  await checkScreen(page, 'estimate');
  const before = e.lines.length;
  // Pick a price list item and a quantity; the line takes the item's cost and labor units.
  await page.getByRole('button', { name: 'Add line' }).first().click();
  const dlg = page.getByRole('dialog');
  await dlg.getByPlaceholder(/Type to search/).fill('EMT');
  const pick = dlg.locator('label, [role=radio], li').filter({ has: page.locator('input[type=radio]') }).first();
  const name = (await pick.locator('b, strong, .strong, div').first().innerText()).trim().split('\n')[0];
  await pick.click();
  await dlg.getByLabel('Quantity').fill('250');
  await dlg.getByRole('button', { name: 'Add line' }).click();
  await expect(dlg).toHaveCount(0);
  await expect.poll(async () => (await estimates(page)).find((x) => x.id === e.id)!.lines.length, { message: 'the new line saves on its own' }).toBe(before + 1);
  const ids = new Set(e.lines.map((l) => l.id));
  const added = (await estimates(page)).find((x) => x.id === e.id)!.lines.find((l) => !ids.has(l.id))!;
  expect(added.qty).toBe(250);
  expect(added.unitCost).toBeGreaterThan(0);
  expect(added.description.toLowerCase()).toContain('emt');
  // Then set its area and a slower install condition right on the line.
  const row = page.locator('tr, .line-row, .est-line').filter({ has: page.locator(`input[aria-label="Description"][value="${added.description.replace(/"/g, '\\"')}"]`) }).last(); // the newest line with this name; earlier runs may have added the same item
  await row.getByLabel('Area').fill('Level 2');
  const cond = row.getByLabel('Labor condition');
  const options = await cond.locator('option').allInnerTexts();
  if (options.length > 1) await cond.selectOption({ index: options.length - 1 });
  await expect.poll(async () => (await estimates(page)).find((x) => x.id === e.id)!.lines.find((l) => l.id === added.id)?.area).toBe('Level 2');
  const saved = added;
  void name;

  await page.getByRole('tab', { name: 'Breakdown' }).click();
  await expect(page.getByText('Sell price by system and area')).toBeVisible();
  await expect(page.locator('.main')).toContainText('Level 2');
  await expect(page.getByText('Labor by condition')).toBeVisible();
  await expect(page.getByText('Bill of materials')).toBeVisible();
  await expect(page.locator('.main')).toContainText(saved.description);
  await checkScreen(page, 'estimate breakdown');
  // Reload: still there.
  await open(page, `/estimates/${e.id}`, { reload: true });
  await expect(row.getByLabel('Area')).toHaveValue('Level 2');
  await expect(row.getByLabel('Labor condition')).not.toHaveValue('standard');
});

test('proposal: scope, inclusions, exclusions, clarifications and alternates reach the GC copy, without unit costs', async ({ page }) => {
  await signIn(page, 'Estimator');
  const e = (await estimates(page)).find((x) => x.status === 'Draft' && !x.jobId)!;
  await open(page, `/estimates/${e.id}`);
  await page.getByRole('tab', { name: 'Proposal' }).click();
  await page.getByLabel('Scope of work').fill('Furnish and install the electrical work for the tenant fit-out, per E-series drawings.');
  for (const [label, text] of [['Inclusions', 'Temporary power and lighting'], ['Exclusions', 'Fire alarm devices and wiring'], ['Clarifications', 'Work during normal hours']] as const) {
    await page.getByRole('button', { name: `Add ${label.slice(0, -1).toLowerCase()}` }).click();
    await page.getByLabel(`${label} ${(await page.getByLabel(new RegExp(`^${label} \\d+$`)).count())}`).fill(text);
  }
  await page.getByRole('button', { name: 'Add alternate' }).click();
  await page.getByLabel('Alternate description').last().fill('Add: occupancy sensors in offices');
  await page.getByLabel('Amount').last().fill('4200');
  await page.getByLabel('Status').last().selectOption('Accepted');
  await expect.poll(async () => (await estimates(page)).find((x) => x.id === e.id)!.proposal?.alternates.some((a) => a.amount === 4200 && a.status === 'Accepted'), { message: 'the proposal saves on its own' }).toBe(true);
  const saved = (await estimates(page)).find((x) => x.id === e.id)!.proposal!;
  expect(saved.inclusions).toContain('Temporary power and lighting');
  expect(saved.exclusions).toContain('Fire alarm devices and wiring');
  expect(saved.clarifications).toContain('Work during normal hours');

  await open(page, `/estimates/${e.id}/proposal`);
  const doc = page.locator('.main');
  for (const t of ['Scope of work', 'Base bid', 'Alternates', 'Inclusions', 'Exclusions', 'Clarifications', 'Temporary power and lighting', 'Fire alarm devices and wiring', 'Work during normal hours', 'occupancy sensors', 'per E-series drawings'])
    await expect(doc, t).toContainText(new RegExp(t, 'i'));
  await expect(doc).toContainText(/\$4,200/);
  // The GC's copy never shows our unit costs, labor units or markup.
  const text = await doc.innerText();
  expect(text).not.toMatch(/unit cost|labor hours per unit|markup/i);
  await checkScreen(page, 'proposal');
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('.sidebar')).toBeHidden();
  await page.emulateMedia({ media: 'screen' });
});
