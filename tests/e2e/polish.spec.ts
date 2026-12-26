import { expect, test } from '@playwright/test';

import { cart, quickStart, send, settled } from './helpers.js';

test('a limit stated in chat names the dish labels, not the default budget (V-004)', async ({
  page,
}) => {
  await quickStart(page, { budget: 500 });
  await send(page, 'Find paneer under 300');
  await settled(page);
  const labels = await page.locator('.dish .budget-fit').allTextContents();
  expect(labels.length).toBeGreaterThan(0);
  expect(labels.every((l) => l === 'Within your ₹300 limit')).toBe(true);
  await expect(page.locator('.dish-note').last()).toContainText(
    'one portion’s price with your ₹300 limit for this order',
  );
});

test('dish cards label the default budget and list dishes within it first', async ({ page }) => {
  await quickStart(page, { budget: 400 });
  await send(page, 'Find paneer');
  await settled(page);
  const dishes = page.locator('.dish');
  await expect(dishes.first().locator('.budget-fit')).toHaveText('Within ₹400 budget');
  await page.getByRole('button', { name: /Show all \d+ matches/ }).click();
  await expect(
    page.locator('.dish .budget-fit', { hasText: 'Above ₹400 budget' }).first(),
  ).toBeVisible();
  // Within-budget dishes come before any dish above the budget.
  const labels = await page.locator('.dish .budget-fit').allTextContents();
  const firstAbove = labels.findIndex((l) => l.startsWith('Above'));
  expect(firstAbove).toBeGreaterThan(0);
  expect(labels.slice(firstAbove).every((l) => l.startsWith('Above'))).toBe(true);
  await expect(page.locator('.dish-note')).toContainText('delivery fee and taxes');
  await expect(page.locator('.dish .spice').first()).toHaveAttribute('role', 'img');
});

test('an approved budget exception reads as approved, and the order shows a short reference', async ({
  page,
}) => {
  await quickStart(page, { budget: 200 });
  await send(page, 'add paneer');
  await settled(page);
  await cart(page).getByRole('button', { name: 'Review order' }).click();
  const approval = page.locator('.card-approval').last();
  await expect(approval).toContainText('Extra approval needed');
  await approval.getByRole('button', { name: 'Approve this amount' }).click();
  await expect(approval).toContainText('Approved');
  await expect(approval).toContainText('approved the amount only');
  const preview = page.locator('.card-preview').last();
  await expect(preview).toBeInViewport();
  await preview.getByRole('button', { name: /Confirm & place order/ }).click();
  await expect(preview).toContainText('Confirmed on screen');
  const placed = page.locator('.card-placed');
  await expect(placed.locator('.order-ref')).toHaveText(/^#[\w-]{6}$/);
  await placed.getByRole('link', { name: 'Track order' }).click();
  await expect(page.locator('.order-id summary')).toContainText('Order #');
  await page.locator('.order-id summary').click();
  await expect(page.locator('.order-id-full')).toHaveText(/^ord_/);
  await expect(page.locator('.eta-facts')).toContainText('Estimated delivery time');
});

test('at 1024px the chat gets the width: navigation opens as a drawer', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await quickStart(page);
  await expect(page.getByRole('navigation', { name: 'Conversations and pages' })).toBeHidden();
  await expect(page.getByRole('complementary', { name: 'Your cart' })).toBeVisible();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(page.getByRole('navigation', { name: 'Conversations and pages' })).toBeVisible();
  await page.getByRole('button', { name: 'Close navigation' }).click();
  await expect(page.getByRole('navigation', { name: 'Conversations and pages' })).toBeHidden();
});
