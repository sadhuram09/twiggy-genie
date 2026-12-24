import { expect, test } from '@playwright/test';

import { expectNoHorizontalOverflow, quickStart, send, settled } from './helpers.js';

for (const width of [360, 390, 768, 1024, 1440]) {
  test(`no horizontal overflow at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width < 768 ? 780 : 900 });
    await page.goto('/');
    await expectNoHorizontalOverflow(page);
    await quickStart(page);
    await expectNoHorizontalOverflow(page);
    await send(page, 'Find paneer under 400');
    await settled(page);
    await expectNoHorizontalOverflow(page);
    for (const hash of ['#/orders', '#/settings', '#/developers']) {
      await page.goto(`/${hash}`);
      await expect(page.locator('main h1')).toBeVisible();
      await expectNoHorizontalOverflow(page);
    }
  });
}

test('mobile: composer, cart summary bar and cart drawer', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await quickStart(page);
  const composer = page.getByLabel('Message Genie');
  await expect(composer).toBeInViewport();
  await send(page, 'add paneer');
  await settled(page);
  const bar = page.locator('.cart-bar');
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('1 item');
  await bar.click();
  const drawer = page.getByRole('complementary', { name: 'Your cart' });
  await expect(drawer).toBeInViewport();
  await expect(drawer.getByRole('button', { name: 'Review order' })).toBeVisible();
  await drawer.getByRole('button', { name: 'Close cart' }).click();
  await expect(drawer).not.toBeInViewport();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Orders' })).toBeInViewport();
});
