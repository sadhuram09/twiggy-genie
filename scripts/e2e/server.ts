/**
 * Browser end-to-end server: the production server code (src/server/start.ts, run by tsx and
 * serving the production Vite build in dist/web) with the deterministic test model in place of
 * Gemini. Everything else (auth, CSRF, commerce, /mcp, approvals) is the code that runs in
 * production.
 */
import { startServer } from '../../src/server/start.js';
import { createDeterministicModel } from './model.js';

startServer({
  genieProvider: {
    provider: 'mock',
    modelId: 'e2e-deterministic',
    model: createDeterministicModel(),
  },
  // The suite registers one isolated user per test from 127.0.0.1.
  registerPerIpPerHour: 500,
});
