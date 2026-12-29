import { expect, test } from '@playwright/test';

import { quickStart, send, settled } from './helpers.js';

test('provider rate limit shows a recoverable error and leaves the cart alone', async ({
  page,
}) => {
  await quickStart(page);
  await send(page, 'simulate rate limit please');
  await settled(page);
  const notice = page.locator('.msg-genie').last().locator('.notice');
  await expect(notice).toBeVisible();
  await expect(notice).not.toContainText(/quota|statusCode|Error:/i);
  await expect(notice.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.locator('.cart-empty')).toBeVisible();
});

test('expired session returns to sign-in with an explanation', async ({ page, context }) => {
  const creds = await quickStart(page);
  await context.clearCookies();
  await page.getByRole('link', { name: 'Orders' }).click();
  await expect(page.getByText('Your session expired. Please sign in again.')).toBeVisible();
  await page.getByLabel('Email').fill(creds.email);
  await page.getByLabel('Password').fill(creds.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Your orders' })).toBeVisible();
});

test('register with email, sign out, wrong password, sign in', async ({ page }) => {
  const email = `e2e-${Date.now()}@example.test`;
  await page.goto('/');
  await page.getByRole('button', { name: 'create an account with email' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByText('Jain', { exact: true }).click();
  await page.getByText('Peanut', { exact: true }).click();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.locator('.applied')).toContainText('Jain');
  await expect(page.locator('.applied')).toContainText('No peanut');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'sign in', exact: true }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('wrong password!!');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('.notice-error')).toBeVisible();
  await expect(page.getByText('Your session expired')).toHaveCount(0);
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'What would you like to eat?' })).toBeVisible();
});

test('settings: profile change is saved by the server', async ({ page }) => {
  await quickStart(page);
  await page.getByRole('link', { name: 'Profile & settings' }).click();
  await page.getByText('Gluten', { exact: true }).click();
  await page.getByLabel(/Default budget/).fill('450');
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(page.getByText('Preferences saved.')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel(/Default budget/)).toHaveValue('450');
  await expect(page.locator('.topbar')).toContainText('budget ₹450');
});

test('developer page: MCP token is shown once and can be revoked', async ({ page }) => {
  await quickStart(page);
  await page.getByRole('link', { name: 'MCP for developers' }).click();
  await expect(page.getByText(`${new URL(page.url()).origin}/mcp`).first()).toBeVisible();
  await expect(page.locator('.tool-list li')).toHaveCount(8);
  await page.getByRole('button', { name: 'Create MCP token' }).click();
  const secret = page.locator('code.secret');
  await expect(secret).toHaveText(/^tg_/);
  await expect(page.locator('.token-list li')).toHaveCount(1);
  await page.reload();
  await expect(page.locator('code.secret')).toHaveCount(0);
  await page.locator('.token-list').getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText('No active MCP tokens.')).toBeVisible();
});

test('isolation: a second guest sees none of the first guest’s data', async ({ browser }) => {
  const a = await browser.newPage();
  await quickStart(a);
  await send(a, 'add paneer');
  await settled(a);
  await expect(a.locator('.cart-lines li')).toHaveCount(1);
  const b = await browser.newContext().then((ctx) => ctx.newPage());
  await quickStart(b);
  await expect(b.locator('.cart-empty')).toBeVisible();
  await expect(b.locator('.conv-list a')).toHaveCount(0);
});

test('a connection dropped after Genie took the message offers no blind resend (A1-06)', async ({
  page,
}) => {
  await quickStart(page);
  // The request reaches the server and is processed; the browser only sees a reset connection.
  await page.route('**/api/genie/conversations/*/messages', async (route) => {
    await route.fetch().catch(() => undefined);
    await route.abort('connectionreset');
  });
  await send(page, 'show me something light');
  const notice = page.locator('.msg-genie').last().locator('.notice');
  await expect(notice).toContainText('Genie received this message');
  await expect(notice.getByRole('button', { name: 'Try again' })).toHaveCount(0);
});

test('a reply lost after Genie finished is recovered by a keyed retry, without a second turn (V2.3 K-02)', async ({
  page,
}) => {
  await quickStart(page);
  // First attempt: the server runs the whole turn, but the browser only sees a reset
  // connection. The automatic retry carries the same Idempotency-Key and is answered from the
  // server's record instead of running the turn (and its add_to_cart) again.
  const keys: string[] = [];
  await page.route('**/api/genie/conversations/*/messages', async (route) => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    if (keys.length > 1) return route.continue();
    await route.fetch().catch(() => undefined);
    await route.abort('connectionreset');
  });
  await send(page, 'add paneer');
  await settled(page);
  await expect(page.locator('.msg-genie').last()).toContainText('Done, your cart is updated.');
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  const res = await page.request.get('/api/cart');
  const lines = ((await res.json()) as { cart: { lines: { quantity: number }[] } }).cart.lines;
  expect(lines.map((l) => l.quantity)).toEqual([1]); // added once, not twice
});
