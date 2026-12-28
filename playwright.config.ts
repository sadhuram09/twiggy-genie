import { randomBytes } from 'node:crypto';

import { defineConfig, devices } from '@playwright/test';

/**
 * Browser end-to-end tests against the production build (dist/web) served by the production
 * server code with a deterministic test model (scripts/e2e/server.ts) and a real, seeded
 * PostgreSQL database (E2E_DATABASE_URL). Run `pnpm build` first.
 */
const port = Number(process.env['E2E_PORT'] ?? 3970);
const db = process.env['E2E_DATABASE_URL'];
if (!db) throw new Error('E2E_DATABASE_URL must point to a migrated and seeded database');

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : 'list',
  outputDir: process.env['E2E_OUTPUT_DIR'] ?? 'test-results',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer: {
    command: 'pnpm exec tsx scripts/e2e/server.ts',
    url: `http://127.0.0.1:${port}/readyz`,
    timeout: 60_000,
    reuseExistingServer: false,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      NODE_ENV: 'production',
      // V2.2: durable Genie confirmations need a key in production mode; a fresh one per run.
      GENIE_VAULT_KEYS:
        process.env['GENIE_VAULT_KEYS'] ?? `e2e:${randomBytes(32).toString('base64')}`,
      GENIE_VAULT_ACTIVE_KEY_ID: process.env['GENIE_VAULT_ACTIVE_KEY_ID'] ?? 'e2e',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATABASE_URL: db,
      // 2 min → ~4 s ACCEPTED, 5 min → ~9 s PREPARING: the cancellation window stays testable.
      SIM_TIME_SCALE: '0.03',
      LOG_LEVEL: 'warn',
    },
  },
});
