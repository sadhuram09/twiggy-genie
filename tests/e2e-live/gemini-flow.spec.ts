import { expect, test } from '@playwright/test';

import { cart, quickStart, send, settled } from '../e2e/helpers.js';

/**
 * Sign in → preferences → ask → recommendations → add → change quantity → preview (asked in
 * chat, so the live model calls preview_order) → approve on screen → order → live tracking.
 */
test('real Gemini: full ordering flow in the browser', async ({ page }) => {
  const dir = process.env['SCREENSHOT_DIR'];
  const snap = async (name: string) => {
    if (dir) await page.screenshot({ path: `${dir}/live-${name}.png` });
  };

  await quickStart(page, { diet: 'Vegetarian', allergens: ['Peanut'], budget: 900 });

  await send(page, 'I want a paneer dish for dinner. Show me a few options.');
  await expect(page.locator('.msg-genie[aria-busy="true"]')).toHaveCount(0, { timeout: 90_000 });
  const cards = page.locator('.dish');
  await expect(cards.first()).toBeVisible();
  await expect(page.locator('.trace').last()).toContainText('MCP');
  await snap('1-recommendations');

  // Add from a structured card (server-validated), then change quantity in the cart.
  const first = cards.first();
  const name = (await first.locator('.dish-name').textContent()) ?? '';
  await first.getByRole('button', { name: `Add ${name} to cart` }).click();
  const c = cart(page);
  await expect(c).toContainText(name);
  await c.getByRole('button', { name: `Increase ${name}` }).click();
  await expect(c.locator('.qty').first()).toHaveText('2');
  await snap('2-cart');

  // Ask Genie in natural language for the preview.
  await send(page, 'That looks good. Please show me the order preview so I can confirm.');
  await expect(page.locator('.msg-genie[aria-busy="true"]')).toHaveCount(0, { timeout: 90_000 });
  const preview = page.locator('.card-preview').last();
  await expect(preview.getByRole('button', { name: /Confirm & place order/ })).toBeVisible();
  await expect(preview.locator('.lines tbody .q').first()).toHaveText('2×');
  await snap('3-preview');
  expect(await page.content()).not.toMatch(/cnf_[A-Za-z0-9_-]{8,}/);

  await preview.getByRole('button', { name: /Confirm & place order/ }).click();
  const placed = page.locator('.card-placed');
  await expect(placed).toHaveCount(1);
  await snap('4-placed');

  await placed.getByRole('link', { name: 'Track order' }).click();
  await expect(page.locator('.order-head .status')).toBeVisible();
  await expect(page.locator('.order-head .status')).not.toHaveText('Placed', { timeout: 90_000 });
  await snap('5-tracking');

  // Genie can also report the status in chat.
  await page.goBack();
  await send(page, 'Where is my order now?');
  await settled(page).catch(() => undefined);
  await expect(page.locator('.msg-genie[aria-busy="true"]')).toHaveCount(0, { timeout: 90_000 });
  await expect(page.locator('.trace').last()).toContainText(/Tracking|track/i);
  await snap('6-track-in-chat');
});
