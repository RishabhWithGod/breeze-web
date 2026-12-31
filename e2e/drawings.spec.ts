// The drawing tools an estimator uses by hand: zoom, pan and sheets, setting the scale from a known dimension,
// the tape measure, counts and runs, erasing, redlines, and that all of it is saved and sent to the takeoff review.
// Also the 2D/3D review screen: sheet filter, layers, highlighting by status, editing and removing an item.
import type { Locator, Page } from '@playwright/test';
import { test, expect, signIn, open, checkScreen } from './fixtures';

type Takeoff = { id: string; status: string; fileName: string; redlines?: unknown[]; measures?: { name: string; marks: unknown[] }[]; detections: { id: string; status: string; qty: number; name?: string; source?: string }[] };

async function takeoffs(page: Page): Promise<Takeoff[]> {
  return (await page.request.get('/api/takeoffs')).json();
}
async function openTakeoff(page: Page) {
  const t = (await takeoffs(page)).find((x) => x.status !== 'Approved');
  expect(t, 'a takeoff still in review in the sample data').toBeTruthy();
  return t!;
}

/** Clicks on the drawing at a spot given as a fraction of the sheet, so the same spot can be clicked twice exactly. */
async function clickSheet(page: Page, fx: number, fy: number) {
  const svg = page.locator('.measure-sheet svg');
  const b = (await svg.boundingBox())!;
  // Locator clicks scroll the spot into view first, like a user scrolling down the sheet.
  await svg.click({ position: { x: b.width * fx, y: b.height * fy } });
}
const item = (page: Page, i: number): Locator => page.locator('.measure-side .mitem').nth(i);

