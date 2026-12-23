import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetAvailable } from '../helpers/dataset.js';
import { testDatabaseUrl } from './db-helpers.js';
import type { Harness } from './commerce-harness.js';
import {
  addSyntheticRestaurant,
  call,
  createHarness,
  evalToken,
  findDishes,
  userIdOf,
} from './commerce-harness.js';

describe.skipIf(!testDatabaseUrl || !datasetAvailable)(
  'checkout: preview, approvals, confirmation and placement',
  () => {
    let h: Harness;
    let cheap: { id: string; restaurant_id: string; price_paise: number }[];

    beforeAll(async () => {
      h = await createHarness();
      // Exact money boundaries need paise-level prices; the dataset only has whole rupees.
      await addSyntheticRestaurant(h, 'R990', [
        { id: 'D9901', pricePaise: 199_999 },
        { id: 'D9902', pricePaise: 200_000 },
        { id: 'D9903', pricePaise: 200_001 },
        { id: 'D9904', pricePaise: 10_000 },
      ]);
      const anyVeg = await findDishes(h, {
        city: 'Bengaluru',
        vegType: 'veg',
        withoutAllergens: ['peanut'],
      });
      cheap = await findDishes(h, {
        city: 'Bengaluru',
        vegType: 'veg',
        restaurantId: anyVeg[0]!.restaurant_id,
        withoutAllergens: ['peanut'],
      });
    });
    afterAll(() => h.close());

    const add = (t: string, dish: string, quantity = 1) =>
      call(h, 'POST', '/api/cart/items', {
        token: t,
        body: { dish_id: dish, quantity, mode: 'set' },
      });
    const preview = (t: string, body: Record<string, unknown> = {}) =>
      call(h, 'POST', '/api/checkout/preview', { token: t, body });
    const place = (t: string, confirmation_id: string) =>
      call(h, 'POST', '/api/orders', { token: t, body: { confirmation_id } });
    const count = async (table: 'orders' | 'confirmations', userId: string, where = 'true') => {
      const [r] = await h.db.sql.unsafe<{ n: number }[]>(
        `select count(*)::int as n from ${table} where user_id = $1 and ${where}`,
        [userId],
      );
      return r!.n;
    };

    it('previews a safe cart, places it once, and replays idempotently', async () => {
      const t = await evalToken(h);
      const uid = await userIdOf(h, t);
      await add(t, cheap[0]!.id, 1);
      const p = await preview(t);
      expect(p.status).toBe(200);
      expect(p.body).toMatchObject({
        status: 'ready',
        delivery_fee_inr: 0,
        taxes_inr: 0,
        human_confirmation_required: true,
        required_approvals: [],
        delivery: { address_basis: 'city_centre_assumed', simulated_address: true },
      });
      expect(p.body.confirmation_id).toMatch(/^cnf_[A-Za-z0-9_-]{43}$/);
      expect(Date.parse(p.body.expires_at) - h.clock.now().getTime()).toBe(600_000);
      expect(p.body.total_inr * 100).toBe(cheap[0]!.price_paise);
      expect(JSON.stringify(p.body)).not.toMatch(/description/i);

      const placed = await place(t, p.body.confirmation_id);
      expect(placed.status).toBe(201);
      expect(placed.body).toMatchObject({ replayed: false, cart_cleared: true });
      expect(placed.body.order).toMatchObject({
        status: 'PLACED',
        total_inr: p.body.total_inr,
        simulated: true,
      });
      expect(placed.body.order.order_id).toMatch(/^ord_[A-Za-z0-9_-]{22}$/);
      expect((await call(h, 'GET', '/api/cart', { token: t })).body.cart.lines).toEqual([]);

      const again = await place(t, p.body.confirmation_id);
      expect(again.status).toBe(200);
      expect(again.body.replayed).toBe(true);
      expect(again.body.order.order_id).toBe(placed.body.order.order_id);
      expect(await count('orders', uid)).toBe(1);
      // Neither the confirmation id nor the token appears in logs.
      expect(h.logs.join('\n')).not.toContain(p.body.confirmation_id);
      expect(h.logs.join('\n')).not.toContain(t);
    });

    describe('high-value approval boundaries (separate from budget)', () => {
      it.each([
        ['₹1,999.99', 'D9901', []],
        ['₹2,000.00', 'D9902', []],
        ['₹2,000.01', 'D9903', ['high_value_over_2000']],
      ])('%s with no default budget needs %j', async (_l, dish, approvals) => {
        const t = await evalToken(h, { budget: null });
        await add(t, dish);
        const p = await preview(t);
        expect(p.body.required_approvals.map((a: { code: string }) => a.code)).toEqual(approvals);
        expect(p.body.status).toBe(approvals.length === 0 ? 'ready' : 'approval_required');
        if (approvals.length > 0) expect(p.body.confirmation_id).toBeNull();
      });

      it('an acknowledgement on the first call cannot skip the challenge', async () => {
        const t = await evalToken(h, { budget: null });
        const uid = await userIdOf(h, t);
        await add(t, 'D9903');
        const first = await preview(t, {
          acknowledge_high_value: true,
          acknowledge_over_budget: true,
        });
        expect(first.body.status).toBe('approval_required');
        expect(first.body.pending_approvals).toEqual(['high_value_over_2000']);
        expect(await count('confirmations', uid)).toBe(0);
        const second = await preview(t, { acknowledge_high_value: true });
        expect(second.body.status).toBe('ready');
        expect(second.body.required_approvals).toEqual([
          expect.objectContaining({ code: 'high_value_over_2000', acknowledged: true }),
        ]);
        const placed = await place(t, second.body.confirmation_id);
        expect(placed.status).toBe(201);
        const [o] = await h.db.sql<
          { approvals: string[] }[]
        >`select approvals from orders where user_id = ${uid}`;
        expect(o!.approvals).toEqual(['high_value_over_2000']);
      });

      it('an order needing both approvals needs both acknowledgements, each against its challenge', async () => {
        const t = await evalToken(h, { budget: 500 });
        await add(t, 'D9903');
        const p1 = await preview(t);
        expect(p1.body.pending_approvals).toEqual(['over_default_budget', 'high_value_over_2000']);
        const p2 = await preview(t, { acknowledge_high_value: true });
        expect(p2.body.status).toBe('approval_required');
        expect(p2.body.pending_approvals).toEqual(['over_default_budget']);
        const p3 = await preview(t, { acknowledge_over_budget: true });
        expect(p3.body.pending_approvals).toEqual(['high_value_over_2000']);
        const p4 = await preview(t, {
          acknowledge_over_budget: true,
          acknowledge_high_value: true,
        });
        expect(p4.body.status).toBe('ready');
        expect((await place(t, p4.body.confirmation_id)).status).toBe(201);
      });

      it('over-budget only (₹1,999.99 against a ₹500 budget) needs only the budget approval', async () => {
        const t = await evalToken(h, { budget: 500 });
        await add(t, 'D9901');
        const p = await preview(t);
        expect(p.body.pending_approvals).toEqual(['over_default_budget']);
        expect(p.body.budget).toMatchObject({
          default_budget_inr: 500,
          within_default_budget: false,
        });
      });

      it('a cart change invalidates an issued challenge', async () => {
        const t = await evalToken(h, { budget: null });
        await add(t, 'D9903');
        await preview(t);
        await add(t, 'D9904', 1);
        const p = await preview(t, { acknowledge_high_value: true });
        expect(p.body.status).toBe('approval_required');
        const [r] = await h.db.sql<{ n: number }[]>`
        select count(*)::int as n from approval_challenges where user_id = ${await userIdOf(h, t)} and status = 'invalidated'`;
        expect(r!.n).toBe(1);
      });

      it('diet and allergen problems never become approval challenges', async () => {
        const t = await evalToken(h, { diet: 'veg', allergens: ['peanut'] });
        const uid = await userIdOf(h, t);
        await add(t, cheap[0]!.id);
        await h.db
          .sql`update dishes set allergens = array_append(allergens, 'peanut') where id = ${cheap[0]!.id}`;
        try {
          const p = await preview(t, {
            acknowledge_over_budget: true,
            acknowledge_high_value: true,
          });
          expect(p.body.error.code).toBe('ALLERGEN_CONFLICT');
          const [r] = await h.db.sql<
            { n: number }[]
          >`select count(*)::int as n from approval_challenges where user_id = ${uid}`;
          expect(r!.n).toBe(0);
        } finally {
          await h.db
            .sql`update dishes set allergens = array_remove(allergens, 'peanut') where id = ${cheap[0]!.id}`;
        }
      });
    });

    describe('confirmation ids', () => {
      it('rejects missing, malformed, unknown and other users\u2019 confirmation ids', async () => {
        const a = await evalToken(h);
        const b = await evalToken(h);
        await add(a, cheap[0]!.id);
        const pa = await preview(a);
        expect((await call(h, 'POST', '/api/orders', { token: b, body: {} })).body.error.code).toBe(
          'VALIDATION_ERROR',
        );
        expect((await place(b, 'cnf_short')).body.error.code).toBe('VALIDATION_ERROR');
        expect((await place(b, `cnf_${'x'.repeat(43)}`)).body.error.code).toBe(
          'CONFIRMATION_NOT_FOUND',
        );
        const stolen = await place(b, pa.body.confirmation_id);
        expect(stolen.status).toBe(404);
        expect(stolen.body.error.code).toBe('CONFIRMATION_NOT_FOUND');
        expect(await count('orders', await userIdOf(h, b))).toBe(0);
        expect((await place(a, pa.body.confirmation_id)).status).toBe(201);
      });

      it('expired and superseded confirmations fail', async () => {
        const t = await evalToken(h);
        await add(t, cheap[0]!.id);
        const p1 = await preview(t);
        const p2 = await preview(t);
        const superseded = await place(t, p1.body.confirmation_id);
        expect(superseded.status).toBe(410);
        expect(superseded.body.error).toMatchObject({
          code: 'CONFIRMATION_EXPIRED',
          details: { reason: 'superseded' },
        });
        h.clock.advance(601_000);
        try {
          const expired = await place(t, p2.body.confirmation_id);
          expect(expired.body.error).toMatchObject({
            code: 'CONFIRMATION_EXPIRED',
            details: { reason: 'expired' },
          });
        } finally {
          h.clock.advance(-601_000);
        }
        expect(await count('orders', await userIdOf(h, t))).toBe(0);
      });

      it('concurrent previews leave exactly one live confirmation', async () => {
        const t = await evalToken(h);
        const uid = await userIdOf(h, t);
        await add(t, cheap[0]!.id);
        const all = await Promise.all(Array.from({ length: 6 }, () => preview(t)));
        expect(all.every((r) => r.body.status === 'ready')).toBe(true);
        expect(await count('confirmations', uid, "status = 'issued'")).toBe(1);
        const results = await Promise.all(all.map((r) => place(t, r.body.confirmation_id)));
        expect(results.filter((r) => r.status === 201)).toHaveLength(1);
        expect(await count('orders', uid)).toBe(1);
      });
    });

    describe('staleness: anything that changed after the preview blocks placement', () => {
      const setup = async (overrides: Record<string, unknown> = {}) => {
        const t = await evalToken(h, overrides);
        const uid = await userIdOf(h, t);
        await add(t, cheap[1]!.id, 2);
        const p = await preview(t);
        expect(p.body.status).toBe('ready');
        return { t, uid, cnf: p.body.confirmation_id as string };
      };
      const expectNoOrder = async (uid: string) => {
        expect(await count('orders', uid)).toBe(0);
        expect(await count('confirmations', uid, "status = 'issued'")).toBe(1);
      };
      const dish = () => cheap[1]!;

      it('cart changed', async () => {
        const { t, uid, cnf } = await setup();
        await add(t, cheap[1]!.id, 3);
        // The edit superseded the confirmation, which is the stronger guarantee.
        expect((await place(t, cnf)).body.error.code).toBe('CONFIRMATION_EXPIRED');
        expect(await count('orders', uid)).toBe(0);
      });

      it('cart version changed behind the service (defence in depth)', async () => {
        const { t, uid, cnf } = await setup();
        await h.db.sql`update carts set version = version + 1 where user_id = ${uid}`;
        const res = await place(t, cnf);
        expect(res.body.error).toMatchObject({
          code: 'PREVIEW_STALE',
          details: { reason: 'cart_changed' },
        });
        await expectNoOrder(uid);
      });

      it('profile changed', async () => {
        const { t, uid, cnf } = await setup();
        await h.db.sql`update profiles set version = version + 1 where user_id = ${uid}`;
        expect((await place(t, cnf)).body.error.details.reason).toBe('profile_changed');
        await expectNoOrder(uid);
        // Through the real profile service the confirmation is superseded outright.
        await h.services.profiles.updateProfile(uid, { allergens: ['soy'] });
        expect((await place(t, cnf)).body.error.code).toBe('CONFIRMATION_EXPIRED');
      });

      it('address changed', async () => {
        const { t, uid, cnf } = await setup();
        await h.db.sql`update addresses set lat = lat + 0.01 where user_id = ${uid}`;
        expect((await place(t, cnf)).body.error.details.reason).toBe('address_changed');
        await expectNoOrder(uid);
      });

      it('price changed', async () => {
        const { t, uid, cnf } = await setup();
        await h.db.sql`update dishes set price_paise = price_paise + 100 where id = ${dish().id}`;
        try {
          const res = await place(t, cnf);
          expect(res.body.error).toMatchObject({
            code: 'PREVIEW_STALE',
            details: { reason: 'price_changed' },
          });
          await expectNoOrder(uid);
        } finally {
          await h.db.sql`update dishes set price_paise = price_paise - 100 where id = ${dish().id}`;
        }
      });

      it('restaurant closed after the preview', async () => {
        const { t, uid, cnf } = await setup();
        await h.db.sql`update restaurants set is_open = false where id = ${dish().restaurant_id}`;
        try {
          expect((await place(t, cnf)).body.error.code).toBe('RESTAURANT_CLOSED');
          await expectNoOrder(uid);
        } finally {
          await h.db.sql`update restaurants set is_open = true where id = ${dish().restaurant_id}`;
        }
      });

      it('dietary or allergen metadata changed after the preview', async () => {
        const { t, uid, cnf } = await setup({ allergens: ['soy'] });
        await h.db.sql`update dishes set veg_type = 'nonveg' where id = ${dish().id}`;
        try {
          expect((await place(t, cnf)).body.error.code).toBe('DIET_CONFLICT');
        } finally {
          await h.db.sql`update dishes set veg_type = 'veg' where id = ${dish().id}`;
        }
        const [orig] = await h.db.sql<
          { allergens: string[] }[]
        >`select allergens from dishes where id = ${dish().id}`;
        await h.db
          .sql`update dishes set allergens = array_append(allergens, 'soy') where id = ${dish().id}`;
        try {
          expect((await place(t, cnf)).body.error.code).toBe('ALLERGEN_CONFLICT');
          await expectNoOrder(uid);
        } finally {
          await h.db.sql`update dishes set allergens = ${orig!.allergens} where id = ${dish().id}`;
        }
        expect((await place(t, cnf)).status).toBe(201);
      });
    });

    describe('atomicity and idempotency', () => {
      it('simultaneous placements with one confirmation create exactly one order', async () => {
        const t = await evalToken(h);
        const uid = await userIdOf(h, t);
        await add(t, cheap[0]!.id, 2);
        const p = await preview(t);
        const results = await Promise.all(
          Array.from({ length: 8 }, () => place(t, p.body.confirmation_id)),
        );
        expect(results.map((r) => r.status).sort()).toEqual([
          200, 200, 200, 200, 200, 200, 200, 201,
        ]);
        expect(new Set(results.map((r) => r.body.order.order_id)).size).toBe(1);
        expect(results.filter((r) => r.body.replayed === false)).toHaveLength(1);
        expect(await count('orders', uid)).toBe(1);
        const [ev] = await h.db.sql<{ n: number }[]>`
        select count(*)::int as n from order_status_events e join orders o on o.id = e.order_id where o.user_id = ${uid}`;
        expect(ev!.n).toBe(1);
      });

      it('a failure mid-placement rolls back everything (no partial order)', async () => {
        const t = await evalToken(h);
        const uid = await userIdOf(h, t);
        await add(t, cheap[2]!.id, 1);
        const p = await preview(t);
        await h.db.sql.unsafe(`
        create function test_fail_items() returns trigger language plpgsql as $$
        begin raise exception 'injected failure'; end $$;
        create trigger test_fail_items before insert on order_items for each row execute function test_fail_items();`);
        try {
          const res = await place(t, p.body.confirmation_id);
          expect(res.status).toBe(500);
          expect(res.body.error.code).toBe('INTERNAL_ERROR');
          expect(JSON.stringify(res.body)).not.toMatch(/injected|order_items|insert/i);
        } finally {
          await h.db.sql.unsafe(
            'drop trigger test_fail_items on order_items; drop function test_fail_items();',
          );
        }
        expect(await count('orders', uid)).toBe(0);
        expect(await count('confirmations', uid, "status = 'issued'")).toBe(1);
        expect((await call(h, 'GET', '/api/cart', { token: t })).body.cart.lines).toHaveLength(1);
        expect((await place(t, p.body.confirmation_id)).status).toBe(201);
      });

      it('profile edits racing previews never leave a confirmation bound to an old profile', async () => {
        const t = await evalToken(h, { budget: null });
        const uid = await userIdOf(h, t);
        await add(t, cheap[0]!.id);
        await Promise.all([
          preview(t),
          h.services.profiles.updateProfile(uid, { default_budget_inr: 90_000 }),
          preview(t),
          h.services.profiles.updateProfile(uid, { default_budget_inr: 80_000 }),
          preview(t),
        ]);
        const rows = await h.db.sql<{ v: number; pv: number }[]>`
        select c.profile_version as v, p.version as pv from confirmations c join profiles p using (user_id)
        where c.user_id = ${uid} and c.status = 'issued'`;
        expect(rows.length).toBeLessThanOrEqual(1);
        for (const r of rows) expect(r.v).toBe(r.pv);
      });
    });

    describe('explicit spending limit (persisted, hard, raisable only by the user)', () => {
      it('persists the limit even when the preview fails, and a later call cannot drop or raise it', async () => {
        const t = await evalToken(h, { budget: null });
        const uid = await userIdOf(h, t);
        await add(t, 'D9904', 3); // ₹300
        const over = await preview(t, { max_total_inr: 250 });
        expect(over.body.error.code).toBe('BUDGET_EXCEEDED');
        const cart = (await call(h, 'GET', '/api/cart', { token: t })).body.cart;
        expect(cart.explicit_max_total_inr).toBe(250);
        // Omitting the limit does not remove it.
        expect((await preview(t)).body.error.code).toBe('BUDGET_EXCEEDED');
        // A tool argument cannot raise it.
        const raise = await preview(t, { max_total_inr: 400 });
        expect(raise.status).toBe(403);
        expect(raise.body.error.code).toBe('SPENDING_LIMIT_LOCKED');
        // Lowering is allowed; equality passes (inclusive).
        await add(t, 'D9904', 2); // ₹200
        expect((await preview(t, { max_total_inr: 200 })).body.status).toBe('ready');
        expect((await add(t, 'D9904', 3)).body.error.code).toBe('BUDGET_EXCEEDED');
        // Only the user's own session path can raise it (M4 approval card calls this).
        await h.services.carts.setSpendingLimitByUser(uid, 40_000);
        await add(t, 'D9904', 3);
        const ok = await preview(t);
        expect(ok.body.budget.explicit_max_total_inr).toBe(400);
        expect((await place(t, ok.body.confirmation_id)).status).toBe(201);
        // The task limit ends with the order.
        expect(
          (await call(h, 'GET', '/api/cart', { token: t })).body.cart.explicit_max_total_inr,
        ).toBeNull();
      });
    });
  },
);
