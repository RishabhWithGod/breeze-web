// The 3D Building view, driven like an estimator: camera views, floors, walking inside and up the stairs, coloring and
// layers, search and item details, the model check (assign, fix, accept with a reason, reopen), saved views,
// a picture of the view, exports read back, and side by side with the sheet. Each camera move is proven by the
// picture on screen changing, not just by a button being there.
import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { test, expect, signIn, open, checkScreen } from './fixtures';

const DEMO = '/takeoffs/demo-sunbury/review?mode=building';

/** A fingerprint of what the 3D view shows right now. */
async function shot(page: Page) {
  await page.waitForTimeout(700); // camera moves ease in
  return (await page.locator('.bv canvas, .viewer canvas').first().screenshot()).toString('base64');
}
async function changes(page: Page, label: string, act: () => Promise<unknown>) {
  const before = await shot(page);
  await act();
  await expect.poll(async () => (await shot(page)) !== before, { message: `${label} changes the view`, timeout: 10_000 }).toBe(true);
}

test.beforeEach(async () => {
  test.skip(test.info().project.name === 'iphone', 'The Building view tools are desktop-sized');
  test.setTimeout(180_000); // the 3D view draws in software here, and each step compares pictures
});

test('3D building view: camera, floors, walk inside and stairs, color and layers', async ({ page }) => {
  await signIn(page, 'Estimator');
  await open(page, DEMO);
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Building the model…')).toHaveCount(0, { timeout: 30_000 });
  await checkScreen(page, 'building view');

  await test.step('top, front, side and 3D views, birds eye and fly over', async () => {
    await changes(page, 'Birds Eye View', () => page.getByRole('button', { name: 'Birds Eye View' }).click());
    await changes(page, 'Fly over', () => page.getByRole('button', { name: 'Fly over' }).click());
    await page.getByRole('button', { name: /^Views$/ }).click();
    const std = page.getByRole('group', { name: 'Standard views' });
    await changes(page, 'Front', () => std.getByRole('button', { name: 'Front' }).click());
    await changes(page, 'Side', () => std.getByRole('button', { name: 'Side' }).click());
    await changes(page, 'Top', () => std.getByRole('button', { name: 'Top' }).click());
    await changes(page, '3D', () => std.getByRole('button', { name: '3D' }).click());
    await page.getByRole('button', { name: /^Views$/ }).click();
  });

  await test.step('rotate and zoom with the mouse', async () => {
    const c = (await page.locator('canvas').first().boundingBox())!;
    await changes(page, 'drag to rotate', async () => {
      await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2);
      await page.mouse.down(); await page.mouse.move(c.x + c.width / 2 + 160, c.y + c.height / 2 + 40, { steps: 8 }); await page.mouse.up();
    });
    await changes(page, 'scroll to zoom', async () => { await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2); await page.mouse.wheel(0, -600); });
  });

  await test.step('one floor at a time', async () => {
    const floors = page.locator('.bv-floors .bv-floor');
    const n = await floors.count();
    expect(n, 'All plus at least one floor').toBeGreaterThan(1);
    await changes(page, 'pick a floor', () => floors.nth(n - 1).click());
    await expect(floors.nth(n - 1)).toHaveClass(/\bon\b/);
    await floors.first().click();
    await expect(floors.first()).toHaveClass(/\bon\b/);
  });

  await test.step('walk inside, look around, zoom, take the stairs, leave', async () => {
    await page.getByRole('button', { name: 'Walk inside' }).click();
    await expect(page.getByRole('button', { name: 'Leave building' })).toBeVisible();
    await expect(page.locator('.bv-where')).not.toBeEmpty();
    await changes(page, 'walk forward', async () => {
      const fwd = page.getByRole('button', { name: 'Walk forward' });
      const b = (await fwd.boundingBox())!;
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.waitForTimeout(900); await page.mouse.up();
    });
    await changes(page, 'turn right', async () => {
      const r = page.getByRole('button', { name: 'Turn right' });
      const b = (await r.boundingBox())!;
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down(); await page.waitForTimeout(600); await page.mouse.up();
    });
    await page.locator('.bv-pad').getByRole('button', { name: 'Zoom in' }).click();
    await expect(page.locator('.bv-pad .bv-zoom').first()).toContainText('1.4×');
    await page.locator('.bv-pad').getByRole('button', { name: 'Zoom out' }).click();
    await expect(page.locator('.bv-pad .bv-zoom').first()).toHaveText('1×');
    const up = page.getByRole('button', { name: 'Up a floor' });
    if (await up.count()) {
      const where = await page.locator('.bv-where').innerText();
      await up.click();
      await expect.poll(() => page.locator('.bv-where').innerText(), { message: 'the stairs take you to another floor' }).not.toBe(where);
      await page.getByRole('button', { name: 'Down a floor' }).click();
    }
    await page.getByRole('button', { name: 'Leave building' }).click();
    await expect(page.getByRole('button', { name: 'Walk inside' })).toBeVisible();
  });

  await test.step('color by type, review status and line; the legend follows', async () => {
    const by = page.getByRole('group', { name: 'Color by' });
    await changes(page, 'color by status', () => by.getByRole('button', { name: 'Status' }).click());
    await expect(page.locator('.bv-legend')).toContainText(/To check/);
    await by.getByRole('button', { name: 'Line' }).click();
    await expect(page.locator('.bv-legend')).toContainText('Each review line in its own color');
    await by.getByRole('button', { name: 'Type' }).click();
  });

  await test.step('layers: walls, runs and devices switch off and on', async () => {
    await page.getByRole('button', { name: /^Layers$/ }).click();
    const walls = page.locator('.bv-chk', { hasText: 'Walls & doors' }).locator('input');
    await changes(page, 'hide walls', () => walls.uncheck());
    await changes(page, 'show walls', () => walls.check());
    const runs = page.locator('.bv-chk', { hasText: 'Circuit runs' }).locator('input');
    await changes(page, 'hide circuit runs', () => runs.uncheck());
    await runs.check();
    await page.getByRole('button', { name: /^Layers$/ }).click();
  });
});

