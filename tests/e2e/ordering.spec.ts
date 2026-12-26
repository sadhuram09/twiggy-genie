import { expect, test } from '@playwright/test';

import {
  addFirstDish,
  cart,
  expectNoSecretsInDom,
  expectShellFits,
  quickStart,
  send,
  settled,
} from './helpers.js';

test('chat → trace → dish cards → cart → preview → confirm → live tracking → restore', async ({
  page,
}) => {
  await quickStart(page, { diet: 'Vegetarian' });

  // Streaming answer with a tool trace and structured dish cards from the search tool.
  await send(page, 'Find paneer');
  await expect(page.locator('.msg-user').last()).toContainText('Find paneer');
  await settled(page);
  const trace = page.locator('.trace').last();
  await expect(trace).toContainText('MCP');
  await trace.locator('summary').click();
  await expect(trace.locator('.step-done')).toHaveCount(1);
  await expect(trace).toContainText('search_restaurants');
  await expect(trace.locator('.step-ms')).toHaveCount(1);
  await expect(page.locator('.prose').last()).toContainText('Here are a few options');
  const cards = page.locator('.dish');
  expect(await cards.count()).toBeGreaterThan(0);
  // Every card shows the server's price and a vegetarian mark (the profile is vegetarian).
  for (const price of await cards.locator('.price').allTextContents())
    expect(price).toMatch(/^₹\d/);
  await expect(cards.locator('.diet-nonveg')).toHaveCount(0);

  // Add from a card → live cart (server state).
  const name = await addFirstDish(page);
  const c = cart(page);
  await expect(c.locator('.cart-lines li')).toHaveCount(1);
  await expect(c).toContainText(name);
  const unit = await c.locator('.line-bottom .muted').first().textContent();
  await c.getByRole('button', { name: `Increase ${name}` }).click();
  await expect(c.locator('.qty').first()).toHaveText('2');
  const unitPrice = Number((unit ?? '').replace(/[^\d]/g, ''));
  await expect(c.locator('.line-total').first()).toHaveText(
    new RegExp(`₹${(unitPrice * 2).toLocaleString('en-IN')}`),
  );

  // Review order → trusted preview card (no confirmation id anywhere in the page).
  await c.getByRole('button', { name: 'Review order' }).click();
  const preview = page.locator('.card-preview').last();
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('Simulated delivery');
  await expect(preview).toContainText(name);
  const total = (await preview.locator('.total .num').textContent()) ?? '';
  await expectNoSecretsInDom(page);

  // Confirm on screen → order placed (exactly once).
  const confirm = preview.getByRole('button', { name: /Confirm & place order/ });
  await confirm.click();
  const placed = page.locator('.card-placed');
  await expect(placed).toHaveCount(1);
  await expect(placed).toContainText(total);
  await expect(preview.getByRole('button', { name: /Confirm & place order/ })).toHaveCount(0);
  await expect(c.locator('.cart-empty')).toBeVisible();
  await expectShellFits(page);

  // Live tracking from server-sent events: status advances without a reload.
  const convUrl = page.url();
  await placed.getByRole('link', { name: 'Track order' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Live status' })).toBeVisible();
  await expect(page.getByText('Simulated delivery').first()).toBeVisible();
  await expect(page.locator('.order-head .status')).not.toHaveText('Placed', { timeout: 20_000 });
  await expect(page.getByText('Updating live from the server.')).toBeVisible();
  await expect(page.locator('.timeline li.done').first()).toBeVisible();

  // Order history lists it.
  await page.getByRole('link', { name: '← All orders' }).click();
  await expect(page.locator('.order-row')).toHaveCount(1);

  // Restore: the conversation reloads from the server with its messages.
  await page.goto(convUrl);
  await page.reload();
  await expect(page.locator('.msg-user').first()).toContainText('Find paneer');
  await expect(page.locator('.msg-genie').first()).toBeVisible();
});

test('a cart change after the preview makes the preview inactive; Genie checkout path works', async ({
  page,
}) => {
  await quickStart(page);
  await send(page, 'add paneer and checkout');
  await settled(page);
  const preview = page.locator('.card-preview').last();
  await expect(preview.getByRole('button', { name: /Confirm & place order/ })).toBeVisible();

  // Change the cart outside Genie: the open preview can no longer be confirmed.
  const c = cart(page);
  await c
    .locator('.stepper')
    .first()
    .getByRole('button', { name: /^Increase/ })
    .click();
  await expect(c.locator('.qty').first()).toHaveText('2');
  await expect(preview.getByRole('button', { name: /Confirm & place order/ })).toHaveCount(0);
  await expect(preview).toContainText('No longer valid: your cart changed');

  // A fresh preview reflects the new quantity.
  await c.getByRole('button', { name: 'Review order' }).click();
  const fresh = page.locator('.card-preview').last();
  await expect(fresh.locator('.lines tbody .q').first()).toHaveText('2×');
  await fresh.getByRole('button', { name: /Confirm & place order/ }).click();
  await expect(page.locator('.card-placed')).toHaveCount(1);
});

test('over-budget needs its own approval before the final preview', async ({ page }) => {
  await quickStart(page, { budget: 100 });
  await send(page, 'Find paneer');
  await settled(page);
  await addFirstDish(page);
  await cart(page).getByRole('button', { name: 'Review order' }).click();

  const approval = page.locator('.card-approval').last();
  await expect(approval).toContainText('Over your default budget');
  await expect(approval).toContainText('After this approval you will see the final preview');
  await expect(page.locator('.card-preview')).toHaveCount(0);
  await approval.getByRole('button', { name: 'Approve this amount' }).click();

  const preview = page.locator('.card-preview').last();
  await expect(preview).toBeVisible();
  await expect(approval.getByRole('button', { name: 'Approve this amount' })).toHaveCount(0);
  await preview.getByRole('button', { name: /Confirm & place order/ }).click();
  await expect(page.locator('.card-placed')).toHaveCount(1);
  await page.locator('.card-placed').getByRole('link', { name: 'Track order' }).click();
  await expect(page.getByText('Over default budget')).toBeVisible();
});

test('declining the preview places nothing', async ({ page }) => {
  await quickStart(page);
  await send(page, 'add paneer and checkout');
  await settled(page);
  await page.locator('.card-preview').last().getByRole('button', { name: 'Not now' }).click();
  await expect(
    page
      .locator('.card-preview')
      .last()
      .getByRole('button', { name: /Confirm/ }),
  ).toHaveCount(0);
  await expect(page.locator('.card-placed')).toHaveCount(0);
  await page.getByRole('link', { name: 'Orders' }).click();
  await expect(page.getByText('No orders yet.')).toBeVisible();
});

test('cancel an order from the tracking page', async ({ page }) => {
  await quickStart(page);
  await send(page, 'add paneer and checkout');
  await settled(page);
  await page
    .locator('.card-preview')
    .last()
    .getByRole('button', { name: /Confirm & place order/ })
    .click();
  await page.locator('.card-placed').getByRole('link', { name: 'Track order' }).click();
  await page.getByRole('button', { name: 'Cancel order' }).click();
  await page.getByRole('button', { name: 'Yes, cancel order' }).click();
  await expect(page.locator('.order-head .status')).toHaveText('Cancelled');
  await expect(page.getByText('This order was cancelled')).toBeVisible();
});

test('switching restaurants asks before replacing the cart', async ({ page }) => {
  await quickStart(page);
  await send(page, 'Find paneer');
  await settled(page);
  const first = page.locator('.dish').first();
  const firstRest = (await first.locator('.dish-rest').textContent()) ?? '';
  await addFirstDish(page);
  const other = page.locator('.dish', { hasNot: page.getByText(firstRest, { exact: true }) });
  const candidates = page.locator('.dish').filter({ hasNotText: firstRest.split(' · ')[0] ?? '' });
  test.skip(
    (await candidates.count()) === 0 && (await other.count()) === 0,
    'search returned a single restaurant',
  );
  const target = candidates.first();
  await target.getByRole('button', { name: /^Add / }).click();
  await expect(target.getByText('Replace that cart with this dish?')).toBeVisible();
  await target.getByRole('button', { name: 'Keep my cart' }).click();
  await expect(cart(page).locator('.cart-lines li')).toHaveCount(1);
  await expect(cart(page)).toContainText(firstRest.split(' · ')[0] ?? '');
});

test('a limit stated in chat is a hard limit: no preview above it', async ({ page }) => {
  await quickStart(page);
  await send(page, 'Find paneer under 300');
  await settled(page);
  await expect(page.locator('.applied')).toContainText('Limit ₹300');
  // A1-02: the limit stated in chat is the cart's one order limit, shown and enforced there.
  const c = cart(page);
  await expect(c).toContainText('Order limit₹300');
  await expect(c).not.toContainText('Limit you gave in this chat');
  const name = await addFirstDish(page);
  await c.getByRole('button', { name: `Increase ${name}` }).click();
  // The server refuses a change above the limit at once; the quantity is not changed.
  await expect(c).toContainText('above your spending limit of ₹300');
  await expect(c.locator('.qty').first()).toHaveText('1');
  await expect(page.locator('.card-preview')).toHaveCount(0);
});