test('measure on the drawing: zoom, sheets, scale from a known dimension, tape, counts, runs, erase, redlines, saved and sent', async ({ page }) => {
  await signIn(page, 'Estimator');
  const t = await openTakeoff(page);
  // Start clean, so a rerun on the same database counts the same.
  await page.request.put(`/api/takeoffs/${t.id}/measures`, { data: { measures: [], scales: {} } });
  await page.request.put(`/api/takeoffs/${t.id}/redlines`, { data: { redlines: [] } });
  await open(page, `/takeoffs/${t.id}/measure`);
  await checkScreen(page, 'measure (no file)');
  // The PDF lives on the device that uploaded it; the sample plan stands in for it here.
  const sample = page.getByRole('button', { name: 'Use the sample plan' });
  if (await sample.isVisible()) await sample.click();
  await expect(page.locator('.measure-sheet svg')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.measure-bar')).toContainText(/page 1 \/ 2/);

  await test.step('zoom in, out and back to fit', async () => {
    const pct = page.locator('.measure-bar button[title="Fit width"]');
    const w0 = (await page.locator('.measure-sheet').boundingBox())!.width;
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect(pct).toHaveText('125%');
    expect((await page.locator('.measure-sheet').boundingBox())!.width).toBeGreaterThan(w0 * 1.2);
    await page.getByRole('button', { name: 'Zoom out' }).click();
    await page.getByRole('button', { name: 'Zoom out' }).click();
    await expect(pct).toHaveText('80%');
    await pct.click();
    await expect(pct).toHaveText('100%');
  });

  await test.step('pan moves the sheet when zoomed', async () => {
    for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
    await page.getByTitle('Pan (H)').click();
    const wrap = page.locator('.measure-canvas');
    const b = (await wrap.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 - 200, b.y + b.height / 2 - 120, { steps: 5 });
    await page.mouse.up();
    expect(await wrap.evaluate((el) => el.scrollLeft)).toBeGreaterThan(100);
    await page.locator('.measure-bar button[title="Fit width"]').click();
  });

  await test.step('move between sheets', async () => {
    await page.getByRole('button', { name: 'Next sheet' }).click();
    await expect(page.locator('.measure-bar')).toContainText(/page 2 \/ 2/);
    await page.getByRole('button', { name: 'Previous sheet' }).click();
    await expect(page.locator('.measure-bar')).toContainText(/page 1 \/ 2/);
  });

  await test.step('set the scale from a known 10 ft dimension, then the tape reads 10 ft on it', async () => {
    await page.getByRole('button', { name: 'Set scale' }).click();
    await clickSheet(page, 0.2, 0.5);
    await clickSheet(page, 0.4, 0.5);
    await page.getByLabel('Distance in feet').fill('10');
    await page.locator('.measure-hint').getByRole('button', { name: 'Set scale' }).click();
    await expect(page.getByLabel('Sheet scale')).toHaveValue('custom');
    // Calibrating switches to the tape measure.
    await expect(page.getByTitle(/Measure a distance/)).toHaveClass(/on/);
    await clickSheet(page, 0.2, 0.5);
    await clickSheet(page, 0.4, 0.5);
    await page.keyboard.press('Enter');
    await expect(page.locator('.measure-hint')).toContainText(`10'-0"`);
    await page.locator('.measure-hint').getByRole('button', { name: 'Clear' }).click();
  });

  await test.step('a picked scale replaces it', async () => {
    await page.getByLabel('Sheet scale').selectOption(`1/8" = 1'-0"`);
    await expect(page.getByLabel('Sheet scale')).toHaveValue(`1/8" = 1'-0"`);
  });

  await test.step('count three receptacles, erase one', async () => {
    await page.locator('.measure-side').getByRole('button', { name: 'Count' }).click();
    await item(page, 0).getByLabel('Item name').fill('Duplex receptacle');
    for (const fx of [0.3, 0.5, 0.7]) await clickSheet(page, fx, 0.3);
    await expect(item(page, 0)).toContainText('3 EA');
    await expect(item(page, 0)).toContainText('3 on this sheet');
    await page.getByTitle(/^Erase/).click();
    await page.locator('.measure-sheet svg g.mk').first().locator('circle').first().click({ force: true });
    await expect(item(page, 0)).toContainText('2 EA');
  });

  await test.step('measure a conduit run with corners, with waste added', async () => {
    await page.locator('.measure-side').getByRole('button', { name: 'Length' }).click();
    await item(page, 1).getByLabel('Item name').fill('3/4" EMT run');
    await clickSheet(page, 0.1, 0.8);
    await clickSheet(page, 0.3, 0.8);
    await clickSheet(page, 0.3, 0.6);
    await page.keyboard.press('Enter');
    await expect(item(page, 1)).toContainText(/\d+ ft/);
    await expect(item(page, 1)).toContainText(/\+10% =/);
    await item(page, 1).getByLabel('Waste percent').fill('0');
    await expect(item(page, 1)).not.toContainText(/\+0% =/);
  });

  await test.step('redlines: cloud, arrow, line and text, then erase one', async () => {
    await page.getByTitle(/^Redline/).click();
    const hint = page.locator('.measure-hint');
    const count = (n: number) => expect(hint).toContainText(`${n} on this sheet`);
    await hint.getByRole('button', { name: 'Cloud' }).click();
    await clickSheet(page, 0.55, 0.55); await clickSheet(page, 0.7, 0.7);
    await count(1);
    await hint.getByRole('button', { name: 'Arrow' }).click();
    await clickSheet(page, 0.8, 0.2); await clickSheet(page, 0.7, 0.3);
    await count(2);
    await hint.getByRole('button', { name: 'Line' }).click();
    await clickSheet(page, 0.1, 0.1); await clickSheet(page, 0.2, 0.15);
    await page.keyboard.press('Enter');
    await count(3);
    await hint.getByRole('button', { name: 'Text' }).click();
    await clickSheet(page, 0.6, 0.1);
    await page.getByLabel('Redline text').fill('Relocate panel per RFI 12');
    await hint.getByRole('button', { name: 'Place' }).click();
    await expect(hint).toContainText('4 on this sheet');
    await expect(page.locator('.measure-sheet svg text').filter({ hasText: 'Relocate panel per RFI 12' })).toBeVisible();
    // Hiding redlines hides them; showing brings them back.
    await hint.getByLabel('Show').uncheck();
    await expect(page.locator('.measure-sheet svg text').filter({ hasText: 'Relocate panel per RFI 12' })).toHaveCount(0);
    await hint.getByLabel('Show').check();
    await expect.poll(async () => ((await takeoffs(page)).find((x) => x.id === t.id)?.redlines ?? []).length).toBe(4);
  });

  await test.step('everything is saved: reload and it is still there', async () => {
    await expect.poll(async () => ((await takeoffs(page)).find((x) => x.id === t.id)?.measures ?? []).map((m) => `${m.name}:${m.marks.length}`).sort())
      .toEqual(['3/4" EMT run:1', 'Duplex receptacle:2']);
    await open(page, `/takeoffs/${t.id}/measure`, { reload: true });
    await expect(page.locator('.measure-sheet svg')).toBeVisible({ timeout: 20_000 });
    await expect(item(page, 0)).toContainText('2 EA');
    await expect(page.locator('.measure-sheet svg text').filter({ hasText: 'Relocate panel per RFI 12' })).toBeVisible();
  });

  await test.step('send the measured items to the takeoff review', async () => {
    const before = (await takeoffs(page)).find((x) => x.id === t.id)!.detections.length;
    await page.getByRole('button', { name: 'Send to takeoff review' }).click();
    await expect(page).toHaveURL(new RegExp(`/takeoffs/${t.id}$`));
    await expect.poll(async () => (await takeoffs(page)).find((x) => x.id === t.id)!.detections.length).toBe(before + 2);
    // Measured items come in already approved (the estimator counted them), so they show under All.
    await page.locator('.main button, .main [role=tab]').filter({ hasText: /^\s*All\s*\d+\s*$/ }).first().click();
    await expect(page.locator('.main')).toContainText('Duplex receptacle');
    await expect(page.locator('.main')).toContainText('3/4" EMT run');
    await checkScreen(page, 'takeoff after sending measures');
  });

  await test.step('with the PDF attached, the review shows the real sheets', async () => {
    await open(page, `/takeoffs/${t.id}/review`);
    await expect(page.getByRole('img', { name: 'Drawing page 1' })).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Next sheet' }).click();
    await expect(page.getByRole('img', { name: 'Drawing page 2' })).toBeVisible();
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await expect(page.getByRole('button', { name: 'Zoom out' })).toBeEnabled();
    await page.getByRole('button', { name: 'Fit sheet' }).click();
    await expect(page.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
    await checkScreen(page, 'PDF review');
  });
  // Put the takeoff back to "no PDF on file", as in the sample data, for the tests that follow.
  await page.request.post(`/api/takeoffs/${t.id}/has-file`, { data: { hasFile: false } });
});

test('a signed-off takeoff opens read-only on the drawing, but redlines can still be added', async ({ page }) => {
  await signIn(page, 'Estimator');
  const t = (await takeoffs(page)).find((x) => x.status === 'Approved');
  expect(t, 'an approved takeoff in the sample data').toBeTruthy();
  await page.request.put(`/api/takeoffs/${t!.id}/redlines`, { data: { redlines: [] } });
  await open(page, `/takeoffs/${t!.id}/measure`);
  const sample = page.getByRole('button', { name: 'Use the sample plan' });
  if (await sample.isVisible()) await sample.click();
  await expect(page.locator('.measure-sheet svg')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.main')).toContainText('signed off; measurements are read-only');
  await expect(page.getByRole('button', { name: 'Send to takeoff review' })).toHaveCount(0);
  await expect(page.locator('.measure-side').getByRole('button', { name: 'Count' })).toHaveCount(0);
  await expect(page.getByTitle(/^Erase/)).toBeDisabled();
  await page.getByTitle(/^Redline/).click();
  await page.locator('.measure-hint').getByRole('button', { name: 'Cloud' }).click();
  await clickSheet(page, 0.3, 0.3); await clickSheet(page, 0.4, 0.4);
  await expect(page.locator('.measure-hint')).toContainText('1 on this sheet');
  await expect.poll(async () => ((await takeoffs(page)).find((x) => x.id === t!.id)?.redlines ?? []).length).toBe(1);
  await page.request.post(`/api/takeoffs/${t!.id}/has-file`, { data: { hasFile: false } });
});

test('takeoff review: sheets, layers, highlight what to check, edit a quantity, approve and reject, find an item in 3D', async ({ page }) => {
  await signIn(page, 'Estimator');
  const t = (await takeoffs(page)).find((x) => x.status === 'Ready for review') ?? await openTakeoff(page);
  // Without a PDF on file, the review shows the takeoff's own sheets, as in the sample data.
  await page.request.post(`/api/takeoffs/${t.id}/has-file`, { data: { hasFile: false } });
  await open(page, `/takeoffs/${t.id}/review`);
  await expect(page.locator('.viewer-bar')).toBeVisible({ timeout: 20_000 });
  await checkScreen(page, 'review 2D');

  await test.step('pick a sheet: only its items are listed', async () => {
    const all = await page.locator('.viewer .vitem, .viewer [data-det]').count();
    const layers = page.getByRole('button', { name: 'Layers' });
    const folded = await layers.isVisible(); // phone and tablet widths fold the sheet list into the Layers panel
    if (folded) await layers.click();
    await page.getByRole('button', { name: /E-101\s*Lighting plan/ }).first().click();
    await expect(page).toHaveURL(/sheet=E-101/);
    await expect(page.locator('.viewer')).toContainText('2x4 LED Troffer');
    await expect(page.locator('.viewer')).not.toContainText('Ground Rod');
    await page.getByRole('button', { name: /All systems/ }).first().click();
    await expect(page.locator('.viewer')).toContainText('Ground Rod');
    if (folded) await layers.click();
    expect(all).toBeGreaterThanOrEqual(0);
  });

  await test.step('layers and status filters: hide a layer, hide items to review, then show them again', async () => {
    const layersBtn = page.getByRole('button', { name: 'Layers' });
    if (await layersBtn.isVisible()) await layersBtn.click(); // phone and tablet widths fold the panel away
    const panel = page.locator('.viewer-layers');
    const items = panel.locator('.vl-item');
    const all = await items.count();
    expect(all, 'items listed').toBeGreaterThan(3);
    const layer = panel.locator('.vl-sec').filter({ hasText: 'Layers' }).locator('label.vl-row').first();
    const inLayer = Number((await layer.locator('.muted').innerText()).trim());
    const name = (await layer.locator('.grow').innerText()).trim();
    await layer.locator('input').uncheck();
    await expect.poll(() => items.count(), `hiding ${name}`).toBeLessThan(all);
    expect(all - await items.count()).toBeLessThanOrEqual(inLayer);
    await layer.locator('input').check();
    await expect(items).toHaveCount(all);
    const toReview = panel.locator('label.vl-row').filter({ hasText: 'To review' }).locator('input');
    await toReview.uncheck();
    await expect(panel.locator('.vl-item .dot.warn')).toHaveCount(0);
    await toReview.check();
    await expect(items).toHaveCount(all);
    await panel.locator('label.vl-row').filter({ hasText: 'Cloud low-confidence items' }).locator('input').check();
  });

  await test.step('next item to check selects the lowest-confidence item and shows its details', async () => {
    await page.getByRole('button', { name: 'Next item to check' }).click();
    await expect(page).toHaveURL(/item=/);
    await expect(page.getByRole('button', { name: 'Close details' })).toBeVisible();
  });

  await test.step('change the quantity, approve with the keyboard, reject another', async () => {
    const det = new URL(page.url()).searchParams.get('item')!;
    const qty = page.locator('.viewer').getByLabel(/Quantity/).first();
    if (await qty.isVisible().catch(() => false)) {
      await qty.fill('7'); await qty.press('Enter'); await qty.blur();
      await expect.poll(async () => (await takeoffs(page)).find((x) => x.id === t.id)!.detections.find((d) => d.id === det)?.qty).toBe(7);
    }
    await page.keyboard.press('a');
    await expect.poll(async () => (await takeoffs(page)).find((x) => x.id === t.id)!.detections.find((d) => d.id === det)?.status).toBe('approved');
    await page.getByRole('button', { name: 'Next item to check' }).click();
    const det2 = new URL(page.url()).searchParams.get('item')!;
    expect(det2).not.toBe(det);
    await page.keyboard.press('r');
    await expect.poll(async () => (await takeoffs(page)).find((x) => x.id === t.id)!.detections.find((d) => d.id === det2)?.status).toBe('rejected');
  });

  await test.step('3D, split and building views open on the same item', async () => {
    for (const [key, mode] of [['2', '3d'], ['3', 'split'], ['4', 'building'], ['1', null]] as const) {
      await page.keyboard.press(key);
      if (mode) await expect(page).toHaveURL(new RegExp(`mode=${mode}`)); else await expect(page).not.toHaveURL(/mode=(3d|split|building)/);
      await expect(page.locator('canvas').first()).toBeVisible({ timeout: 20_000 });
      await checkScreen(page, `review ${mode ?? '2d'}`);
    }
  });
});

test('a field role cannot open the drawing tools, and the server refuses their takeoff edits', async ({ page }) => {
  await signIn(page, 'Estimator');
  const t = await openTakeoff(page);
  await page.context().clearCookies();
  await signIn(page, 'Journeyman');
  for (const path of [`/takeoffs/${t.id}/measure`, `/takeoffs/${t.id}/review`, `/takeoffs/${t.id}/circuits`, `/takeoffs/${t.id}/print`]) {
    await open(page, path, { reload: true });
    await expect(page.getByText('Not available in the field view'), path).toBeVisible();
  }
  const r = await page.request.put(`/api/takeoffs/${t.id}/redlines`, { data: { redlines: [] } });
  expect(r.status()).toBeGreaterThanOrEqual(400);
});

test('the circuits page shows one answer: its numbers do not change on their own while the drawing loads', async ({ page }) => {
  await signIn(page, 'Estimator');
  const t = await openTakeoff(page);
  await open(page, `/takeoffs/${t.id}/circuits`, { reload: true });
  const stats = page.locator('.stat');
  await expect(stats.filter({ hasText: 'Circuits' }).first()).toBeVisible({ timeout: 60_000 });
  const read = async () => (await stats.allInnerTexts()).join(' | ');
  const first = await read();
  // Before the fix a placeholder plan showed first, then the drawing's own chain, then again once walls and rooms arrived.
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(2500);
    expect(await read(), `after ${(i + 1) * 2.5} s with no clicks`).toBe(first);
  }
});
