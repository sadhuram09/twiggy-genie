import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { GenieToolEvent } from '../../src/server/genie/mcp-client.js';
import { GenieMcpSession } from '../../src/server/genie/mcp-client.js';
import { datasetAvailable } from '../helpers/dataset.js';
import { testDatabaseUrl } from './db-helpers.js';
import type { Harness } from './commerce-harness.js';
import { createHarness, evalToken, findDishes, userIdOf } from './commerce-harness.js';

describe.skipIf(!testDatabaseUrl || !datasetAvailable)('Genie MCP boundary (M4 groundwork)', () => {
  let h: Harness;
  let srv: { url: string; close(): Promise<void> };

  beforeAll(async () => {
    h = await createHarness();
    srv = await h.listen();
  });
  afterAll(async () => {
    await srv.close();
    await h.close();
  });

  async function session(events: GenieToolEvent[] = []) {
    const uid = await userIdOf(h, await evalToken(h));
    const { token } = await h.services.auth.issueToken(uid, 'genie');
    const s = await GenieMcpSession.open({
      url: `${srv.url}/mcp`,
      token,
      onEvent: (e) => events.push(e),
    });
    return { s, uid, token };
  }

  it('offers the model seven tools and refuses place_order without any request', async () => {
    const events: GenieToolEvent[] = [];
    const { s } = await session(events);
    try {
      expect(s.modelTools().map((t) => t.name)).toEqual([
        'search_restaurants',
        'get_menu',
        'add_to_cart',
        'view_cart',
        'preview_order',
        'track_order',
        'cancel_order',
      ]);
      const r = await s.callModelTool('place_order', { confirmation_id: `cnf_${'a'.repeat(43)}` });
      expect(r).toMatchObject({ ok: false, error: { code: 'TOOL_NOT_AVAILABLE' } });
      expect(events).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it('withholds the confirmation id from the model and places only through the trusted path', async () => {
    const events: GenieToolEvent[] = [];
    const { s, uid, token } = await session(events);
    try {
      const dish = (
        await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
      )[0]!;
      expect((await s.callModelTool('add_to_cart', { dish_id: dish.id })).ok).toBe(true);
      const preview = await s.callModelTool('preview_order', {});
      expect(preview.ok).toBe(true);
      const seen = JSON.stringify(preview);
      expect(seen).not.toMatch(/cnf_[A-Za-z0-9_-]{43}/);
      const pending = s.pendingApproval()!;
      expect(pending.totalInr).toBeGreaterThan(0);
      expect(JSON.stringify(pending)).not.toMatch(/cnf_/);

      expect((await s.placeApproved('not-the-preview')).ok).toBe(false);
      const placed = await s.placeApproved(pending.previewId);
      expect(placed).toMatchObject({ ok: true, data: { replayed: false } });
      expect(s.pendingApproval()).toBeNull();
      const [o] = await h.db.sql<{ n: number }[]>`
        select count(*)::int as n from orders where user_id = ${uid}`;
      expect(o!.n).toBe(1);

      expect(events.map((e) => [e.tool, e.ok])).toEqual([
        ['add_to_cart', true],
        ['preview_order', true],
        ['place_order', true],
      ]);
      const audit = await h.db.sql<{ token_kind: string }[]>`
        select token_kind::text from tool_audit where user_id = ${uid}`;
      expect(audit.every((a) => a.token_kind === 'genie')).toBe(true);
      expect(JSON.stringify(events)).not.toMatch(/cnf_|tg_/);
      expect(h.logs.join('\n')).not.toContain(token);
    } finally {
      await s.close();
    }
  });

  it('returns structured business errors and supports caller cancellation', async () => {
    const { s } = await session();
    try {
      const bad = await s.callModelTool('add_to_cart', { dish_id: 'D9999' });
      expect(bad).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', retryable: false } });
      const invalid = await s.callModelTool('add_to_cart', { dish_id: 'nope' });
      expect(invalid).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
      const ctl = new AbortController();
      ctl.abort();
      const cancelled = await s.callModelTool('search_restaurants', {}, ctl.signal);
      expect(cancelled).toMatchObject({ ok: false, error: { code: 'CANCELLED' } });
    } finally {
      await s.close();
    }
  });
});
