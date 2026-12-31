// Printable electrical plans: one sheet per floor with a legend, circuit numbers, run lengths, the circuit schedule,
// the material list and a title block (company, project, drawing, revision, approval). Layers can be picked before
// printing, black and white uses patterns instead of colors, and the print itself comes out as a clean PDF.
import type { Page } from '@playwright/test';
import { test, expect, signIn, open, checkScreen } from './fixtures';

const PALETTE = ['#1d4ed8', '#c2410c', '#15803d', '#be185d', '#6d28d9', '#0e7490', '#a16207', '#b91c1c', '#0f766e', '#7e22ce', '#4d7c0f', '#9a3412'];

async function firstTakeoff(page: Page) {
  const list = (await (await page.request.get('/api/takeoffs')).json()) as { id: string; fileName: string; status: string; projectId: string }[];
  const t = list.find((x) => x.status === 'Ready for review') ?? list[0];
  const project = ((await (await page.request.get('/api/projects')).json()) as { id: string; name: string }[]).find((p) => p.id === t.projectId);
  return { t, project };
}
const colorsOn = (page: Page) => page.locator('.plan-sheet svg').evaluateAll((svgs) => svgs.flatMap((s) =>
  Array.from(s.querySelectorAll('[stroke],[fill]')).flatMap((e) => [e.getAttribute('stroke'), e.getAttribute('fill')]).filter(Boolean) as string[]).map((c) => c.toLowerCase()));

test('printable plans: legend, labels, schedule, materials and title block; layers; black and white; prints to PDF', async ({ page, browserName }) => {
  await signIn(page, 'Estimator');
  const { t, project } = await firstTakeoff(page);
  // The sample data has no PDF on file, so the plans come from the takeoff's own model.
  await page.request.post(`/api/takeoffs/${t.id}/has-file`, { data: { hasFile: false } });
  await open(page, `/takeoffs/${t.id}/print`);
  const sheets = page.locator('.plan-sheet');
  await expect(sheets.first()).toBeVisible({ timeout: 30_000 });
  await checkScreen(page, 'print plans');
  const n = await sheets.count();

  await test.step('every sheet carries the legend and the title block', async () => {
    for (let i = 0; i < n; i++) {
      const s = sheets.nth(i);
      await expect(s).toContainText('Legend');
      await expect(s).toContainText('Homerun to panel');
      await expect(s).toContainText('Feeder');
      await expect(s).toContainText('ABC Electric');
      if (project) await expect(s).toContainText(project.name);
      await expect(s).toContainText(t.fileName);
      await expect(s).toContainText('Revision');
      await expect(s).toContainText(/Approved|Not approved yet/);
      await expect(s).toContainText(/E-1\d\d/);
      // A graphic scale, so a printed copy can be measured.
      await expect(s.locator('svg text').filter({ hasText: / ft$/ }).first()).toBeAttached();
    }
  });

  await test.step('labels are printed on the sheet, not hidden behind hover', async () => {
    const texts = await sheets.first().locator('svg[role="img"] text').count();
    expect(texts, 'circuit numbers and run lengths written on the plan').toBeGreaterThan(5);
    await expect(sheets.first()).toContainText('Circuits on this floor');
    await expect(sheets.last()).toContainText('Material (all floors)');
  });

  await test.step('turning layers off takes them off the print', async () => {
    await page.getByLabel('Circuit schedule').uncheck();
    await expect(page.locator('.plan-sheet').filter({ hasText: 'Circuits on this floor' })).toHaveCount(0);
    await page.getByLabel('Material list').uncheck();
    await expect(page.locator('.plan-sheet').filter({ hasText: 'Material (all floors)' })).toHaveCount(0);
    const before = await sheets.first().locator('svg[role="img"] text').count();
    await page.getByLabel('Circuit numbers').uncheck();
    await expect.poll(() => sheets.first().locator('svg[role="img"] text').count()).toBeLessThan(before);
    for (const l of ['Circuit schedule', 'Material list', 'Circuit numbers']) await page.getByLabel(l).check();
    await expect(sheets.last()).toContainText('Material (all floors)');
  });

  await test.step('black and white: no circuit colors left on any sheet', async () => {
    const colored = (await colorsOn(page)).filter((c) => PALETTE.includes(c));
    expect(colored.length, 'colors in color mode').toBeGreaterThan(0);
    await page.getByLabel('Black and white').check();
    await expect.poll(async () => (await colorsOn(page)).filter((c) => PALETTE.includes(c)).length).toBe(0);
  });

  await test.step('print: only the sheets, one per page, as a PDF', async () => {
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.no-print').first()).toBeHidden();
    await expect(sheets.first()).toBeVisible();
    await expect(page.locator('.sidebar')).toBeHidden();
    if (browserName === 'chromium') {
      const pdf = await page.pdf({ format: 'Letter', landscape: true, printBackground: true });
      const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
      expect(pdf.byteLength).toBeGreaterThan(10_000);
      expect(pages, 'one printed page per sheet').toBe(n);
    }
    await page.emulateMedia({ media: 'screen' });
  });
});

test('printing is for the office: field roles are kept out', async ({ page }) => {
  await signIn(page, 'Estimator');
  const { t } = await firstTakeoff(page);
  await page.context().clearCookies();
  await signIn(page, 'Foreman');
  await open(page, `/takeoffs/${t.id}/print`, { reload: true });
  await expect(page.getByText('Not available in the field view')).toBeVisible();
});
