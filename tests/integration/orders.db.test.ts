import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { datasetAvailable } from '../helpers/dataset.js';
import { SQLSTATE, expectSqlState, testDatabaseUrl } from './db-helpers.js';
import type { Harness } from './commerce-harness.js';
import { call, createHarness, evalToken, findDishes } from './commerce-harness.js';

const STEPS = ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;

describe.skipIf(!testDatabaseUrl || !datasetAvailable)(
  'order lifecycle, cancellation and isolation',
  () => {
    let h: Harness;
    let dish: { id: string; price_paise: number };

    beforeAll(async () => {
      h = await createHarness();
      dish = (
        await findDishes(h, { city: 'Bengaluru', vegType: 'veg', withoutAllergens: ['peanut'] })
      )[0]!;
    });
    afterAll(() => h.close());

    const placeOrder = async (
      t: string,
    ): Promise<{ id: string; offsets: Record<string, number>; placedAt: number }> => {
      await call(h, 'POST', '/api/cart/items', {
        token: t,
        body: { dish_id: dish.id, quantity: 1 },
      });
      const p = await call(h, 'POST', '/api/checkout/preview', { token: t, body: {} });
      const o = await call(h, 'POST', '/api/orders', {
        token: t,
        body: { confirmation_id: p.body.confirmation_id },
      });
      expect(o.status).toBe(201);
      const id = o.body.order.order_id as string;
      const [row] = await h.db.sql<{ schedule: string; placed_at: string }[]>`
      select schedule::text as schedule, placed_at::text as placed_at from orders where id = ${id}`;
      const schedule = JSON.parse(row!.schedule) as { offsets_s: Record<string, number> };
      return { id, offsets: schedule.offsets_s, placedAt: Date.parse(o.body.order.placed_at) };
    };
    const track = (t: string, id: string) =>
      call(h, 'GET', `/api/orders/${id}/track`, { token: t });
    const at = (o: { placedAt: number; offsets: Record<string, number> }, s: string, deltaMs = 0) =>
      h.clock.set(new Date(o.placedAt + o.offsets[s]! * 1000 + deltaMs));

    it('progresses PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED on schedule', async () => {
      const t = await evalToken(h);
      const o = await placeOrder(t);
      const t0 = await track(t, o.id);
      expect(t0.body).toMatchObject({
        status: 'PLACED',
        cancellable: true,
        simulated: true,
        time_scale: 0.1,
      });
      expect(t0.body.status_history).toEqual([
        { status: 'PLACED', at: new Date(o.placedAt).toISOString() },
      ]);
      // Offsets are scaled real minutes: 2 → 12 s, 5 → 30 s at SIM_TIME_SCALE 0.1.
      expect(o.offsets['ACCEPTED']).toBe(12);
      expect(o.offsets['PREPARING']).toBe(30);
      for (const [i, s] of STEPS.entries()) {
        at(o, s, -1);
        expect((await track(t, o.id)).body.status).toBe(i === 0 ? 'PLACED' : STEPS[i - 1]);
        at(o, s);
        const r = await track(t, o.id);
        expect(r.body.status).toBe(s);
        expect(r.body.status_history.at(-1)).toEqual({
          status: s,
          at: new Date(o.placedAt + o.offsets[s]! * 1000).toISOString(),
        });
      }
      const done = await track(t, o.id);
      expect(done.body.status_history.map((e: { status: string }) => e.status)).toEqual([
        'PLACED',
        ...STEPS,
      ]);
      expect(done.body).toMatchObject({ eta_minutes_remaining: null, cancellable: false });
      h.clock.set(new Date());
    });

    it('a jump past every step materialises all events once, in order (also on repeat reads)', async () => {
      const t = await evalToken(h);
      const o = await placeOrder(t);
      at(o, 'DELIVERED', 60_000);
      for (let i = 0; i < 3; i++) {
        const r = await track(t, o.id);
        expect(r.body.status_history.map((e: { status: string }) => e.status)).toEqual([
          'PLACED',
          ...STEPS,
        ]);
      }
      h.clock.set(new Date());
    });

    it('recovers after a restart: a fresh service graph advances persisted orders', async () => {
      const tokens = await Promise.all([1, 2, 3].map(() => evalToken(h)));
      const orders = [];
      for (const t of tokens) orders.push(await placeOrder(t));
      at(orders.at(-1)!, 'DELIVERED', 1000);
      const fresh = h.restartServices();
      expect(await fresh.orders.advanceDue()).toBeGreaterThanOrEqual(3);
      expect(await fresh.orders.advanceDue()).toBe(0);
      const rows = await h.db.sql<{ id: string; status: string; n: number }[]>`
      select o.id, o.status, count(e.*)::int as n from orders o join order_status_events e on e.order_id = o.id
      where o.id in ${h.db.sql(orders.map((o) => o.id))} group by o.id, o.status`;
      expect(rows).toHaveLength(3);
      for (const r of rows) expect(r).toMatchObject({ status: 'DELIVERED', n: 5 });
      h.clock.set(new Date());
    });

    it('the database rejects invalid transitions and edits to history', async () => {
      const t = await evalToken(h);
      const o = await placeOrder(t);
      at(o, 'PREPARING');
      await track(t, o.id);
      const { sql } = h.db;
      await expectSqlState(
        sql`update orders set status = 'ACCEPTED' where id = ${o.id}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`update orders set status = 'CANCELLED', cancelled_at = now() where id = ${o.id}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`update orders set eta_minutes = 1 where id = ${o.id}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`update order_status_events set status = 'DELIVERED' where order_id = ${o.id}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`delete from order_status_events where order_id = ${o.id}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`insert into order_status_events (order_id, status, source) values (${o.id}, 'ACCEPTED', 'system')`,
        SQLSTATE.uniqueViolation,
      );
      at(o, 'DELIVERED');
      await track(t, o.id);
      await expectSqlState(
        sql`update orders set status = 'OUT_FOR_DELIVERY' where id = ${o.id}`,
        SQLSTATE.restrictViolation,
      );
      h.clock.set(new Date());
    });

    describe('cancellation', () => {
      it('cancels while PLACED; repeats are idempotent; a cancelled order never progresses', async () => {
        const t = await evalToken(h);
        const o = await placeOrder(t);
        const c1 = await call(h, 'POST', `/api/orders/${o.id}/cancel`, {
          token: t,
          body: { reason: 'changed my mind' },
        });
        expect(c1.status).toBe(200);
        expect(c1.body).toMatchObject({
          order_id: o.id,
          status: 'CANCELLED',
          already_cancelled: false,
        });
        const c2 = await call(h, 'POST', `/api/orders/${o.id}/cancel`, { token: t });
        expect(c2.body).toMatchObject({
          already_cancelled: true,
          cancelled_at: c1.body.cancelled_at,
        });
        at(o, 'DELIVERED', 60_000);
        const r = await track(t, o.id);
        expect(r.body.status).toBe('CANCELLED');
        expect(r.body.status_history.map((e: { status: string }) => e.status)).toEqual([
          'PLACED',
          'CANCELLED',
        ]);
        expect(r.body).toMatchObject({ cancellable: false, estimated_delivery_at: null });
        // History and snapshots are preserved.
        const detail = await call(h, 'GET', `/api/orders/${o.id}`, { token: t });
        expect(detail.body.order.lines).toHaveLength(1);
        h.clock.set(new Date());
      });

      it('cancels while ACCEPTED but not once PREPARING or DELIVERED', async () => {
        const t = await evalToken(h);
        const a = await placeOrder(t);
        at(a, 'ACCEPTED');
        expect(
          (await call(h, 'POST', `/api/orders/${a.id}/cancel`, { token: t })).body.status,
        ).toBe('CANCELLED');
        h.clock.set(new Date());
        const b = await placeOrder(t);
        at(b, 'PREPARING');
        const refused = await call(h, 'POST', `/api/orders/${b.id}/cancel`, { token: t });
        expect(refused.status).toBe(409);
        expect(refused.body.error).toMatchObject({
          code: 'CANCEL_NOT_ALLOWED',
          details: { status: 'PREPARING' },
        });
        at(b, 'DELIVERED');
        expect(
          (await call(h, 'POST', `/api/orders/${b.id}/cancel`, { token: t })).body.error.code,
        ).toBe('CANCEL_NOT_ALLOWED');
        h.clock.set(new Date());
      });

      it('cancellation racing the lifecycle never yields both CANCELLED and a later status', async () => {
        for (const when of ['before', 'after'] as const) {
          const t = await evalToken(h);
          const o = await placeOrder(t);
          at(o, 'PREPARING', when === 'before' ? -1 : 0);
          const results = await Promise.all([
            call(h, 'POST', `/api/orders/${o.id}/cancel`, { token: t }),
            h.services.orders.advanceDue(),
            track(t, o.id),
            call(h, 'POST', `/api/orders/${o.id}/cancel`, { token: t }),
          ]);
          const cancels = [results[0], results[3]] as {
            status: number;
            body: { already_cancelled?: boolean };
          }[];
          const [row] = await h.db.sql<{ status: string; s: string }[]>`
          select o.status, string_agg(e.status::text, ',' order by e.id) as s
          from orders o join order_status_events e on e.order_id = o.id where o.id = ${o.id} group by o.status`;
          if (when === 'before') {
            expect(row!.status).toBe('CANCELLED');
            expect(row!.s).toBe('PLACED,ACCEPTED,CANCELLED');
            expect(cancels.filter((c) => c.body.already_cancelled === false)).toHaveLength(1);
          } else {
            expect(row!.status).toBe('PREPARING');
            expect(row!.s).toBe('PLACED,ACCEPTED,PREPARING');
            expect(cancels.every((c) => c.status === 409)).toBe(true);
          }
          h.clock.set(new Date());
        }
      });
    });

    it('isolates orders: another user cannot read, track, cancel or list them', async () => {
      const a = await evalToken(h);
      const b = await evalToken(h);
      const o = await placeOrder(a);
      for (const [method, path] of [
        ['GET', `/api/orders/${o.id}`],
        ['GET', `/api/orders/${o.id}/track`],
        ['POST', `/api/orders/${o.id}/cancel`],
      ] as const) {
        const res = await call(h, method, path, { token: b });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
      }
      expect((await call(h, 'GET', '/api/orders', { token: b })).body.orders).toEqual([]);
      expect((await call(h, 'GET', '/api/orders/latest/track', { token: b })).status).toBe(404);
      expect((await track(a, o.id)).body.status).not.toBe('CANCELLED');
      const list = await call(h, 'GET', '/api/orders', { token: a });
      expect(list.body.orders).toEqual([
        expect.objectContaining({ order_id: o.id, item_count: 1 }),
      ]);
      expect((await call(h, 'GET', '/api/orders/latest/track', { token: a })).body.order_id).toBe(
        o.id,
      );
    });

    it('order snapshots are immutable: later price changes do not alter a placed order', async () => {
      const t = await evalToken(h);
      const o = await placeOrder(t);
      await h.db.sql`update dishes set price_paise = price_paise + 5000 where id = ${dish.id}`;
      try {
        const d = await call(h, 'GET', `/api/orders/${o.id}`, { token: t });
        expect(d.body.order.lines[0].unit_price_inr * 100).toBe(dish.price_paise);
        expect(d.body.order.total_inr * 100).toBe(dish.price_paise);
      } finally {
        await h.db.sql`update dishes set price_paise = price_paise - 5000 where id = ${dish.id}`;
      }
    });
  },
);
