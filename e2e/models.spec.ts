// The Building view's other-trade models and model export, and the office's failures list, in a real browser against
// the real API. The IFC file is read by web-ifc in the browser, so this also checks its WebAssembly loads.
import { fileURLToPath } from 'node:url';
import { test, expect, signIn, open, checkScreen } from './fixtures';

const IFC = fileURLToPath(new URL('../server/test/fixtures/beam-duct.ifc', import.meta.url));

test('bring an IFC model into the Building view, see its trades, and export the model', async ({ page }) => {
  test.skip(test.info().project.name === 'iphone', 'The Building view tools are desktop-sized');
  await signIn(page, 'Estimator');
  await open(page, '/takeoffs/demo-sunbury/review?mode=building');
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: /Other trades/ }).click();
  await page.locator('input[type=file][accept*=".ifc"]').setInputFiles(IFC);
  await expect(page.getByText('IFC · 2 objects')).toBeVisible({ timeout: 30_000 });
  // One beam (structural) and one duct (mechanical), sorted by their IFC types.
  const count = (label: string) => page.locator('.bv-chk', { hasText: label }).locator('small');
  await expect(count('Structural')).toHaveText('1');
  await expect(count('Mechanical')).toHaveText('1');
  await checkScreen(page, 'Other trades');
  // It's saved with the takeoff (saving waits a moment for more changes): still there after a reload.
  await page.waitForTimeout(2000);
  await open(page, '/takeoffs/demo-sunbury/review?mode=building', { reload: true });
  await page.getByRole('button', { name: /Other trades \(1\)/ }).click();
  await expect(page.getByText('IFC · 2 objects')).toBeVisible({ timeout: 30_000 });

  await page.getByRole('button', { name: /^Views$/ }).click();
  const [obj] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'OBJ' }).click()]);
  expect(obj.suggestedFilename()).toMatch(/\.obj$/);
  const [dxf] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'DXF' }).click()]);
  expect(dxf.suggestedFilename()).toMatch(/\.dxf$/);
});

test('the office sees failures and the records they touched; field roles do not', async ({ page }) => {
  await signIn(page, 'Journeyman');
  // A change the server refused on the phone, reported the way the Field App reports it.
  const r = await page.request.post('/api/failures', { data: { failures: [{ kind: 'tasks.update', label: 'Completed "Ghost task"', error: 'Task not found', payload: { id: '00000000-0000-4000-8000-000000000001' } }] } });
  expect(r.status()).toBe(200);
  expect((await page.request.get('/api/failures')).status()).toBe(403);
  await signIn(page, 'Owner');
  await open(page, '/settings?tab=failures', { reload: true });
  await expect(page.getByText('Task not found')).toBeVisible();
  await expect(page.getByText(/Task No longer exists/)).toBeVisible();
  await page.getByRole('button', { name: 'Mark dealt with' }).first().click();
  await expect(page.getByText(/Dealt with \(\d+\)/)).toBeVisible();
  await checkScreen(page, 'Failures');
});
