import { defineConfig, devices } from '@playwright/test';

/**
 * Real-model browser flow (not run in CI): drives the production build against a server that
 * is already running with a real GOOGLE_GENERATIVE_AI_API_KEY, e.g.
 *   NODE_ENV=production PORT=3950 DATABASE_URL=… node --env-file=.env dist/server/main.js
 *   LIVE_BASE_URL=http://127.0.0.1:3950 pnpm test:e2e:live
 * Results depend on the live model; it is a verification run, not a deterministic test.
 */
const base = process.env['LIVE_BASE_URL'];
if (!base) throw new Error('LIVE_BASE_URL must point to a running server with a real model');

export default defineConfig({
  testDir: 'tests/e2e-live',
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 60_000 },
  reporter: 'list',
  outputDir: process.env['E2E_OUTPUT_DIR'] ?? 'test-results-live',
  use: {
    baseURL: base,
    trace: 'retain-on-failure',
    screenshot: 'on',
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
  },
});
