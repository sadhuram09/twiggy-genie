import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';

export interface Prefs {
  diet?: 'Vegetarian' | 'Jain' | 'Eggetarian' | 'Non-vegetarian';
  allergens?: string[];
  budget?: number;
  city?: string;
}

/** Quick start: a brand-new isolated guest account with these preferences. */
export async function quickStart(
  page: Page,
  prefs: Prefs = {},
): Promise<{ email: string; password: string }> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Get started' })).toBeVisible();
  if (prefs.city) await page.getByLabel('City').selectOption(prefs.city);
  if (prefs.diet) await page.getByText(prefs.diet, { exact: true }).click();
  for (const a of prefs.allergens ?? []) await page.getByText(a, { exact: true }).click();
  if (prefs.budget !== undefined)
    await page.getByLabel(/Default budget/).fill(String(prefs.budget));
  await page.getByRole('button', { name: 'Try it now with a guest account' }).click();
  await expect(page.getByRole('heading', { name: 'Your guest account is ready' })).toBeVisible();
  const codes = page.locator('.creds code');
  const email = (await codes.nth(0).textContent()) ?? '';
  const password = (await codes.nth(1).textContent()) ?? '';
  await page.getByRole('button', { name: 'Start ordering with Genie' }).click();
  await expect(page.getByRole('heading', { name: 'What would you like to eat?' })).toBeVisible();
  return { email, password };
}

export async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel('Message Genie').fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
}

/** Waits until Genie's current turn finished streaming. */
export async function settled(page: Page): Promise<void> {
  await expect(page.locator('.msg-genie[aria-busy="true"]')).toHaveCount(0, { timeout: 20_000 });
}

export function cart(page: Page) {
  return page.getByRole('complementary', { name: 'Your cart' });
}

/** Adds the first recommended dish from the newest dish cards; returns its name. */
export async function addFirstDish(page: Page): Promise<string> {
  const dish = page.locator('.dish').first();
  await expect(dish).toBeVisible();
  const name = (await dish.locator('.dish-name').textContent()) ?? '';
  await dish.getByRole('button', { name: `Add ${name} to cart` }).click();
  await expect(dish.getByRole('button', { name: `Add ${name} to cart` })).toContainText('Added');
  return name;
}

/** The page must not scroll sideways. */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = Number(
    await page.evaluate('document.documentElement.scrollWidth - window.innerWidth'),
  );
  expect(overflow, 'horizontal overflow in px').toBeLessThanOrEqual(0);
}

/** Secrets that must never reach the browser's DOM. */
export async function expectNoSecretsInDom(page: Page): Promise<void> {
  const html = await page.content();
  expect(html).not.toMatch(/cnf_[A-Za-z0-9_-]{8,}/);
  expect(html).not.toMatch(/scrypt\$/);
}

/** The workspace shell scrolls inside its panes, never as a whole page. */
export async function expectShellFits(page: Page): Promise<void> {
  const extra = Number(
    await page.evaluate('document.documentElement.scrollHeight - window.innerHeight'),
  );
  expect(extra, 'document taller than the viewport').toBeLessThanOrEqual(0);
}
