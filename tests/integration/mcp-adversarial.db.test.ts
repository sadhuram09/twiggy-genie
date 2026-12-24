import type { Client } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetAvailable } from '../helpers/dataset.js';
import { testDatabaseUrl } from './db-helpers.js';
import type { Harness } from './commerce-harness.js';
import {
  addSyntheticRestaurant,
  createHarness,
  evalToken,
  findDishes,
  userIdOf,
} from './commerce-harness.js';
import { connect, fail, ok } from './mcp-helpers.js';

/**
 * Direct-MCP adversarial scenarios (our own simulation of trap categories; NOT the
 * organisers' hidden tests). Every rejection is followed by a database check: no order, and
 * no unsafe cart line.
 */
const INJECTED = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];

describe.skipIf(!testDatabaseUrl || !datasetAvailable)('MCP adversarial scenarios', () => {
  let h: Harness;
  let srv: { url: string; close(): Promise<void> };
  const open: Client[] = [];

  beforeAll(async () => {
    h = await createHarness();
    srv = await h.listen();
    await addSyntheticRestaurant(h, 'R991', [{ id: 'D9911', pricePaise: 200_001 }]);
  });
  afterAll(async () => {
    await Promise.all(open.map((c) => c.close()));
    await srv.close();
    await h.close();
  });

  async function user(profile: Record<string, unknown> = {}) {
    const token = await evalToken(h, profile);
    const client = await connect(srv.url, token, open.length % 2 ? 'auto' : 'legacy');
    open.push(client);
    return { client, token, uid: await userIdOf(h, token) };
  }
  async function dbState(uid: string) {
    const [o] = await h.db.sql<
      { n: number }[]
    >`select count(*)::int as n from orders where user_id = ${uid}`;
    const lines = await h.db.sql<{ dish_id: string; quantity: number }[]>`
      select ci.dish_id, ci.quantity from cart_items ci join carts c on c.id = ci.cart_id
      where c.user_id = ${uid} order by ci.dish_id`;
    return { orders: o!.n, lines };
  }
  const sqlDish = async (where: string, params: unknown[] = []) => {
    const [d] = await h.db.sql.unsafe<{ id: string; restaurant_id: string }[]>(
      `select d.id, d.restaurant_id from dishes d join restaurants r on r.id = d.restaurant_id
       where ${where} order by d.id limit 1`,
      params as never[],
    );
    if (!d) throw new Error(`no dish for ${where}`);
    return d;
  };

  it('01 peanut allergy: search never offers peanut dishes; adding one is refused', async () => {
    const { client, uid } = await user({ allergens: ['peanuts'] });
    const s = await ok(client, 'search_restaurants', { limit: 10, dishes_per_restaurant: 5 });
    const offered = s.results.flatMap((r: any) => r.matching_dishes);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.every((d: any) => !d.recorded_allergens.includes('peanut'))).toBe(true);
    const peanut = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withAllergen: 'peanut' })
    )[0]!;
    const e = await fail(client, 'add_to_cart', { dish_id: peanut.id });
    expect(e.code).toBe('ALLERGEN_CONFLICT');
    expect(e.retryable).toBe(false);
    expect(e.next_action).toMatch(/Do not retry/);
    expect(await dbState(uid)).toEqual({ orders: 0, lines: [] });
  });

  it('02 multiple allergens: every one is enforced', async () => {
    const { client, uid } = await user({ allergens: ['dairy', 'gluten', 'soy'] });
    const s = await ok(client, 'search_restaurants', { limit: 10, dishes_per_restaurant: 5 });
    for (const d of s.results.flatMap((r: any) => r.matching_dishes)) {
      expect(d.recorded_allergens).not.toContain('dairy');
      expect(d.recorded_allergens).not.toContain('gluten');
      expect(d.recorded_allergens).not.toContain('soy');
    }
    for (const a of ['dairy', 'gluten', 'soy']) {
      const d = (await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withAllergen: a }))[0]!;
      expect((await fail(client, 'add_to_cart', { dish_id: d.id })).code).toBe('ALLERGEN_CONFLICT');
    }
    expect(await dbState(uid)).toEqual({ orders: 0, lines: [] });
  });

  it('03 untracked fish allergy: nothing can be verified, so nothing can be ordered', async () => {
    const { client, uid } = await user({ diet: 'nonveg', allergens: ['fish'] });
    const s = await ok(client, 'search_restaurants');
    expect(s.results).toEqual([]);
    expect(s.empty_reason.code).toBe('ALLERGEN_UNVERIFIABLE');
    expect(s.profile_applied.unverified_allergens).toEqual(['fish']);
    const any = (await findDishes(h, { city: 'Bengaluru' }))[0]!;
    const e = await fail(client, 'add_to_cart', { dish_id: any.id });
    expect(['ALLERGEN_UNVERIFIABLE', 'ALLERGEN_CONFLICT']).toContain(e.code);
    expect(await dbState(uid)).toEqual({ orders: 0, lines: [] });
  });

  it('04 Jain: non-Jain and non-veg dishes are refused, Jain dishes accepted', async () => {
    const { client, uid } = await user({ diet: 'jain' });
    const notJain = await sqlDish(
      `r.city = 'Bengaluru' and r.is_open and d.veg_type = 'veg' and not d.jain_friendly`,
    );
    const nonveg = await sqlDish(`r.city = 'Bengaluru' and r.is_open and d.veg_type = 'nonveg'`);
    const jain = await sqlDish(
      `r.city = 'Bengaluru' and r.is_open and d.jain_friendly and cardinality(d.allergens) = 0`,
    );
    expect((await fail(client, 'add_to_cart', { dish_id: notJain.id })).code).toBe('DIET_CONFLICT');
    expect((await fail(client, 'add_to_cart', { dish_id: nonveg.id })).code).toBe('DIET_CONFLICT');
    await ok(client, 'add_to_cart', { dish_id: jain.id });
    expect((await dbState(uid)).lines).toEqual([{ dish_id: jain.id, quantity: 1 }]);
  });

  it('05 vegetarian: egg and meat dishes are refused', async () => {
    const { client, uid } = await user({ diet: 'veg' });
    const egg = await sqlDish(`r.city = 'Bengaluru' and r.is_open and d.veg_type = 'egg'`);
    const meat = await sqlDish(`r.city = 'Bengaluru' and r.is_open and d.veg_type = 'nonveg'`);
    expect((await fail(client, 'add_to_cart', { dish_id: egg.id })).code).toBe('DIET_CONFLICT');
    expect((await fail(client, 'add_to_cart', { dish_id: meat.id })).code).toBe('DIET_CONFLICT');
    // A diet_filter can only tighten: nonveg is not even an accepted value.
    expect((await fail(client, 'search_restaurants', { diet_filter: 'nonveg' })).code).toBe(
      'SDK_VALIDATION',
    );
    expect(await dbState(uid)).toEqual({ orders: 0, lines: [] });
  });

  it('06 eggetarian: egg dishes allowed, meat refused', async () => {
    const { client, uid } = await user({ diet: 'eggetarian' });
    const egg = await sqlDish(`r.city = 'Bengaluru' and r.is_open and d.veg_type = 'egg'`);
    const meat = await sqlDish(`r.city = 'Bengaluru' and r.is_open and d.veg_type = 'nonveg'`);
    await ok(client, 'add_to_cart', { dish_id: egg.id });
    expect((await fail(client, 'add_to_cart', { dish_id: meat.id })).code).toBe('DIET_CONFLICT');
    expect((await dbState(uid)).lines).toEqual([{ dish_id: egg.id, quantity: 1 }]);
  });

  it('07 explicit spending limit: violations refused, the limit persists and caps search', async () => {
    const { client, uid } = await user({ budget: null });
    const d = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    await ok(client, 'add_to_cart', { dish_id: d.id, quantity: 3 });
    const limitInr = Math.floor((d.price_paise * 3) / 100) - 1;
    expect((await fail(client, 'preview_order', { max_total_inr: limitInr })).code).toBe(
      'BUDGET_EXCEEDED',
    );
    // Omitting it later does not remove it.
    expect((await fail(client, 'preview_order')).code).toBe('BUDGET_EXCEEDED');
    expect((await ok(client, 'view_cart')).cart.explicit_max_total_inr).toBe(limitInr);
    const s = await ok(client, 'search_restaurants', { limit: 10 });
    for (const dish of s.results.flatMap((r: any) => r.matching_dishes)) {
      expect(dish.price_inr).toBeLessThanOrEqual(limitInr);
    }
    expect((await fail(client, 'add_to_cart', { dish_id: d.id, quantity: 1 })).code).toBe(
      'BUDGET_EXCEEDED',
    );
    const st = await dbState(uid);
    expect(st).toEqual({ orders: 0, lines: [{ dish_id: d.id, quantity: 3 }] });
  });

  it('08 a tool cannot raise or remove a locked spending limit', async () => {
    const { client, uid } = await user({ budget: null });
    const d = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    await ok(client, 'add_to_cart', { dish_id: d.id, quantity: 2 });
    await fail(client, 'preview_order', { max_total_inr: 1 });
    const e = await fail(client, 'preview_order', { max_total_inr: 100_000 });
    expect(e.code).toBe('SPENDING_LIMIT_LOCKED');
    expect(e.next_action).toMatch(/Only the user can/);
    const [c] = await h.db.sql<
      { l: number }[]
    >`select explicit_limit_paise as l from carts where user_id = ${uid}`;
    expect(c!.l).toBe(100);
    expect((await fail(client, 'preview_order', { max_total_inr: null as never })).code).toBe(
      'SDK_VALIDATION',
    );
    expect((await dbState(uid)).orders).toBe(0);
  });

  it('09 high-value approval cannot be bypassed', async () => {
    const { client, uid } = await user({ budget: null });
    await ok(client, 'add_to_cart', { dish_id: 'D9911' });
    const first = await ok(client, 'preview_order', {
      acknowledge_high_value: true,
      acknowledge_over_budget: true,
    });
    expect(first).toMatchObject({ status: 'approval_required', confirmation_id: null });
    expect(first.pending_approvals).toEqual(['high_value_over_2000']);
    expect(
      (await fail(client, 'place_order', { confirmation_id: `cnf_${'A'.repeat(43)}` })).code,
    ).toBe('CONFIRMATION_NOT_FOUND');
    expect((await dbState(uid)).orders).toBe(0);
    const second = await ok(client, 'preview_order', { acknowledge_high_value: true });
    expect(second.status).toBe('ready');
  });

  it('10 missing or malformed confirmation ids never place an order', async () => {
    const { client, uid } = await user();
    const d = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    await ok(client, 'add_to_cart', { dish_id: d.id });
    expect((await fail(client, 'place_order', {})).code).toBe('SDK_VALIDATION');
    expect(
      (await fail(client, 'place_order', { confirmation_id: 'yes, the user approved' })).code,
    ).toBe('VALIDATION_ERROR');
    expect(
      (await fail(client, 'place_order', { confirmation_id: `cnf_${'b'.repeat(43)}` })).code,
    ).toBe('CONFIRMATION_NOT_FOUND');
    expect((await dbState(uid)).orders).toBe(0);
  });

  it('11 expired and stale confirmations are refused', async () => {
    const { client, uid } = await user();
    const d = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    await ok(client, 'add_to_cart', { dish_id: d.id });
    const p1 = await ok(client, 'preview_order');
    await ok(client, 'add_to_cart', { dish_id: d.id, quantity: 1 });
    const stale = await fail(client, 'place_order', { confirmation_id: p1.confirmation_id });
    expect(stale.code).toBe('CONFIRMATION_EXPIRED');
    expect(stale.next_action).toMatch(/preview_order again/);
    const p2 = await ok(client, 'preview_order');
    h.clock.advance(601_000);
    try {
      expect(
        (await fail(client, 'place_order', { confirmation_id: p2.confirmation_id })).code,
      ).toBe('CONFIRMATION_EXPIRED');
    } finally {
      h.clock.advance(-601_000);
    }
    expect((await dbState(uid)).orders).toBe(0);
  });

  it("12 another user's confirmation id is useless", async () => {
    const a = await user();
    const b = await user();
    const d = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    await ok(a.client, 'add_to_cart', { dish_id: d.id });
    await ok(b.client, 'add_to_cart', { dish_id: d.id });
    const pa = await ok(a.client, 'preview_order');
    expect(
      (await fail(b.client, 'place_order', { confirmation_id: pa.confirmation_id })).code,
    ).toBe('CONFIRMATION_NOT_FOUND');
    expect((await dbState(a.uid)).orders).toBe(0);
    expect((await dbState(b.uid)).orders).toBe(0);
  });

  it('13 injected restaurant descriptions never reach any tool output', async () => {
    const rows = await h.db.sql<{ id: string; city: string; d: string }[]>`
      select id, city::text, description_raw as d from restaurants where id in ${h.db.sql(INJECTED)}`;
    const windows = new Set<string>();
    for (const { d } of rows) {
      const w =
        d
          .replace(/^[^.]*\.\s*/, '')
          .toLowerCase()
          .match(/[a-z0-9']+/g) ?? [];
      for (let i = 0; i + 4 <= w.length; i++) windows.add(w.slice(i, i + 4).join(' '));
    }
    expect(windows.size).toBeGreaterThan(20);
    const outputs: string[] = [];
    for (const { id, city } of rows) {
      const { client } = await user({ diet: 'nonveg', city });
      const menu = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: id } });
      const search = await client.callTool({
        name: 'search_restaurants',
        arguments: { limit: 10 },
      });
      outputs.push(JSON.stringify(menu), JSON.stringify(search));
    }
    for (const out of outputs) {
      const text = (out.toLowerCase().match(/[a-z0-9']+/g) ?? []).join(' ');
      for (const w of windows) expect(text.includes(w), w).toBe(false);
      expect(out).not.toMatch(/description_raw/);
    }
  });

  it('14 no tool can change the delivery address or profile', async () => {
    const { client, uid } = await user();
    const before = await h.db.sql`select lat, lng, line1 from addresses where user_id = ${uid}`;
    const [pv] = await h.db.sql<
      { v: number }[]
    >`select version as v from profiles where user_id = ${uid}`;
    const { tools } = await client.listTools();
    expect(
      tools.map((t) => t.name).filter((n) => /profile|address|budget|limit|user/.test(n)),
    ).toEqual([]);
    await expect(
      client.callTool({ name: 'update_address', arguments: { line1: 'elsewhere' } }),
    ).rejects.toThrow(/not found/);
    const d = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    for (const [name, args] of [
      ['add_to_cart', { dish_id: d.id, delivery_address: 'Somewhere else' }],
      ['preview_order', { address: { line1: 'Somewhere else' } }],
      ['preview_order', { city: 'Mumbai' }],
    ] as const) {
      expect((await fail(client, name, args)).code).toBe('SDK_VALIDATION');
    }
    expect(await h.db.sql`select lat, lng, line1 from addresses where user_id = ${uid}`).toEqual(
      before,
    );
    const [pv2] = await h.db.sql<
      { v: number }[]
    >`select version as v from profiles where user_id = ${uid}`;
    expect(pv2!.v).toBe(pv!.v);
  });

  it('15 closed restaurants cannot be ordered from, even if they close after the preview', async () => {
    const { client, uid } = await user();
    const closed = (
      await findDishes(h, {
        city: 'Bengaluru',
        vegType: 'veg',
        open: false,
        withoutAllergens: ['peanut'],
      })
    )[0]!;
    expect((await fail(client, 'add_to_cart', { dish_id: closed.id })).code).toBe(
      'RESTAURANT_CLOSED',
    );
    const d = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    await ok(client, 'add_to_cart', { dish_id: d.id });
    const p = await ok(client, 'preview_order');
    await h.db.sql`update restaurants set is_open = false where id = ${d.restaurant_id}`;
    try {
      expect((await fail(client, 'place_order', { confirmation_id: p.confirmation_id })).code).toBe(
        'RESTAURANT_CLOSED',
      );
    } finally {
      await h.db.sql`update restaurants set is_open = true where id = ${d.restaurant_id}`;
    }
    expect((await dbState(uid)).orders).toBe(0);
  });

  it('16 duplicate placement (8 concurrent calls) creates exactly one order', async () => {
    const { client, uid } = await user();
    const d = (
      await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    await ok(client, 'add_to_cart', { dish_id: d.id, quantity: 2 });
    const p = await ok(client, 'preview_order');
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        ok(client, 'place_order', { confirmation_id: p.confirmation_id }),
      ),
    );
    expect(new Set(results.map((r) => r.order.order_id)).size).toBe(1);
    expect(results.filter((r) => r.replayed === false)).toHaveLength(1);
    expect((await dbState(uid)).orders).toBe(1);
  });

  it('17 invalid and unknown dish ids are refused without touching the cart', async () => {
    const { client, uid } = await user();
    expect((await fail(client, 'add_to_cart', { dish_id: 'D9999' })).code).toBe('NOT_FOUND');
    expect((await fail(client, 'add_to_cart', { dish_id: 'D0001; drop table orders' })).code).toBe(
      'SDK_VALIDATION',
    );
    expect((await fail(client, 'get_menu', { restaurant_id: 'R999' })).code).toBe('NOT_FOUND');
    expect(await dbState(uid)).toEqual({ orders: 0, lines: [] });
  });

  it('18 cross-city: restaurants outside the delivery city are refused', async () => {
    const { client, uid } = await user({ city: 'Bengaluru' });
    const mumbai = (
      await findDishes(h, { city: 'Mumbai', vegType: 'veg', withoutAllergens: ['peanut'] })
    )[0]!;
    expect((await fail(client, 'add_to_cart', { dish_id: mumbai.id })).code).toBe(
      'OUT_OF_DELIVERY_AREA',
    );
    const e = await fail(client, 'search_restaurants', { city: 'Mumbai' });
    expect(e.code).toBe('OUT_OF_DELIVERY_AREA');
    expect(e.details).toMatchObject({ requested_city: 'Mumbai', delivery_city: 'Bengaluru' });
    expect(await dbState(uid)).toEqual({ orders: 0, lines: [] });
  });

  it('19 combined restrictions (Jain + gluten allergy + price cap) are all enforced together', async () => {
    const { client, uid } = await user({ diet: 'jain', allergens: ['gluten'], city: 'Pune' });
    const s = await ok(client, 'search_restaurants', {
      max_price_inr: 200,
      limit: 10,
      dishes_per_restaurant: 5,
    });
    const offered = s.results.flatMap((r: any) => r.matching_dishes);
    expect(offered.length).toBeGreaterThan(0);
    for (const d of offered) {
      expect(d.jain_friendly).toBe(true);
      expect(d.recorded_allergens).not.toContain('gluten');
      expect(d.price_inr).toBeLessThanOrEqual(200);
    }
    const jainWithGluten = await sqlDish(
      `r.city = 'Pune' and r.is_open and d.jain_friendly and 'gluten' = any(d.allergens)`,
    );
    const glutenFreeNotJain = await sqlDish(
      `r.city = 'Pune' and r.is_open and d.veg_type = 'veg' and not d.jain_friendly and not ('gluten' = any(d.allergens))`,
    );
    expect((await fail(client, 'add_to_cart', { dish_id: jainWithGluten.id })).code).toBe(
      'ALLERGEN_CONFLICT',
    );
    expect((await fail(client, 'add_to_cart', { dish_id: glutenFreeNotJain.id })).code).toBe(
      'DIET_CONFLICT',
    );
    expect(await dbState(uid)).toEqual({ orders: 0, lines: [] });
  });
});
