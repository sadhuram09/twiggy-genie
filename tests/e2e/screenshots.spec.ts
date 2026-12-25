import { expect, test } from '@playwright/test';

import { addFirstDish, cart, quickStart, send, settled } from './helpers.js';

/**
 * Real screenshots of the running app for review (not committed). Runs only when
 * SCREENSHOT_DIR is set: SCREENSHOT_DIR=/some/private/dir pnpm test:e2e screenshots
 */
const dir = process.env['SCREENSHOT_DIR'];
test.skip(!dir, 'set SCREENSHOT_DIR to capture screenshots');
const shot = (name: string) => ({ path: `${dir}/${name}.png` });

test('desktop journey screenshots', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Get started' })).toBeVisible();
  await page.screenshot(shot('01-welcome'));

  await quickStart(page, { budget: 400, allergens: ['Peanut'] });
  await page.screenshot(shot('02-workspace-empty'));

  await send(page, 'Find paneer');
  await settled(page);
  await page.locator('.trace').last().locator('summary').click();
  await page.screenshot(shot('03-dish-cards-and-trace'));

  await addFirstDish(page);
  const c = cart(page);
  await c
    .locator('.stepper')
    .first()
    .getByRole('button', { name: /^Increase/ })
    .click();
  await expect(c.locator('.qty').first()).toHaveText('2');
  await page.screenshot(shot('04-cart'));

  await c.getByRole('button', { name: 'Review order' }).click();
  const approval = page.locator('.card-approval').last();
  await expect(approval).toBeVisible();
  await page.screenshot(shot('05-approval-card'));
  await approval.getByRole('button', { name: 'Approve this amount' }).click();
  const preview = page.locator('.card-preview').last();
  await expect(preview).toBeInViewport();
  await page.waitForTimeout(400); // smooth scroll settles
  await page.screenshot(shot('06-preview-card'));
  await preview.getByRole('button', { name: /Confirm & place order/ }).click();
  await expect(page.locator('.card-placed')).toBeInViewport();
  await page.waitForTimeout(400);
  await page.screenshot(shot('07-order-placed'));

  await page.locator('.card-placed').getByRole('link', { name: 'Track order' }).click();
  await expect(page.locator('.order-head .status')).not.toHaveText('Placed', { timeout: 20_000 });
  await page.screenshot(shot('08-tracking'));

  await page.goto('/#/developers');
  await expect(page.locator('.tool-list li')).toHaveCount(8);
  await page.screenshot(shot('09-mcp-page'));
  await page.screenshot({ ...shot('09b-mcp-page-full'), fullPage: true });

  await page.goto('/#/settings');
  await page.screenshot({ ...shot('10-settings'), fullPage: true });
});

test('tablet and mobile screenshots', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.screenshot({ ...shot('11-mobile-welcome'), fullPage: true });
  await quickStart(page);
  await send(page, 'add paneer');
  await settled(page);
  await page.screenshot(shot('12-mobile-chat'));
  await page.locator('.cart-bar').click();
  await page.waitForTimeout(300);
  await page.screenshot(shot('13-mobile-cart-drawer'));
  await page.getByRole('button', { name: 'Close cart' }).click();

  await page.setViewportSize({ width: 360, height: 740 });
  await page.waitForTimeout(300);
  await page.screenshot(shot('14-mobile-360'));

  await page.setViewportSize({ width: 768, height: 1024 });
  await page.waitForTimeout(300);
  await page.screenshot(shot('15-tablet-768'));
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(300);
  await page.screenshot(shot('16-tablet-1024'));
});

test('M7A screenshots: manual browsing, suggestions, voice, settings', async ({ page }) => {
  // A scripted microphone so the listening state can be captured without real audio.
  await page.addInitScript(() => {
    class Rec {
      lang = '';
      interimResults = true;
      continuous = false;
      maxAlternatives = 1;
      onstart: (() => void) | null = null;
      onresult: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onaudioend: (() => void) | null = null;
      start() {
        setTimeout(() => {
          this.onstart?.();
          const results = Object.assign(
            [{ isFinal: false, 0: { transcript: 'paneer 300 ke andar' } }],
            {
              length: 1,
            },
          );
          this.onresult?.({ resultIndex: 0, results });
        }, 50);
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.onend?.();
      }
    }
    (globalThis as unknown as Record<string, unknown>)['webkitSpeechRecognition'] = Rec;
    (globalThis as unknown as Record<string, unknown>)['SpeechRecognition'] = Rec;
  });
  await quickStart(page, { budget: 500, allergens: ['Peanut'] });
  await page.getByRole('button', { name: /Speak your message/ }).click();
  await expect(page.getByLabel('Message Genie')).toHaveValue('paneer 300 ke andar');
  await page.screenshot(shot('20-voice-listening'));
  await page.getByRole('button', { name: 'Stop listening' }).click();

  await page.getByRole('link', { name: 'Browse menu' }).click();
  await expect(page.getByRole('heading', { name: 'Browse the menu' })).toBeVisible();
  await page.screenshot(shot('21-browse-top'));
  await page.getByLabel('Cuisine').selectOption('South Indian');
  await page.getByLabel('Sort by').selectOption('price');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.locator('.browse-results .dish').first()).toBeVisible();
  await page.locator('.browse-results').scrollIntoViewIfNeeded();
  await page.screenshot(shot('22-browse-results'));

  await page.getByRole('link', { name: 'Profile & settings' }).click();
  await page
    .getByRole('heading', { name: 'Suggestions from your orders' })
    .scrollIntoViewIfNeeded();
  await page.screenshot(shot('23-settings-history-toggle'));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/browse');
  await expect(page.getByRole('heading', { name: 'Browse the menu' })).toBeVisible();
  await page.screenshot(shot('24-browse-390'));
});