test('3D building view: search and item details, model check, saved views, picture, exports, side by side', async ({ page }) => {
  await signIn(page, 'Estimator');
  await open(page, DEMO);
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Building the model…')).toHaveCount(0, { timeout: 30_000 });
  page.on('dialog', (d) => d.accept(d.message().startsWith('Why') ? 'Owner moved this receptacle; OK per RFI 7' : 'Level 1 homeruns'));

  await test.step('search the model, jump to an item and read its details', async () => {
    await page.getByLabel('Search the model').fill('receptacle');
    await expect(page.locator('.bv-results .bv-res-h')).toContainText(/found in/);
    await changes(page, 'jump to the found item', () => page.locator('.bv-results button').first().click());
    const card = page.locator('.bv-review');
    await expect(card).toContainText(/receptacle/i);
    await expect(card).toContainText(/on the model/);
    await card.getByRole('button', { name: 'Close' }).click();
    // From above, click devices on the model until one is hit, and read that one item's details.
    await page.getByRole('button', { name: 'Birds Eye View' }).click();
    await page.waitForTimeout(800);
    const props = page.locator('.bv-props');
    const c = (await page.locator('canvas').first().boundingBox())!;
    search: for (let gy = 0.5; gy <= 0.8; gy += 0.03) {
      for (let gx = 0.3; gx <= 0.7; gx += 0.02) {
        await page.mouse.click(c.x + c.width * gx, c.y + c.height * gy);
        if (await props.isVisible()) break search;
      }
    }
    await expect(props, 'clicking a device on the model shows its details').toBeVisible();
    for (const row of ['Type', 'Floor', 'Mounting height', 'Circuit', 'Connection']) await expect(props, `details show ${row}`).toContainText(row);
  });

  await test.step('model check: list, assign to me, mark fixed, reopen, accept with a reason', async () => {
    await page.getByRole('button', { name: /^Model check/ }).click();
    const panel = page.locator('.bv-panel', { hasText: 'Model check' });
    await expect(panel).toContainText(/serious issue|No serious issues open/);
    await panel.getByRole('button', { name: /^All \(\d+\)$/ }).click();
    const issue = panel.locator('.bv-issue').first();
    await expect(issue, 'the demo has something to check').toBeVisible();
    const title = (await issue.locator('b').first().innerText()).trim();
    // Each issue says what it is, where it is, and can be found on the model.
    await expect(issue.locator('.small.muted').nth(1)).toContainText(/Level|Basement|Whole building|floor|Floor|L\d/i);
    await issue.click();
    const me = (await issue.getByLabel('Assign to').locator('option', { hasText: '(me)' }).innerText()).trim();
    await issue.getByLabel('Assign to').selectOption({ label: me });
    await expect(panel.getByRole('button', { name: /^Mine \(\d+\)$/ })).not.toHaveText('Mine (0)');
    const same = panel.locator('.bv-issue', { hasText: title }).first();
    await same.getByRole('button', { name: 'Fixed' }).click();
    await expect(same).toContainText('Fixed');
    await same.getByRole('button', { name: 'Reopen' }).click();
    await expect(same).not.toContainText('· Fixed');
    await same.getByRole('button', { name: 'Accept…' }).click();
    await expect(same).toContainText('Accepted');
    await expect(same).toContainText('Note: Owner moved this receptacle; OK per RFI 7');
    await panel.getByRole('button', { name: 'Close' }).click();
  });

  await test.step('save a view, go back to it, delete it', async () => {
    const open = page.locator('.bv-review').getByRole('button', { name: 'Close' });
    if (await open.isVisible()) await open.click();
    await page.getByRole('button', { name: 'Birds Eye View' }).click();
    await page.getByRole('button', { name: /^Views$/ }).click();
    await page.getByRole('button', { name: 'Save this view' }).click();
    const saved = page.locator('.bv-panel').getByRole('button', { name: 'Level 1 homeruns', exact: true });
    await expect(saved).toBeVisible();
    await page.locator('.bv-panel').getByRole('group', { name: 'Standard views' }).getByRole('button', { name: 'Front' }).click();
    await changes(page, 'go to the saved view', () => saved.click());
    await page.getByRole('button', { name: 'Delete Level 1 homeruns' }).click();
    await expect(saved).toHaveCount(0);
  });

  await test.step('a picture of the view, and the model exported for other programs', async () => {
    const [png] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save a picture of this view' }).click()]);
    expect(png.suggestedFilename()).toMatch(/\.png$/);
    const img = await readFile((await png.path())!);
    expect(img.subarray(1, 4).toString()).toBe('PNG');
    const text = async (name: string) => {
      const [d] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name, exact: true }).click()]);
      return { name: d.suggestedFilename(), body: await readFile((await d.path())!, 'utf8') };
    };
    const obj = await text('OBJ');
    expect(obj.body).toMatch(/^v -?\d/m);
    expect(obj.body).toMatch(/^f \d/m);
    const dxf = await text('DXF');
    expect(dxf.body).toContain('SECTION');
    expect(dxf.body).toContain('ENTITIES');
    expect(dxf.body.trim().endsWith('EOF')).toBe(true);
    const csv = await text('Runs CSV');
    expect(csv.name).toMatch(/runs\.csv$/);
    const lines = csv.body.trim().split(/\r?\n/);
    expect(lines.length, 'a header and at least one run').toBeGreaterThan(1);
    expect(lines[0].toLowerCase()).toMatch(/length/);
    await page.getByRole('button', { name: /^Views$/ }).click();
  });

  await test.step('side by side with the sheet, selection kept', async () => {
    await page.getByRole('button', { name: 'With sheet' }).click();
    await expect(page).toHaveURL(/mode=bsplit/);
    await expect(page.locator('.viewer-canvas.split .vc-pane')).toHaveCount(2);
    await checkScreen(page, 'building with sheet');
    await page.getByRole('button', { name: 'Full view' }).click();
    await expect(page).toHaveURL(/mode=building/);
  });
});
