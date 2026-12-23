import { expect, test } from '@playwright/test';

// Native smoke test: the app shell loads against the paper engine, the chart
// canvas paints and a live simulator quote reaches the order ticket.
// Runs against the Vite dev server and the production preview build
// (TT_E2E_SERVER=preview); it must not use dev-only hooks such as
// window.__ttWorkspace. The legacy ui_smoke.mjs (which also places a paper
// order) covers the deeper path in the legacy project.
test('app loads, chart paints, ticket shows a live quote', async ({ page }, testInfo) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  await page.goto('/?port=8765&token=dev', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.topbar')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 30_000 });

  // The sell quote starts as an em dash and fills in once the engine's
  // simulator feed connects; a numeric bid proves engine + WebSocket + store.
  await expect.poll(async () => {
    const text = await page.locator('.q.sell b').first().textContent().catch(() => null);
    return Number(text);
  }, { timeout: 30_000, message: 'ticket bid never became numeric' }).toBeGreaterThan(0);

  // Screenshot is evidence, not an assertion: software WebGL on a loaded
  // runner can make it slow, and that must not fail an otherwise green smoke.
  try {
    await testInfo.attach('smoke.png', {
      body: await page.screenshot({ timeout: 60_000, animations: 'disabled' }),
      contentType: 'image/png',
    });
  } catch (e) {
    await testInfo.attach('smoke-screenshot-failed.txt', { body: String(e), contentType: 'text/plain' });
  }
  if (consoleErrors.length) {
    await testInfo.attach('console-errors.txt', { body: consoleErrors.join('\n'), contentType: 'text/plain' });
  }
  expect(pageErrors, `page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
