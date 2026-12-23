import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import { createDatabase } from '../../src/server/db/client.js';
import { createLogger } from '../../src/server/logger.js';

/**
 * Runs against a real PostgreSQL when TEST_DATABASE_URL is set (CI provides a service
 * container); skipped otherwise so local unit runs need no database.
 */
const url = process.env['TEST_DATABASE_URL'];

describe.skipIf(!url)('GET /readyz against a real PostgreSQL', () => {
  it('reports ready with a live database', async () => {
    const db = createDatabase(url ?? '');
    try {
      const app = createApp({ logger: createLogger('error', () => undefined), db });
      const res = await app.request('/readyz');
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        status: 'ready',
        checks: { database: { status: 'ok' } },
      });
    } finally {
      await db.close();
    }
  });

  it('reports not_ready when the server is unreachable', async () => {
    const db = createDatabase('postgres://nobody:nothing@127.0.0.1:1/none');
    try {
      const app = createApp({ logger: createLogger('error', () => undefined), db });
      const res = await app.request('/readyz');
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ checks: { database: { status: 'error' } } });
    } finally {
      await db.close();
    }
  });
});
