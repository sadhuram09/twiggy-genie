import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetAvailable } from '../helpers/dataset.js';
import { testDatabaseUrl } from './db-helpers.js';
import type { Harness } from './commerce-harness.js';
import { call, createHarness, evalToken, findDishes } from './commerce-harness.js';

describe.skipIf(!testDatabaseUrl || !datasetAvailable)('cart service (real PostgreSQL)', () => {
  let h: Harness;
  let vegA: { id: string; restaurant_id: string; price_paise: number }[];
  let vegB: { id: string; restaurant_id: string; price_paise: number }[];

  beforeAll(async () => {
    h = await createHarness();
    const open = await findDishes(h, {
      city: 'Bengaluru',
      vegType: 'veg',
      withoutAllergens: ['peanut'],
    });
    const restaurantA = open[0]!.restaurant_id;
    vegA = await findDishes(h, {
      city: 'Bengaluru',
      vegType: 'veg',
      restaurantId: restaurantA,
      withoutAllergens: ['peanut'],
    });
    vegB = await findDishes(h, {
      city: 'Bengaluru',
      vegType: 'veg',
      excludeRestaurant: restaurantA,
      withoutAllergens: ['peanut'],
    });
    expect(vegA.length).toBeGreaterThanOrEqual(3);
    expect(vegB.length).toBeGreaterThanOrEqual(1);
  });
  afterAll(() => h.close());

  const add = (token: string, body: Record<string, unknown>) =>
    call(h, 'POST', '/api/cart/items', { token, body });
  const view = async (token: string) => (await call(h, 'GET', '/api/cart', { token })).body.cart;

  it('adds, increments, sets, subtracts and removes, bumping the version each time', async () => {
    const t = await evalToken(h);
    const d = vegA[0]!.id;
    const r1 = await add(t, { dish_id: d });
    expect(r1.status).toBe(200);
    expect(r1.body.change).toEqual({
      action: 'added',
      dish_id: d,
      quantity: 1,
      replaced_dish_id: null,
    });
    expect(r1.body.cart).toMatchObject({ cart_version: 1, item_count: 1 });
    const r2 = await add(t, { dish_id: d, quantity: 2 });
    expect(r2.body.change).toMatchObject({ action: 'updated', quantity: 3 });
    const r3 = await call(h, 'PATCH', `/api/cart/items/${d}`, { token: t, body: { quantity: 5 } });
    expect(r3.body.change).toMatchObject({ action: 'updated', quantity: 5 });
    const r4 = await add(t, { dish_id: d, mode: 'subtract', quantity: 2 });
    expect(r4.body.change).toMatchObject({ action: 'updated', quantity: 3 });
    const r5 = await call(h, 'DELETE', `/api/cart/items/${d}`, { token: t });
    expect(r5.body.change).toMatchObject({ action: 'removed', quantity: 0 });
    expect(r5.body.cart).toMatchObject({
      cart_version: 5,
      item_count: 0,
      restaurant: null,
      lines: [],
    });
    // Exact money: subtotal is unit price × quantity in paise, shown in rupees.
    await add(t, { dish_id: d, quantity: 3 });
    const c = await view(t);
    expect(c.subtotal_inr * 100).toBe(vegA[0]!.price_paise * 3);
    expect(c.lines[0]).toMatchObject({ dish_id: d, quantity: 3, compatible: true, issues: [] });
  });

  it.each([
    ['quantity above 20', { quantity: 21, mode: 'set' }],
    ['negative quantity', { quantity: -1 }],
    ['fractional quantity', { quantity: 1.5 }],
    ['string quantity', { quantity: '2' }],
    ['unknown mode', { mode: 'multiply' }],
    ['unknown field', { price: 1 }],
  ])('rejects %s with VALIDATION_ERROR', async (_l, patch) => {
    const t = await evalToken(h);
    const res = await add(t, { dish_id: vegA[0]!.id, ...patch });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('enforces 20 per line and 50 per cart, leaving the cart unchanged', async () => {
    const t = await evalToken(h, { budget: null });
    await add(t, { dish_id: vegA[0]!.id, quantity: 15 });
    const before = await view(t);
    const over = await add(t, { dish_id: vegA[0]!.id, quantity: 10 });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('CART_LIMIT');
    expect(await view(t)).toEqual(before);
    await add(t, { dish_id: vegA[0]!.id, quantity: 5 });
    await add(t, { dish_id: vegA[1]!.id, quantity: 20 });
    const over50 = await add(t, { dish_id: vegA[2]!.id, quantity: 11 });
    expect(over50.body.error.code).toBe('CART_LIMIT');
    expect((await view(t)).item_count).toBe(40);
  });

  it('rejects unknown dishes, closed restaurants, other cities and unsafe dishes', async () => {
    const t = await evalToken(h, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const closed = await findDishes(h, { city: 'Bengaluru', vegType: 'veg', open: false });
    const mumbai = await findDishes(h, { city: 'Mumbai', vegType: 'veg' });
    const nonveg = await findDishes(h, { city: 'Bengaluru', vegType: 'nonveg' });
    const peanut = await findDishes(h, {
      city: 'Bengaluru',
      vegType: 'veg',
      withAllergen: 'peanut',
    });
    const cases: [string, string][] = [
      ['D9999', 'NOT_FOUND'],
      [closed[0]!.id, 'RESTAURANT_CLOSED'],
      [mumbai[0]!.id, 'OUT_OF_DELIVERY_AREA'],
      [nonveg[0]!.id, 'DIET_CONFLICT'],
      [peanut[0]!.id, 'ALLERGEN_CONFLICT'],
    ];
    for (const [dish, code] of cases) {
      const res = await add(t, { dish_id: dish });
      expect(res.body.error?.code, dish).toBe(code);
    }
    const allergen = await add(t, { dish_id: peanut[0]!.id });
    expect(allergen.body.error.details.violations[0]).toMatchObject({
      code: 'ALLERGEN_CONFLICT',
      allergen: 'peanut',
      source: 'recorded',
      status: 'confirmed_conflict',
    });
    expect((await view(t)).cart_version).toBe(0);
  });

  it('blocks every addition for an unverifiable (untracked) allergen, with an actionable reason', async () => {
    const t = await evalToken(h, { diet: 'nonveg', allergens: ['fish'], city: 'Bengaluru' });
    const res = await add(t, { dish_id: vegA[0]!.id });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('ALLERGEN_UNVERIFIABLE');
    expect(res.body.error.message).toMatch(/cannot be confirmed free of it/);
    expect(res.body.error.details.violations[0]).toMatchObject({
      allergen: 'fish',
      status: 'unverifiable',
    });
    const fishFry = await findDishes(h, { city: 'Bengaluru', vegType: 'nonveg' });
    const fish = fishFry.find((d) => /\bfish\b/i.test(d.name));
    if (fish)
      expect((await add(t, { dish_id: fish.id })).body.error.code).toBe('ALLERGEN_CONFLICT');
    expect((await view(t)).lines).toEqual([]);
  });

  it('never silently discards a cart from another restaurant; replace_cart is explicit', async () => {
    const t = await evalToken(h);
    await add(t, { dish_id: vegA[0]!.id, quantity: 2 });
    const before = await view(t);
    const conflict = await add(t, { dish_id: vegB[0]!.id });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('CART_RESTAURANT_CONFLICT');
    expect(conflict.body.error.details).toMatchObject({
      current_restaurant: { id: vegA[0]!.restaurant_id },
      requested_restaurant: { id: vegB[0]!.restaurant_id },
      items_in_cart: 2,
    });
    expect(await view(t)).toEqual(before);
    const replaced = await add(t, { dish_id: vegB[0]!.id, replace_cart: true });
    expect(replaced.status).toBe(200);
    expect(replaced.body.cart.restaurant.id).toBe(vegB[0]!.restaurant_id);
    expect(replaced.body.cart.lines.map((l: { dish_id: string }) => l.dish_id)).toEqual([
      vegB[0]!.id,
    ]);
  });

  it('replaces one dish with another atomically; a failed substitution keeps the original', async () => {
    const t = await evalToken(h, { allergens: ['peanut'] });
    await add(t, { dish_id: vegA[0]!.id, quantity: 2 });
    const swap = await add(t, { dish_id: vegA[1]!.id, replaces_dish_id: vegA[0]!.id });
    expect(swap.body.change).toEqual({
      action: 'replaced',
      dish_id: vegA[1]!.id,
      quantity: 2,
      replaced_dish_id: vegA[0]!.id,
    });
    expect(swap.body.cart.lines.map((l: { dish_id: string }) => l.dish_id)).toEqual([vegA[1]!.id]);
    const before = await view(t);
    const peanut = await findDishes(h, {
      city: 'Bengaluru',
      vegType: 'veg',
      withAllergen: 'peanut',
    });
    const nonveg = await findDishes(h, { city: 'Bengaluru', vegType: 'nonveg' });
    for (const bad of [peanut[0]!.id, nonveg[0]!.id, 'D9999']) {
      const res = await add(t, { dish_id: bad, replaces_dish_id: vegA[1]!.id });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await view(t)).toEqual(before);
    }
    const missing = await add(t, { dish_id: vegA[2]!.id, replaces_dish_id: vegA[0]!.id });
    expect(missing.body.error.code).toBe('NOT_FOUND');
    expect(await view(t)).toEqual(before);
  });

  it('serialises concurrent mutations: no lost updates, one version per change', async () => {
    const t = await evalToken(h, { budget: null });
    const results = await Promise.all(
      Array.from({ length: 12 }, () => add(t, { dish_id: vegA[0]!.id })),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const c = await view(t);
    expect(c.lines[0].quantity).toBe(12);
    expect(c.cart_version).toBe(12);
    const versions = results
      .map((r) => r.body.cart.cart_version)
      .sort((a: number, b: number) => a - b);
    expect(versions).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it('isolates carts per user', async () => {
    const a = await evalToken(h);
    const b = await evalToken(h);
    await add(a, { dish_id: vegA[0]!.id, quantity: 4 });
    expect((await view(b)).lines).toEqual([]);
    await call(h, 'DELETE', '/api/cart', { token: b });
    expect((await view(a)).lines[0].quantity).toBe(4);
  });

  it('revalidates against PostgreSQL, not the search cache (stale catalogue protection)', async () => {
    const t = await evalToken(h, { allergens: ['peanut'] });
    const dish = vegA[2]!;
    const menuBefore = await call(h, 'GET', `/api/restaurants/${dish.restaurant_id}/menu`, {
      token: t,
    });
    expect(menuBefore.body.dishes.find((d: { id: string }) => d.id === dish.id).compatible).toBe(
      true,
    );
    const [orig] = await h.db.sql<{ allergens: string[]; price_paise: number }[]>`
      select allergens, price_paise from dishes where id = ${dish.id}`;
    try {
      // The cached catalogue still says "no peanut" and the old price.
      await h.db
        .sql`update dishes set allergens = array_append(allergens, 'peanut') where id = ${dish.id}`;
      const res = await add(t, { dish_id: dish.id });
      expect(res.body.error.code).toBe('ALLERGEN_CONFLICT');
      await h.db
        .sql`update dishes set allergens = ${orig!.allergens}, price_paise = price_paise + 1000 where id = ${dish.id}`;
      const ok = await add(t, { dish_id: dish.id });
      expect(ok.body.cart.subtotal_inr * 100).toBe(orig!.price_paise + 1000);
      await h.db.sql`update restaurants set is_open = false where id = ${dish.restaurant_id}`;
      expect((await add(t, { dish_id: dish.id })).body.error.code).toBe('RESTAURANT_CLOSED');
      const c = await view(t);
      expect(c.lines[0].issues.map((i: { code: string }) => i.code)).toContain('RESTAURANT_CLOSED');
      expect(c.checkout_ready).toBe(false);
    } finally {
      await h.db
        .sql`update dishes set allergens = ${orig!.allergens}, price_paise = ${orig!.price_paise} where id = ${dish.id}`;
      await h.db.sql`update restaurants set is_open = true where id = ${dish.restaurant_id}`;
    }
  });

  it('revalidates an existing cart after a profile change (cart shows the conflict)', async () => {
    const reg = await call(h, 'POST', '/api/auth/register', {
      body: {
        email: 'eve@example.com',
        password: 'correct horse battery',
        diet: 'eggetarian',
        allergens: [],
        city: 'Bengaluru',
      },
    });
    const cookie = /tg_session=([^;]+)/.exec(reg.headers.get('set-cookie')!)![1]!;
    const headers = { cookie: `tg_session=${cookie}`, origin: 'http://localhost' };
    const egg = await findDishes(h, { city: 'Bengaluru', vegType: 'egg' });
    await call(h, 'POST', '/api/cart/items', { headers, body: { dish_id: egg[0]!.id } });
    const patched = await call(h, 'PATCH', '/api/profile', { headers, body: { diet: 'veg' } });
    expect(patched.status).toBe(200);
    expect(patched.body.profile.version).toBe(2);
    expect(patched.body.cart.checkout_ready).toBe(false);
    expect(patched.body.cart.lines[0].issues[0].code).toBe('DIET_CONFLICT');
    const preview = await call(h, 'POST', '/api/checkout/preview', { headers, body: {} });
    expect(preview.body.error.code).toBe('DIET_CONFLICT');
    // Removing the now-unsafe dish is always allowed.
    const removed = await call(h, 'DELETE', `/api/cart/items/${egg[0]!.id}`, { headers, body: {} });
    expect(removed.status).toBe(200);
  });
});
