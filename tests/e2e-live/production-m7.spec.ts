import { expect, test } from '@playwright/test';

import { cart, quickStart, send } from '../e2e/helpers.js';

/**
 * Release verification against a deployed server (not run in CI). Each test uses a new
 * synthetic guest account. Orders are simulated. The second test makes a few real model calls.
 *   LIVE_BASE_URL=https://… pnpm test:e2e:live tests/e2e-live/production-m7.spec.ts
 */

test('manual browsing → reviewed checkout → tracking to Delivered → history and time picks → settings', async ({
  page,
}) => {
  test.setTimeout(12 * 60_000);
  await quickStart(page, { diet: 'Vegetarian', allergens: ['Peanut'], budget: 900 });

  // Manual browsing (no model): filters are applied by the server's search.
  await page.getByRole('link', { name: 'Browse menu' }).click();
  await expect(page.locator('.badge-manual')).toContainText('not AI-generated');
  await page.getByLabel('Max price (₹ per dish)').fill('300');
  await page.getByLabel('Sort by').selectOption('price');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  const results = page.locator('.browse-results .dish');
  await expect(results.first()).toBeVisible();
  const prices = (await page.locator('.browse-results .dish .price').allTextContents()).map((p) =>
    Number(p.replace(/[^\d.]/g, '')),
  );
  expect(prices.every((p) => p <= 300)).toBe(true);
  expect([...prices].sort((a, b) => a - b)).toEqual(prices);
  const warns = await page.locator('.browse-results .dish .mini-warn').allTextContents();
  expect(warns.some((w) => /peanut/i.test(w))).toBe(false);

  // The same trusted checkout: preview, on-screen confirmation, order.
  const first = results.first();
  const name = (await first.locator('.dish-name').textContent()) ?? '';
  await first.getByRole('button', { name: `Add ${name} to cart` }).click();
  await expect(cart(page)).toContainText(name);
  await cart(page).getByRole('button', { name: 'Review order' }).click();
  const preview = page.locator('.card-preview').last();
  await preview.getByRole('button', { name: /Confirm & place order/ }).click();
  const placed = page.locator('.card-placed');
  await expect(placed).toHaveCount(1);
  expect(await page.content()).not.toMatch(/cnf_[A-Za-z0-9_-]{8,}/);

  // Live tracking until the simulated delivery completes.
  await placed.getByRole('link', { name: 'Track order' }).click();
  await expect(page.locator('.order-head .status')).toHaveText(/Delivered/i, {
    timeout: 9 * 60_000,
  });

  // Preference memory: the delivered dish comes back with its reason; time picks state the slot.
  const s = (await (await page.request.get('/api/suggestions')).json()) as {
    time: { slot: string; timezone: string; basis: string; dishes: { reason: string }[] };
    history: { enabled: boolean; delivered_orders: number; suggestions: { reason: string }[] };
  };
  expect(s.history.enabled).toBe(true);
  expect(s.history.delivered_orders).toBe(1);
  expect(s.history.suggestions[0]?.reason).toMatch(/You ordered this (once|\d+ times) before/);
  expect(s.time.timezone).toBe('Asia/Kolkata');
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(new Date()),
  );
  const slot =
    hour >= 6 && hour < 11
      ? 'breakfast'
      : hour >= 11 && hour < 16
        ? 'lunch'
        : hour >= 16 && hour < 19
          ? 'snacks'
          : hour >= 19 && hour < 23
            ? 'dinner'
            : 'late_night';
  expect(s.time.slot).toBe(slot);
  await page.goto('/#/browse');
  await expect(page.getByRole('heading', { name: 'From your past orders' })).toBeVisible();
  await expect(page.locator('.for-you .dish-why').first()).toContainText('You ordered this');

  // Settings persistence: turning history off survives a reload and hides the section.
  await page.getByRole('link', { name: 'Profile & settings' }).click();
  const box = page.getByLabel(/Use my delivered orders to suggest dishes/);
  await box.click();
  await expect(box).not.toBeChecked();
  await page.reload();
  await expect(page.getByLabel(/Use my delivered orders to suggest dishes/)).not.toBeChecked();
  const off = (await (await page.request.get('/api/suggestions')).json()) as {
    history: { enabled: boolean; suggestions: unknown[] };
  };
  expect(off.history).toMatchObject({ enabled: false, suggestions: [] });
});

test('Hinglish ordering with the real model; a conditional "haan" does not place the order', async ({
  page,
}) => {
  test.setTimeout(6 * 60_000);
  await quickStart(page, { diet: 'Vegetarian', budget: 900 });
  const done = () =>
    expect(page.locator('.msg-genie[aria-busy="true"]')).toHaveCount(0, { timeout: 120_000 });

  await send(page, 'Mujhe 300 ke andar paneer wala kuch dikhao');
  await done();
  const cards = page.locator('.dish');
  await expect(cards.first()).toBeVisible();
  const prices = (await page.locator('.dish .price').allTextContents()).map((p) =>
    Number(p.replace(/[^\d.]/g, '')),
  );
  expect(prices.every((p) => p <= 300)).toBe(true);
  const name = (await cards.first().locator('.dish-name').textContent()) ?? '';
  await cards
    .first()
    .getByRole('button', { name: `Add ${name} to cart` })
    .click();
  await expect(cart(page)).toContainText(name);

  await send(page, 'Theek hai, order preview dikhao');
  await done();
  const preview = page.locator('.card-preview').last();
  await expect(preview.getByRole('button', { name: /Confirm & place order/ })).toBeVisible();

  // Conditional affirmation: never an approval.
  await send(page, 'haan, lekin agar sasta ho tabhi');
  await done();
  await expect(page.locator('.card-placed')).toHaveCount(0);
  const orders = (await (await page.request.get('/api/orders')).json()) as { orders: unknown[] };
  expect(orders.orders).toHaveLength(0);

  // Replying in the chat closed that preview; only a fresh on-screen confirmation places it.
  await cart(page).getByRole('button', { name: 'Review order' }).click();
  await page
    .locator('.card-preview')
    .last()
    .getByRole('button', { name: /Confirm & place order/ })
    .click();
  await expect(page.locator('.card-placed')).toHaveCount(1);
  const replies = await page.locator('.msg-genie').allTextContents();
  expect(replies.join(' ')).toMatch(/\b(hai|hain|aap|ke|mein|se|ya|karein|chahiye)\b/i);
});
