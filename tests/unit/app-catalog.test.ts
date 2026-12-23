import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import type { CatalogState } from '../../src/server/catalog/service.js';
import { createLogger } from '../../src/server/logger.js';

const logger = createLogger('error', () => undefined);
const okDb = { ping: () => Promise.resolve() };

describe('GET /readyz with a catalogue', () => {
  it.each<[CatalogState, number]>([
    ['uninitialized', 503],
    ['loading', 503],
    ['failed', 503],
    ['ready', 200],
  ])('catalogue %s → %i', async (state, status) => {
    const app = createApp({ logger, db: okDb, catalog: { state } });
    const res = await app.request('/readyz');
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({
      checks: { database: { status: 'ok' }, catalog: { status: state } },
    });
  });

  it('is not ready when the catalogue is ready but the database is down', async () => {
    const app = createApp({
      logger,
      db: { ping: () => Promise.reject(new Error('down')) },
      catalog: { state: 'ready' },
    });
    expect((await app.request('/readyz')).status).toBe(503);
  });
});
