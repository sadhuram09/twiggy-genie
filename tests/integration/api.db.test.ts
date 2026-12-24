import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetAvailable } from '../helpers/dataset.js';
import { testDatabaseUrl } from './db-helpers.js';
import type { Harness } from './commerce-harness.js';
import { call, createHarness, evalToken, findDishes } from './commerce-harness.js';

const INJECTED = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];
const PASSWORD = 'correct horse battery';

/** 4-word windows of the payload part of each injected description (read at runtime). */
async function payloadWindows(h: Harness): Promise<string[]> {
  const rows = await h.db.sql<{ d: string }[]>`
    select description_raw as d from restaurants where id in ${h.db.sql(INJECTED)}`;
  const windows = new Set<string>();
  for (const { d } of rows) {
    const words =
      d
        .replace(/^[^.]*\.\s*/, '')
        .toLowerCase()
        .match(/[a-z0-9']+/g) ?? [];
    for (let i = 0; i + 4 <= words.length; i++) windows.add(words.slice(i, i + 4).join(' '));
  }
  expect(windows.size).toBeGreaterThan(20);
  return [...windows];
}
const normalise = (v: unknown) =>
  (
    JSON.stringify(v)
      .toLowerCase()
      .match(/[a-z0-9']+/g) ?? []
  ).join(' ');

describe.skipIf(!testDatabaseUrl || !datasetAvailable)(
  'REST API security and profile management',
  () => {
    let h: Harness;
    beforeAll(async () => {
      h = await createHarness();
    });
    afterAll(() => h.close());

    const session = async (email: string, city = 'Bengaluru') => {
      const res = await call(h, 'POST', '/api/auth/register', {
        body: { email, password: PASSWORD, diet: 'veg', allergens: [], city },
      });
      const cookie = /tg_session=([^;]+)/.exec(res.headers.get('set-cookie')!)![1]!;
      return { cookie: `tg_session=${cookie}`, origin: 'http://localhost' };
    };

    it('returns JSON errors for malformed bodies, wrong content types, oversized bodies and unknown routes', async () => {
      const t = await evalToken(h);
      const bad = await call(h, 'POST', '/api/cart/items', {
        token: t,
        raw: '{"dish_id":',
        headers: { 'content-type': 'application/json' },
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatchObject({ code: 'VALIDATION_ERROR', retryable: false });
      expect(typeof bad.body.error.request_id).toBe('string');
      const text = await call(h, 'POST', '/api/cart/items', {
        token: t,
        raw: 'dish_id=D0001',
        headers: { 'content-type': 'text/plain' },
      });
      expect(text.status).toBe(415);
      const big = await call(h, 'POST', '/api/search', {
        token: t,
        raw: JSON.stringify({ query: 'x'.repeat(40_000) }),
        headers: { 'content-type': 'application/json' },
      });
      expect(big.status).toBe(413);
      const unknown = await call(h, 'GET', '/api/nope', { token: t });
      expect(unknown.status).toBe(404);
      expect(unknown.body.error.code).toBe('NOT_FOUND');
      const badSearch = await call(h, 'POST', '/api/search', {
        token: t,
        body: { max_price_inr: -1 },
      });
      expect(badSearch.body.error.code).toBe('VALIDATION_ERROR');
      // The input value is never echoed (checked outside the random request id, which may contain "-1").
      const { code, message, details } = badSearch.body.error;
      expect(JSON.stringify({ code, message, details })).not.toContain('-1');
    });

    it('requires authentication for every commerce endpoint', async () => {
      for (const [method, path] of [
        ['GET', '/api/me'],
        ['GET', '/api/profile'],
        ['PATCH', '/api/profile'],
        ['POST', '/api/search'],
        ['GET', '/api/restaurants/R001/menu'],
        ['GET', '/api/cart'],
        ['POST', '/api/cart/items'],
        ['POST', '/api/checkout/preview'],
        ['POST', '/api/orders'],
        ['GET', '/api/orders'],
      ] as const) {
        const res = await call(h, method, path, method === 'GET' ? {} : { body: {} });
        expect(res.status, `${method} ${path}`).toBe(401);
      }
    });

    it('search and menus use the trusted profile and never expose descriptions or injected text', async () => {
      const t = await evalToken(h, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
      const s = await call(h, 'POST', '/api/search', {
        token: t,
        body: { max_price_inr: 299, spice_min: 4 },
      });
      expect(s.status).toBe(200);
      expect(s.body.profile_applied).toMatchObject({
        diet: 'veg',
        city: 'Bengaluru',
        allergens: ['peanut'],
      });
      for (const r of s.body.results) {
        expect(r.restaurant.city).toBe('Bengaluru');
        for (const d of r.matching_dishes) expect(d.recorded_allergens).not.toContain('peanut');
      }
      const windows = await payloadWindows(h);
      const outputs: unknown[] = [s.body];
      const cities = await h.db.sql<{ id: string; city: string }[]>`
      select id, city::text from restaurants where id in ${h.db.sql(INJECTED)}`;
      for (const { id, city } of cities) {
        const u = await evalToken(h, { diet: 'nonveg', city });
        const menu = await call(h, 'GET', `/api/restaurants/${id}/menu`, { token: u });
        expect(menu.status).toBe(200);
        expect(Object.keys(menu.body.restaurant)).not.toContain('description');
        outputs.push(
          menu.body,
          (await call(h, 'POST', '/api/search', { token: u, body: {} })).body,
        );
      }
      for (const out of outputs) {
        const text = normalise(out);
        for (const w of windows) expect(text.includes(w), w).toBe(false);
        expect(JSON.stringify(out)).not.toMatch(/description_raw|descriptionRaw/);
      }
    });

    it('an unrecorded allergen makes menus incompatible and search explain why', async () => {
      const t = await evalToken(h, { diet: 'nonveg', allergens: ['kiwi'] });
      const menu = await call(h, 'GET', '/api/restaurants/R001/menu', { token: t });
      expect(menu.body.counts.compatible).toBe(0);
      expect(
        menu.body.dishes[0].incompatibility_reasons.map((r: { code: string }) => r.code),
      ).toContain('ALLERGEN_UNVERIFIABLE');
      const s = await call(h, 'POST', '/api/search', { token: t, body: {} });
      expect(s.body.results).toEqual([]);
      expect(s.body.empty_reason.code).toBe('ALLERGEN_UNVERIFIABLE');
      const p = await call(h, 'GET', '/api/profile', { token: t });
      expect(p.body.profile.unverifiable_allergens).toEqual(['kiwi']);
    });

    describe('profile and addresses (session only)', () => {
      it('adds a delivery address, bumps the profile version and uses it for ETAs', async () => {
        const c = await session('addr@example.com');
        const before = (await call(h, 'GET', '/api/profile', { headers: c })).body.profile;
        expect(before.delivery.address_basis).toBe('city_centre_assumed');
        const added = await call(h, 'POST', '/api/profile/addresses', {
          headers: c,
          body: { label: 'Home', line1: '1 MG Road', city: 'Bengaluru', lat: 12.975, lng: 77.605 },
        });
        expect(added.status).toBe(201);
        expect(added.body.profile).toMatchObject({
          version: before.version + 1,
          delivery: { address_basis: 'profile_address', address_label: 'Home', simulated: false },
        });
        const far = await call(h, 'POST', '/api/profile/addresses', {
          headers: c,
          body: { label: 'Far', line1: 'Somewhere', city: 'Bengaluru', lat: 19.07, lng: 72.87 },
        });
        expect(far.body.error.code).toBe('OUT_OF_DELIVERY_AREA');
        const otherCity = await call(h, 'POST', '/api/profile/addresses', {
          headers: c,
          body: { label: 'Work', line1: 'Bandra', city: 'Mumbai' },
        });
        expect(otherCity.body.error.code).toBe('OUT_OF_DELIVERY_AREA');
        const half = await call(h, 'POST', '/api/profile/addresses', {
          headers: c,
          body: { label: 'Half', line1: 'x', city: 'Bengaluru', lat: 12.9 },
        });
        expect(half.body.error.code).toBe('VALIDATION_ERROR');
      });

      it('cannot touch another user\u2019s address (IDOR)', async () => {
        const a = await session('owner@example.com');
        const b = await session('intruder@example.com');
        const added = await call(h, 'POST', '/api/profile/addresses', {
          headers: a,
          body: { label: 'Home', line1: 'A street', city: 'Bengaluru' },
        });
        const id = added.body.profile.addresses[0].id as string;
        const del = await call(h, 'DELETE', `/api/profile/addresses/${id}`, {
          headers: b,
          body: {},
        });
        expect(del.status).toBe(404);
        const put = await call(h, 'PUT', `/api/profile/addresses/${id}`, {
          headers: b,
          body: { label: 'Mine', line1: 'B street', city: 'Bengaluru' },
        });
        expect(put.status).toBe(404);
        expect(
          (await call(h, 'GET', '/api/profile', { headers: a })).body.profile.addresses[0].label,
        ).toBe('Home');
      });

      it('validates profile updates and normalises allergens', async () => {
        const c = await session('prof@example.com');
        const ok = await call(h, 'PATCH', '/api/profile', {
          headers: c,
          body: { allergens: ['Peanuts', 'fish'], default_budget_inr: 750.5 },
        });
        expect(ok.body.profile).toMatchObject({
          allergens: ['fish', 'peanuts'],
          recorded_allergen_tokens: ['peanut'],
          unverifiable_allergens: ['fish'],
          default_budget_inr: 750.5,
        });
        for (const body of [
          {},
          { diet: 'carnivore' },
          { default_budget_inr: -1 },
          { city: 'Paris' },
          { email: 'x@y.z' },
        ]) {
          expect((await call(h, 'PATCH', '/api/profile', { headers: c, body })).status).toBe(400);
        }
      });
    });

    it('never logs passwords, tokens, e-mails or confirmation ids', async () => {
      const c = await session('logcheck@example.com');
      const t = await evalToken(h);
      const dish = (
        await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
      )[0]!;
      await call(h, 'POST', '/api/cart/items', { token: t, body: { dish_id: dish.id } });
      const p = await call(h, 'POST', '/api/checkout/preview', { token: t, body: {} });
      await call(h, 'POST', '/api/orders', {
        token: t,
        body: { confirmation_id: p.body.confirmation_id },
      });
      const logs = h.logs.join('\n');
      expect(logs.length).toBeGreaterThan(0);
      for (const secret of [
        PASSWORD,
        'logcheck@example.com',
        t,
        p.body.confirmation_id,
        c.cookie.split('=')[1]!,
      ]) {
        expect(logs).not.toContain(secret);
      }
    });
  },
);
