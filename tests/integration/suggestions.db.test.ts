import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetAvailable } from '../helpers/dataset.js';
import type { Harness } from './commerce-harness.js';
import { call, createHarness, findDishes } from './commerce-harness.js';
import { testDatabaseUrl } from './db-helpers.js';

interface Suggested {
  dish: { id: string; price_inr: number; recorded_allergens: string[]; veg_type: string };
  restaurant: { cuisine: string; is_open: boolean; listed_hours: string; city: string };
  reason: string;
}

describe.skipIf(!testDatabaseUrl || !datasetAvailable)(
  'M7A suggestions: order-history memory and time of day',
  () => {
    let h: Harness;
    beforeAll(async () => {
      h = await createHarness();
    });
    afterAll(() => h.close());

    type Who = Record<string, string>;
    let n = 0;
    /** A signed-in app user (profile changes need a web session, not an API token). */
    const session = async (budget: number): Promise<Who> => {
      const email = `m7-${Date.now()}-${n++}@example.com`;
      const res = await call(h, 'POST', '/api/auth/register', {
        body: {
          email,
          password: 'm7-suggestions-pass-1',
          diet: 'veg',
          allergens: [],
          city: 'Bengaluru',
        },
      });
      expect(res.status).toBe(201);
      const cookie = /tg_session=([^;]+)/.exec(res.headers.get('set-cookie')!)![1]!;
      const who = { cookie: `tg_session=${cookie}`, origin: 'http://localhost' };
      await call(h, 'PATCH', '/api/profile', {
        headers: who,
        body: { default_budget_inr: budget },
      });
      return who;
    };

    /** Places and fully delivers one order of `dishId` (simulated clock moved past delivery). */
    const deliver = async (t: Who, dishId: string, quantity = 1) => {
      await call(h, 'DELETE', '/api/cart', { headers: t });
      const add = await call(h, 'POST', '/api/cart/items', {
        headers: t,
        body: { dish_id: dishId, quantity },
      });
      expect(add.status).toBe(200);
      const p = await call(h, 'POST', '/api/checkout/preview', { headers: t, body: {} });
      const o = await call(h, 'POST', '/api/orders', {
        headers: t,
        body: { confirmation_id: p.body.confirmation_id },
      });
      expect(o.status).toBe(201);
      h.clock.advance(3 * 3600_000); // well past the simulated delivery
      const tr = await call(h, 'GET', `/api/orders/${o.body.order.order_id}/track`, { headers: t });
      expect(tr.body.status).toBe('DELIVERED');
    };
    const suggestions = async (t: Who) => {
      const r = await call(h, 'GET', '/api/suggestions', { headers: t });
      expect(r.status).toBe(200);
      return r.body as {
        time: { slot: string; cuisines: string[]; dishes: Suggested[]; timezone: string };
        history: {
          enabled: boolean;
          delivered_orders: number;
          top_dishes: { dish_id: string; times: number }[];
          suggestions: Suggested[];
          excluded: number;
          spice: unknown;
        };
      };
    };

    it('remembers only the user’s own delivered orders and revalidates every pick', async () => {
      const [dairyDish] = await findDishes(h, {
        city: 'Bengaluru',
        vegType: 'veg',
        withAllergen: 'dairy',
      });
      const a = await session(2000);
      const b = await session(2000);
      await deliver(a, dairyDish!.id);
      await deliver(a, dairyDish!.id, 2);

      const mine = await suggestions(a);
      expect(mine.history).toMatchObject({ enabled: true, delivered_orders: 2 });
      expect(mine.history.top_dishes[0]).toMatchObject({ dish_id: dairyDish!.id, times: 2 });
      const repeat = mine.history.suggestions.find((s) => s.dish.id === dairyDish!.id);
      expect(repeat?.reason).toMatch(/You ordered this 2 times before/);

      // Another user never sees it.
      const theirs = await suggestions(b);
      expect(theirs.history).toMatchObject({
        delivered_orders: 0,
        suggestions: [],
        top_dishes: [],
      });

      // A new allergy removes the old favourite; nothing suggested contains it.
      await call(h, 'PATCH', '/api/profile', { headers: a, body: { allergens: ['dairy'] } });
      const after = await suggestions(a);
      expect(after.history.suggestions.map((s) => s.dish.id)).not.toContain(dairyDish!.id);
      expect(after.history.excluded).toBeGreaterThanOrEqual(1);
      for (const s of after.history.suggestions) {
        expect(s.dish.recorded_allergens).not.toContain('dairy');
        expect(s.restaurant).toMatchObject({ city: 'Bengaluru', is_open: true });
      }

      // A budget below the dish price leaves it out too.
      await call(h, 'PATCH', '/api/profile', {
        headers: a,
        body: { allergens: [], default_budget_inr: Math.max(1, dairyDish!.price_paise / 100 - 1) },
      });
      const cheap = await suggestions(a);
      expect(cheap.history.suggestions.map((s) => s.dish.id)).not.toContain(dairyDish!.id);
      for (const s of cheap.history.suggestions)
        expect(s.dish.price_inr).toBeLessThan(dairyDish!.price_paise / 100);

      // The user can switch history-based suggestions off.
      const off = await call(h, 'PATCH', '/api/profile', {
        headers: a,
        body: { use_order_history: false },
      });
      expect(off.body.profile.use_order_history).toBe(false);
      expect((await suggestions(a)).history).toMatchObject({
        enabled: false,
        delivered_orders: 0,
        suggestions: [],
      });
    });

    it('requires authentication', async () => {
      expect((await call(h, 'GET', '/api/suggestions')).status).toBe(401);
    });

    it('suggests by local meal time, within budget, honouring listed hours', async () => {
      const t = await session(300);
      const cases: [string, string, string[]][] = [
        ['2026-12-25T05:00:00Z', 'breakfast', ['South Indian', 'Healthy']], // 10:30 IST
        ['2026-12-25T07:00:00Z', 'lunch', ['North Indian', 'South Indian', 'Biryani']], // 12:30
        ['2026-12-25T12:00:00Z', 'snacks', ['Street Food', 'Desserts']], // 17:30
        ['2026-12-25T15:00:00Z', 'dinner', ['North Indian', 'Biryani', 'Chinese', 'Seafood']],
      ];
      for (const [iso, slot, cuisines] of cases) {
        h.clock.set(new Date(iso));
        const s = await suggestions(t);
        expect(s.time).toMatchObject({ slot, timezone: 'Asia/Kolkata', cuisines });
        expect(s.time.dishes.length).toBeGreaterThan(0);
        for (const d of s.time.dishes) {
          expect(cuisines).toContain(d.restaurant.cuisine);
          expect(d.restaurant.is_open).toBe(true);
          expect(d.dish.price_inr).toBeLessThanOrEqual(300);
          expect(['veg', 'jain']).toContain(d.dish.veg_type);
        }
      }
      // 07:30 IST: breakfast time, but no restaurant lists hours that early: say so, invent nothing.
      h.clock.set(new Date('2026-12-25T02:00:00Z'));
      const early = await suggestions(t);
      expect(early.time).toMatchObject({ slot: 'breakfast', dishes: [] });
      expect((early.time as unknown as { note: string }).note).toMatch(
        /earliest listed opening is 10:00/,
      );
      // 23:30 IST: only restaurants whose listed hours cover the time.
      h.clock.set(new Date('2026-12-25T18:00:00Z'));
      const late = await suggestions(t);
      expect(late.time.slot).toBe('late_night');
      for (const d of late.time.dishes) expect(d.restaurant.listed_hours).toBe('18:00-02:00');
    });
  },
);
