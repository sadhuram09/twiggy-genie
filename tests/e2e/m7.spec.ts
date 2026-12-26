import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';

import { cart, quickStart, send, settled } from './helpers.js';

/** Installs a scripted SpeechRecognition (and a recording speechSynthesis) before the app loads. */
async function mockSpeech(
  page: Page,
  script: { transcript?: string[]; error?: string; unsupported?: boolean },
) {
  await page.addInitScript((s) => {
    const w = globalThis as unknown as Record<string, unknown>;
    w['__voice'] = { langs: [] as string[], starts: 0, spoken: [] as string[] };
    const log = w['__voice'] as { langs: string[]; starts: number; spoken: string[] };
    if (s.unsupported) {
      w['SpeechRecognition'] = undefined;
      w['webkitSpeechRecognition'] = undefined;
    } else {
      class FakeRecognition {
        lang = '';
        interimResults = false;
        continuous = false;
        maxAlternatives = 1;
        onstart: (() => void) | null = null;
        onaudioend: (() => void) | null = null;
        onresult: ((e: unknown) => void) | null = null;
        onerror: ((e: { error: string }) => void) | null = null;
        onend: (() => void) | null = null;
        start() {
          log.starts++;
          log.langs.push(this.lang);
          setTimeout(() => {
            if (s.error) {
              this.onerror?.({ error: s.error });
              this.onend?.();
              return;
            }
            this.onstart?.();
            const parts = s.transcript ?? [];
            parts.forEach((_, i) => {
              setTimeout(
                () => {
                  const isFinal = i === parts.length - 1;
                  const results = [{ isFinal, 0: { transcript: parts.slice(0, i + 1).join(' ') } }];
                  this.onresult?.({
                    resultIndex: 0,
                    results: Object.assign(results, { length: 1 }),
                  });
                  if (isFinal) {
                    this.onaudioend?.();
                    setTimeout(() => this.onend?.(), 50);
                  }
                },
                120 * (i + 1),
              );
            });
          }, 50);
        }
        stop() {
          this.onend?.();
        }
        abort() {
          this.onend?.();
        }
      }
      w['SpeechRecognition'] = FakeRecognition;
      w['webkitSpeechRecognition'] = FakeRecognition;
    }
    const synth = {
      speaking: false,
      speak: (u: { text: string; onend?: () => void }) => {
        log.spoken.push(u.text);
        setTimeout(() => u.onend?.(), 10);
      },
      cancel: () => undefined,
    };
    Object.defineProperty(globalThis, 'speechSynthesis', { value: synth, configurable: true });
    w['SpeechSynthesisUtterance'] = class {
      lang = '';
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public text: string) {}
    };
  }, script);
}

const voiceLog = (page: Page) =>
  page.evaluate(
    () =>
      (globalThis as unknown as { __voice: { langs: string[]; starts: number; spoken: string[] } })
        .__voice,
  );

