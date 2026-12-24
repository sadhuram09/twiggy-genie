import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TOOL_NAMES } from '../../src/server/mcp/tools.js';
import { datasetAvailable } from '../helpers/dataset.js';
import { testDatabaseUrl } from './db-helpers.js';
import type { Harness } from './commerce-harness.js';
import { call, createHarness, evalToken, findDishes, userIdOf } from './commerce-harness.js';
import { connect, fail, INIT, ok, rpc } from './mcp-helpers.js';

describe.skipIf(!testDatabaseUrl || !datasetAvailable)('MCP server over Streamable HTTP', () => {
  let h: Harness;
  let srv: { url: string; close(): Promise<void> };
  let dish: { id: string; restaurant_id: string; price_paise: number };

  beforeAll(async () => {
    h = await createHarness();
    srv = await h.listen();
    dish = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
  });
  afterAll(async () => {
    await srv.close();
    await h.close();
  });

  describe('protocol', () => {
    it.each(['legacy', 'auto'] as const)(
      'initializes and lists exactly the eight tools (%s negotiation)',
      async (mode) => {
        const client = await connect(srv.url, await evalToken(h), mode);
        try {
          expect(client.getProtocolEra()).toBe(mode === 'legacy' ? 'legacy' : 'modern');
          const { tools } = await client.listTools();
          expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
          for (const t of tools) {
            expect(t.description!.length).toBeGreaterThan(80);
            expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
            expect(t.outputSchema).toMatchObject({ type: 'object' });
            expect(t.annotations).toMatchObject({ openWorldHint: false });
          }
          const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
          expect(byName['place_order']!.annotations).toMatchObject({
            readOnlyHint: false,
            destructiveHint: true,
            idempotentHint: true,
          });
          expect(byName['search_restaurants']!.annotations!.readOnlyHint).toBe(true);
          expect(byName['preview_order']!.description).toMatch(/explicitly said yes/);
          // No tool accepts an identity argument.
          for (const t of tools) {
            expect(Object.keys(t.inputSchema.properties ?? {})).not.toContain('user_id');
          }
        } finally {
          await client.close();
        }
      },
    );

    it('negotiates each 2025-era protocol revision the SDK supports', async () => {
      const token = await evalToken(h);
      for (const v of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
        const r = await rpc(srv.url, INIT(v), { authorization: `Bearer ${token}` });
        expect(r.status).toBe(200);
        expect(r.text).toContain(`"protocolVersion":"${v}"`);
      }
      // An unknown version is answered with the server's latest 2025-era revision.
      const r = await rpc(srv.url, INIT('1999-01-01'), { authorization: `Bearer ${token}` });
      expect(r.text).toContain('"protocolVersion":"2025-11-25"');
    });

    it('answers malformed JSON-RPC, unknown tools, wrong media type and big bodies correctly', async () => {
      const auth = { authorization: `Bearer ${await evalToken(h)}` };
      const bad = await rpc(srv.url, '{"jsonrpc":"2.0","id":1,', auth);
      expect(bad.status).toBe(400);
      expect(JSON.parse(bad.text).error.code).toBe(-32700);
      const unknown = await rpc(
        srv.url,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'delete_everything', arguments: {} },
        }),
        { ...auth, 'mcp-protocol-version': '2025-06-18' },
      );
      expect(unknown.text).toContain('"code":-32602');
      expect(unknown.text).toContain('Tool delete_everything not found');
      const media = await rpc(srv.url, INIT(), { ...auth, 'content-type': 'text/plain' });
      expect(media.status).toBe(415);
      const big = await rpc(srv.url, 'x'.repeat(70_000), auth);
      expect(big.status).toBe(413);
      for (const method of ['GET', 'DELETE']) {
        const res = await fetch(`${srv.url}/mcp`, { method, headers: auth });
        expect(res.status, method).toBe(405);
      }
    });

    it('rejects invalid tool arguments before any handler runs', async () => {
      const client = await connect(srv.url, await evalToken(h));
      try {
        for (const [name, args] of [
          ['add_to_cart', { dish_id: 'D1' }],
          ['add_to_cart', { dish_id: dish.id, quantity: 21 }],
          ['add_to_cart', { dish_id: dish.id, quantity: -1 }],
          ['add_to_cart', { dish_id: dish.id, user_id: 'someone-else' }],
          ['get_menu', { restaurant_id: "R001' or 1=1" }],
          ['search_restaurants', { limit: 1000 }],
          ['search_restaurants', { exclude_allergens: Array.from({ length: 50 }, () => 'x') }],
          ['preview_order', { max_total_inr: -5 }],
          ['preview_order', { max_total_inr: 10.001 }],
          ['place_order', {}],
          ['cancel_order', { order_id: 'ord_x' }],
        ] as const) {
          const e = await fail(client, name, args);
          expect(
            ['SDK_VALIDATION', 'VALIDATION_ERROR'],
            `${name} ${JSON.stringify(args)}`,
          ).toContain(e.code);
        }
        expect((await ok(client, 'view_cart')).cart.lines).toEqual([]);
      } finally {
        await client.close();
      }
    });
  });

  describe('authentication', () => {
    it('rejects missing, invalid, expired, revoked and web-session tokens', async () => {
      const init = (t?: string) => rpc(srv.url, INIT(), t ? { authorization: `Bearer ${t}` } : {});
      const missing = await init();
      expect(missing.status).toBe(401);
      expect(missing.headers.get('www-authenticate')).toMatch(/^Bearer realm="twiggy-mcp"/);
      expect((await init(`tg_${'A'.repeat(43)}`)).status).toBe(401);
      expect((await init('not-a-token')).status).toBe(401);
      expect((await rpc(srv.url, INIT(), { authorization: `Basic ${btoa('a:b')}` })).status).toBe(
        401,
      );

      const expiring = await evalToken(h);
      h.clock.advance(61 * 24 * 3600_000);
      try {
        expect((await init(expiring)).status).toBe(401);
      } finally {
        h.clock.advance(-61 * 24 * 3600_000);
      }

      const revoked = await evalToken(h);
      expect((await init(revoked)).status).toBe(200);
      await call(h, 'POST', '/api/auth/logout', { token: revoked });
      expect((await init(revoked)).status).toBe(401);

      const reg = await call(h, 'POST', '/api/auth/register', {
        body: {
          email: 'mcp-web@example.com',
          password: 'correct horse battery',
          diet: 'veg',
          allergens: [],
          city: 'Pune',
        },
      });
      const session = /tg_session=([^;]+)/.exec(reg.headers.get('set-cookie')!)![1]!;
      const asSession = await init(session);
      expect(asSession.status).toBe(403);
      // A cookie alone never authenticates /mcp.
      expect((await rpc(srv.url, INIT(), { cookie: `tg_session=${session}` })).status).toBe(401);
      // A session can mint a scoped MCP token for an external client, and that works.
      const minted = await call(h, 'POST', '/api/auth/tokens', {
        headers: { cookie: `tg_session=${session}`, origin: 'http://localhost' },
        body: {},
      });
      expect((await init(minted.body.token)).status).toBe(200);
      expect(JSON.stringify(missing.text)).not.toMatch(/tg_/);
    });

    it('accepts Genie-scoped tokens (for the M4 internal client)', async () => {
      const t = await evalToken(h);
      const genie = await h.services.auth.issueToken(await userIdOf(h, t), 'genie');
      const client = await connect(srv.url, genie.token);
      try {
        expect((await ok(client, 'view_cart')).cart.cart_version).toBe(0);
      } finally {
        await client.close();
      }
    });

    it('allows non-browser clients (no Origin) and rejects foreign browser origins', async () => {
      const auth = { authorization: `Bearer ${await evalToken(h)}` };
      expect((await rpc(srv.url, INIT(), auth)).status).toBe(200);
      expect((await rpc(srv.url, INIT(), { ...auth, origin: 'http://localhost' })).status).toBe(
        200,
      );
      const evil = await rpc(srv.url, INIT(), { ...auth, origin: 'https://evil.example' });
      expect(evil.status).toBe(403);
    });
  });

  describe('isolation and concurrency', () => {
    it('serves concurrent clients as separate users, each seeing only its own cart', async () => {
      const tokens = await Promise.all(Array.from({ length: 8 }, () => evalToken(h)));
      const clients = await Promise.all(
        tokens.map((t, i) => connect(srv.url, t, i % 2 ? 'auto' : 'legacy')),
      );
      try {
        await Promise.all(
          clients.map((c, i) => ok(c, 'add_to_cart', { dish_id: dish.id, quantity: i + 1 })),
        );
        const carts = await Promise.all(clients.map((c) => ok(c, 'view_cart')));
        carts.forEach((v, i) => {
          expect(v.cart.lines).toHaveLength(1);
          expect(v.cart.lines[0].quantity).toBe(i + 1);
        });
      } finally {
        await Promise.all(clients.map((c) => c.close()));
      }
    });

    it("never exposes another user's order, cart or confirmation", async () => {
      const a = await connect(srv.url, await evalToken(h));
      const b = await connect(srv.url, await evalToken(h));
      try {
        await ok(a, 'add_to_cart', { dish_id: dish.id });
        const p = await ok(a, 'preview_order');
        expect((await fail(b, 'place_order', { confirmation_id: p.confirmation_id })).code).toBe(
          'CONFIRMATION_NOT_FOUND',
        );
        const placed = await ok(a, 'place_order', { confirmation_id: p.confirmation_id });
        const id = placed.order.order_id as string;
        expect((await fail(b, 'track_order', { order_id: id })).code).toBe('NOT_FOUND');
        expect((await fail(b, 'cancel_order', { order_id: id })).code).toBe('NOT_FOUND');
        expect((await fail(b, 'track_order')).code).toBe('NOT_FOUND');
        expect((await ok(b, 'view_cart')).cart.lines).toEqual([]);
        expect((await ok(a, 'track_order')).order_id).toBe(id);
      } finally {
        await Promise.all([a.close(), b.close()]);
      }
    });

    it('a client-side abort cancels the call without breaking the server or the session', async () => {
      const client = await connect(srv.url, await evalToken(h));
      try {
        const controller = new AbortController();
        const pending = client.callTool(
          { name: 'search_restaurants', arguments: {} },
          { signal: controller.signal },
        );
        controller.abort();
        await expect(pending).rejects.toThrow();
        expect((await ok(client, 'view_cart')).cart.lines).toEqual([]);
      } finally {
        await client.close();
      }
    });

    it('keeps working across an HTTP server restart (stateless transport, state in PostgreSQL)', async () => {
      const token = await evalToken(h);
      const before = await connect(srv.url, token);
      await ok(before, 'add_to_cart', { dish_id: dish.id, quantity: 2 });
      const p = await ok(before, 'preview_order');
      const placed = await ok(before, 'place_order', { confirmation_id: p.confirmation_id });
      await before.close();
      await srv.close();
      srv = await h.listen();
      const after = await connect(srv.url, token);
      try {
        expect((await ok(after, 'track_order')).order_id).toBe(placed.order.order_id);
        const replay = await ok(after, 'place_order', { confirmation_id: p.confirmation_id });
        expect(replay).toMatchObject({
          replayed: true,
          order: { order_id: placed.order.order_id },
        });
      } finally {
        await after.close();
      }
    });
  });

  describe('audit and secrecy', () => {
    it('audits each tool call without payloads, tokens or confirmation ids', async () => {
      const token = await evalToken(h);
      const uid = await userIdOf(h, token);
      const client = await connect(srv.url, token);
      let cnf: string;
      try {
        await ok(client, 'add_to_cart', { dish_id: dish.id });
        const p = await ok(client, 'preview_order');
        cnf = p.confirmation_id as string;
        await fail(client, 'place_order', { confirmation_id: `cnf_${'Z'.repeat(43)}` });
        await ok(client, 'place_order', { confirmation_id: cnf });
      } finally {
        await client.close();
      }
      await new Promise((r) => setTimeout(r, 200)); // audit writes are fire-and-forget
      const rows = await h.db.sql<
        {
          tool: string;
          ok: boolean;
          error_code: string | null;
          order_id: string | null;
          token_kind: string;
        }[]
      >`select tool, ok, error_code, order_id, token_kind::text from tool_audit where user_id = ${uid} order by id`;
      expect(rows.map((r) => [r.tool, r.ok, r.error_code])).toEqual([
        ['add_to_cart', true, null],
        ['preview_order', true, null],
        ['place_order', false, 'CONFIRMATION_NOT_FOUND'],
        ['place_order', true, null],
      ]);
      expect(rows[3]!.order_id).toMatch(/^ord_/);
      expect(rows.every((r) => r.token_kind === 'mcp')).toBe(true);
      const dump = JSON.stringify(await h.db.sql`select * from tool_audit where user_id = ${uid}`);
      const logs = h.logs.join('\n');
      for (const secret of [token, cnf]) {
        expect(dump).not.toContain(secret);
        expect(logs).not.toContain(secret);
      }
      expect(logs).toContain('"msg":"mcp tool call"');
    });

    it('internal failures return a generic error and never leak SQL or messages', async () => {
      const client = await connect(srv.url, await evalToken(h));
      await h.db.sql.unsafe(`
        create function test_fail_cart() returns trigger language plpgsql as $$
        begin raise exception 'secret internal detail'; end $$;
        create trigger test_fail_cart before insert on cart_items for each row execute function test_fail_cart();`);
      try {
        const r = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: dish.id } });
        expect(r.isError).toBe(true);
        const text = JSON.stringify(r.content);
        expect(text).toContain('INTERNAL_ERROR');
        expect(text).not.toMatch(/secret internal detail|cart_items|insert|select/i);
      } finally {
        await h.db.sql.unsafe(
          'drop trigger test_fail_cart on cart_items; drop function test_fail_cart();',
        );
        await client.close();
      }
    });
  });
});