test.describe('voice input (mocked browser speech)', () => {
  test('dictation fills the box for editing and never sends by itself', async ({ page }) => {
    await mockSpeech(page, { transcript: ['paneer', 'under 300'] });
    await quickStart(page);
    const box = page.getByLabel('Message Genie');
    await page.getByRole('button', { name: /Speak your message/ }).click();
    await expect(box).toHaveValue('paneer under 300');
    await expect(page.locator('#voice-status')).toBeEmpty();
    // Nothing was sent: no user message bubble yet.
    await expect(page.locator('.msg-user')).toHaveCount(0);
    await box.fill('paneer under 350');
    await page.getByRole('button', { name: 'Send message' }).click();
    await settled(page);
    await expect(page.locator('.msg-user').last()).toContainText('paneer under 350');
    expect((await voiceLog(page)).langs).toEqual(['en-IN']);
  });

  test('Hindi recognition, spoken replies only when turned on, and an explicit stop', async ({
    page,
  }) => {
    await mockSpeech(page, { transcript: ['paneer dikhao'] });
    await quickStart(page);
    await page.getByLabel('Voice language').selectOption('hi-IN');
    await page.getByRole('button', { name: /Speak your message/ }).click();
    await expect(page.getByLabel('Message Genie')).toHaveValue('paneer dikhao');
    expect((await voiceLog(page)).langs).toEqual(['hi-IN']);
    await send(page, 'Find paneer');
    await settled(page);
    expect((await voiceLog(page)).spoken).toEqual([]); // muted by default
    await page.getByRole('button', { name: 'Read replies aloud' }).click();
    await expect(page.getByRole('button', { name: 'Stop reading replies aloud' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await send(page, 'Find dosa');
    await settled(page);
    await expect.poll(async () => (await voiceLog(page)).spoken.length).toBe(1);
  });

  test('a dictated "yes place my order" + Send places nothing; the on-screen Confirm does (V-001)', async ({
    page,
  }) => {
    await mockSpeech(page, { transcript: ['yes place', 'my order'] });
    await quickStart(page);
    await send(page, 'add paneer and checkout');
    await settled(page);
    await expect(page.locator('.card-preview')).toHaveCount(1);
    const box = page.getByLabel('Message Genie');
    await page.getByRole('button', { name: /Speak your message/ }).click();
    await expect(box).toHaveValue('yes place my order');
    await page.getByRole('button', { name: 'Send message' }).click();
    await settled(page);
    await expect(page.locator('.msg-user').last()).toContainText('yes place my order');
    await expect(page.locator('.msg-genie').last()).toContainText("can't place an order");
    await expect(page.locator('.card-placed')).toHaveCount(0);
    // The same preview is shown again with a live Confirm button: only that places the order.
    const preview = page.locator('.card-preview').last();
    const confirm = preview.getByRole('button', { name: /Confirm & place order/ });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page.locator('.card-placed')).toHaveCount(1);
  });

  test('dictation that is cleared and replaced by typing is sent as typed text (V-001)', async ({
    page,
  }) => {
    await mockSpeech(page, { transcript: ['yes place my order'] });
    await quickStart(page);
    await send(page, 'add paneer and checkout');
    await settled(page);
    const box = page.getByLabel('Message Genie');
    await page.getByRole('button', { name: /Speak your message/ }).click();
    await expect(box).toHaveValue('yes place my order');
    await box.fill('');
    await send(page, 'yes'); // the documented typed explicit "yes" still confirms
    await settled(page);
    await expect(page.locator('.card-placed')).toHaveCount(1);
  });

  test('a denied microphone explains itself and leaves typing available', async ({ page }) => {
    await mockSpeech(page, { error: 'not-allowed' });
    await quickStart(page);
    await page.getByRole('button', { name: /Speak your message/ }).click();
    await expect(page.locator('#voice-status')).toContainText('Microphone permission was denied');
    await expect(page.getByLabel('Message Genie')).toBeEditable();
  });

  test('without speech recognition the microphone is disabled and says why', async ({ page }) => {
    await mockSpeech(page, { unsupported: true });
    await quickStart(page);
    await expect(
      page.getByRole('button', {
        name: 'Voice input is not supported in this browser; please type',
      }),
    ).toBeDisabled();
  });
});

test('manual browsing: filters, budget, allergens and the same reviewed checkout', async ({
  page,
}) => {
  await quickStart(page, { allergens: ['Peanut'], budget: 1500 });
  await page.getByRole('link', { name: 'Browse menu' }).click();
  await expect(page.getByRole('heading', { name: 'Browse the menu' })).toBeVisible();
  await expect(page.locator('.badge-manual')).toContainText('not AI-generated');
  await page.getByLabel('Cuisine').selectOption('North Indian');
  await page.getByLabel('Max price (₹ per dish)').fill('300');
  await page.getByLabel('Sort by').selectOption('price');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  const results = page.locator('.browse-results .dish');
  await expect(results.first()).toBeVisible();
  const prices = (await page.locator('.browse-results .dish .price').allTextContents()).map((p) =>
    Number(p.replace(/[^\d.]/g, '')),
  );
  expect(prices.length).toBeGreaterThan(0);
  expect(prices.every((p) => p <= 300)).toBe(true);
  expect([...prices].sort((a, b) => a - b)).toEqual(prices);
  const rests = await page.locator('.browse-results .dish .dish-rest').allTextContents();
  expect(rests.every((r) => r.includes('North Indian'))).toBe(true);
  const contains = await page.locator('.browse-results .dish .mini-warn').allTextContents();
  expect(contains.some((c) => /peanut/i.test(c))).toBe(false);

  const first = results.first();
  const name = (await first.locator('.dish-name').textContent()) ?? '';
  await first.getByRole('button', { name: `Add ${name} to cart` }).click();
  await expect(cart(page)).toContainText(name);
  await cart(page).getByRole('button', { name: 'Review order' }).click();
  // The same trusted preview and on-screen confirmation as with Genie.
  const preview = page.locator('.card-preview').last();
  await expect(preview).toBeVisible();
  await preview.getByRole('button', { name: /Confirm & place order/ }).click();
  await expect(page.locator('.card-placed')).toBeVisible();
});

test('manual browsing explains an empty result with the filters to relax', async ({ page }) => {
  await quickStart(page);
  await page.getByRole('link', { name: 'Browse menu' }).click();
  await page.getByLabel('Dish or restaurant').fill('paneer');
  await page.getByLabel('Max price (₹ per dish)').fill('5');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.locator('.browse-results .notice')).toContainText(
    'Try relaxing the price limit',
  );
});

test('history-based suggestions can be turned off in settings', async ({ page }) => {
  await quickStart(page);
  await page.getByRole('link', { name: 'Profile & settings' }).click();
  const box = page.getByLabel(/Use my delivered orders to suggest dishes/);
  await expect(box).toBeChecked();
  await box.click(); // saved on the server, then reflected
  await expect(box).not.toBeChecked();
  await page.reload();
  await expect(page.getByLabel(/Use my delivered orders to suggest dishes/)).not.toBeChecked();
});
