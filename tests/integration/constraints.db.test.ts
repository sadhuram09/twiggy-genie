import { createHash, randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ingestCatalog } from '../../src/server/catalog/ingest.js';
import { createDatabase } from '../../src/server/db/client.js';
import { runMigrations } from '../../src/server/db/migrate.js';
import {
  FAKE_SHA,
  SQLSTATE,
  expectSqlState,
  resetTestDatabase,
  syntheticDataset,
  testDatabaseUrl,
} from './db-helpers.js';

const hash = () => createHash('sha256').update(randomBytes(32)).digest();

describe.skipIf(!testDatabaseUrl)('database constraints (synthetic catalogue)', () => {
  const db = createDatabase(testDatabaseUrl, { max: 4 });
  const { sql } = db;

  beforeAll(async () => {
    await resetTestDatabase();
    await runMigrations(testDatabaseUrl);
    await ingestCatalog(db, syntheticDataset(), FAKE_SHA);
  });
  afterAll(() => db.close());

  async function newUser(): Promise<string> {
    const [u] = await sql<
      { id: string }[]
    >`insert into users (origin) values ('eval') returning id`;
    await sql`insert into profiles (user_id, diet, city) values (${u!.id}, 'veg', 'Pune')`;
    return u!.id;
  }
  async function newCart(userId: string, restaurantId: string | null): Promise<string> {
    const [c] = await sql<{ id: string }[]>`
      insert into carts (user_id, restaurant_id) values (${userId}, ${restaurantId}) returning id`;
    return c!.id;
  }
  async function newConfirmation(
    userId: string,
    cartId: string,
    status = 'issued',
  ): Promise<string> {
    const [c] = await sql<{ id: string }[]>`
      insert into confirmations (user_id, token_hash, cart_id, cart_version, lines_hash,
        profile_version, restaurant_id, address_snapshot, subtotal_paise, total_paise,
        status, expires_at, consumed_at)
      values (${userId}, ${hash()}, ${cartId}, 1, ${hash()}, 1, 'R801', ${JSON.stringify({ line1: 'x' })},
        25000, 25000, ${status}, now() + interval '10 minutes',
        ${status === 'used' ? sql`now()` : null})
      returning id`;
    return c!.id;
  }

  describe('catalogue', () => {
    it('rejects zero and negative prices, unknown allergens, bad spice and jain-on-egg', async () => {
      const insert = (
        price: number,
        allergens: string[],
        spice: number,
        vegType: string,
        jain: boolean,
      ) =>
        sql`insert into dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level,
              allergens, price_paise, prep_minutes, rating)
            values ('D8999', 'R801', 'X', ${vegType}, ${jain}, ${spice}, ${allergens}, ${price}, 10, 4)`;
      await expectSqlState(insert(0, [], 1, 'veg', false), SQLSTATE.checkViolation);
      await expectSqlState(insert(-100, [], 1, 'veg', false), SQLSTATE.checkViolation);
      await expectSqlState(insert(100, ['fish'], 1, 'veg', false), SQLSTATE.checkViolation);
      await expectSqlState(insert(100, [], 6, 'veg', false), SQLSTATE.checkViolation);
      await expectSqlState(insert(100, [], 1, 'egg', true), SQLSTATE.checkViolation);
      await expectSqlState(insert(100, [], 1, 'vegan', false), SQLSTATE.invalidEnum);
    });

    it('rejects a dish for a missing restaurant and bad id formats', async () => {
      await expectSqlState(
        sql`insert into dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level,
              allergens, price_paise, prep_minutes, rating)
            values ('D8998', 'R999', 'X', 'veg', false, 1, '{}', 100, 10, 4)`,
        SQLSTATE.foreignKeyViolation,
      );
      await expectSqlState(
        sql`update restaurants set id = 'X1' where id = 'R802'`,
        SQLSTATE.checkViolation,
      );
    });
  });

  describe('identity', () => {
    it('stores only 32-byte token hashes, uniquely', async () => {
      const userId = await newUser();
      const h = hash();
      const insert = (tokenHash: Buffer) =>
        sql`insert into auth_tokens (user_id, kind, token_hash, expires_at)
            values (${userId}, 'mcp', ${tokenHash}, now() + interval '1 day')`;
      await insert(h);
      await expectSqlState(insert(h), SQLSTATE.uniqueViolation);
      await expectSqlState(insert(Buffer.from('tg_plaintext_token')), SQLSTATE.checkViolation);
    });

    it('rejects a non-positive budget, two default addresses and half coordinates', async () => {
      const userId = await newUser();
      await expectSqlState(
        sql`update profiles set default_budget_paise = 0 where user_id = ${userId}`,
        SQLSTATE.checkViolation,
      );
      const addr = (isDefault: boolean, lat: number | null, lng: number | null) =>
        sql`insert into addresses (user_id, label, line1, city, lat, lng, is_default)
            values (${userId}, 'Home', '1 Main Road', 'Pune', ${lat}, ${lng}, ${isDefault})`;
      await addr(true, 18.5, 73.8);
      await expectSqlState(addr(true, null, null), SQLSTATE.uniqueViolation);
      await addr(false, null, null);
      await expectSqlState(addr(false, 18.5, null), SQLSTATE.checkViolation);
      await expectSqlState(addr(false, 91, 73.8), SQLSTATE.checkViolation);
    });

    it('rejects malformed allergen terms', async () => {
      const userId = await newUser();
      await sql`insert into user_allergens (user_id, term) values (${userId}, 'tree_nut')`;
      await expectSqlState(
        sql`insert into user_allergens (user_id, term) values (${userId}, 'Tree Nut')`,
        SQLSTATE.checkViolation,
      );
    });
  });

  describe('cart', () => {
    it('enforces quantity 1–20', async () => {
      const userId = await newUser();
      const cartId = await newCart(userId, 'R801');
      const add = (dishId: string, qty: number) =>
        sql`insert into cart_items (cart_id, restaurant_id, dish_id, quantity)
            values (${cartId}, 'R801', ${dishId}, ${qty})`;
      await expectSqlState(add('D8001', 0), SQLSTATE.checkViolation);
      await expectSqlState(add('D8001', 21), SQLSTATE.checkViolation);
      await expectSqlState(add('D8001', -1), SQLSTATE.checkViolation);
      await add('D8001', 20);
    });

    it('keeps a cart to one restaurant and every item consistent with it', async () => {
      const userId = await newUser();
      const cartId = await newCart(userId, 'R801');
      // Item claims the cart's restaurant but the dish belongs to another restaurant.
      await expectSqlState(
        sql`insert into cart_items (cart_id, restaurant_id, dish_id, quantity)
            values (${cartId}, 'R801', 'D8003', 1)`,
        SQLSTATE.foreignKeyViolation,
      );
      // Item claims a different restaurant than its cart.
      await expectSqlState(
        sql`insert into cart_items (cart_id, restaurant_id, dish_id, quantity)
            values (${cartId}, 'R802', 'D8003', 1)`,
        SQLSTATE.foreignKeyViolation,
      );
      await sql`insert into cart_items (cart_id, restaurant_id, dish_id, quantity)
                values (${cartId}, 'R801', 'D8001', 2)`;
      // Switching the cart's restaurant while it holds R801 items is impossible.
      await expectSqlState(
        sql`update carts set restaurant_id = 'R802' where id = ${cartId}`,
        SQLSTATE.foreignKeyViolation,
      );
    });

    it('allows one cart per user', async () => {
      const userId = await newUser();
      await newCart(userId, null);
      await expectSqlState(newCart(userId, null), SQLSTATE.uniqueViolation);
    });
  });

  describe('confirmations', () => {
    it('allows at most one issued confirmation per user; superseding frees the slot', async () => {
      const userId = await newUser();
      const cartId = await newCart(userId, 'R801');
      const first = await newConfirmation(userId, cartId);
      await expectSqlState(newConfirmation(userId, cartId), SQLSTATE.uniqueViolation);
      await sql`update confirmations set status = 'superseded' where id = ${first}`;
      await newConfirmation(userId, cartId);
    });

    it('ties consumption to status and validates money, approvals and expiry', async () => {
      const userId = await newUser();
      const cartId = await newCart(userId, 'R801');
      const id = await newConfirmation(userId, cartId);
      await expectSqlState(
        sql`update confirmations set status = 'used' where id = ${id}`,
        SQLSTATE.checkViolation,
      );
      await sql`update confirmations set status = 'used', consumed_at = now() where id = ${id}`;
      await expectSqlState(
        sql`update confirmations set total_paise = 1 where id = ${id}`,
        SQLSTATE.checkViolation,
      );
      await expectSqlState(
        sql`update confirmations set approvals = '{pre_approved}' where id = ${id}`,
        SQLSTATE.checkViolation,
      );
      await expectSqlState(
        sql`update confirmations set expires_at = created_at - interval '1 second' where id = ${id}`,
        SQLSTATE.checkViolation,
      );
    });
  });

  describe('orders', () => {
    async function placedOrder(): Promise<{
      userId: string;
      orderId: string;
      confirmationId: string;
    }> {
      const userId = await newUser();
      const cartId = await newCart(userId, 'R801');
      const confirmationId = await newConfirmation(userId, cartId, 'used');
      const orderId = `ord_${randomBytes(9).toString('base64url')}`;
      await sql.begin(async (tx) => {
        await tx`insert into orders (id, user_id, confirmation_id, restaurant_id, address_snapshot,
                   subtotal_paise, total_paise, schedule, eta_minutes, estimated_delivery_at)
                 values (${orderId}, ${userId}, ${confirmationId}, 'R801', ${JSON.stringify({ line1: 'x' })},
                   25000, 25000, ${JSON.stringify({ ACCEPTED: 60 })}, 30, now() + interval '30 minutes')`;
        await tx`insert into order_items (order_id, line_no, dish_id, dish_name, veg_type, allergens,
                   unit_price_paise, quantity, line_total_paise)
                 values (${orderId}, 1, 'D8001', 'Bowl D8001', 'veg', '{soy}', 25000, 1, 25000)`;
      });
      return { userId, orderId, confirmationId };
    }

    it('places at most one order per confirmation (idempotency key)', async () => {
      const { userId, confirmationId } = await placedOrder();
      await expectSqlState(
        sql`insert into orders (id, user_id, confirmation_id, restaurant_id, address_snapshot,
              subtotal_paise, total_paise, schedule, eta_minutes, estimated_delivery_at)
            values ('ord_duplicate01', ${userId}, ${confirmationId}, 'R801', '{}', 25000, 25000, '{}', 30, now())`,
        SQLSTATE.uniqueViolation,
      );
    });

    it("rejects an order that uses another user's confirmation", async () => {
      const { confirmationId } = await placedOrder();
      const otherUser = await newUser();
      await expectSqlState(
        sql`insert into orders (id, user_id, confirmation_id, restaurant_id, address_snapshot,
              subtotal_paise, total_paise, schedule, eta_minutes, estimated_delivery_at)
            values ('ord_crossuser1', ${otherUser}, ${confirmationId}, 'R801', '{}', 25000, 25000, '{}', 30, now())`,
        // unique (one order per confirmation) is checked first for a reused confirmation;
        // a fresh confirmation of another user hits the ownership FK (next test).
        SQLSTATE.uniqueViolation,
      );
      const victim = await newUser();
      const victimCart = await newCart(victim, 'R801');
      const victimConfirmation = await newConfirmation(victim, victimCart);
      await expectSqlState(
        sql`insert into orders (id, user_id, confirmation_id, restaurant_id, address_snapshot,
              subtotal_paise, total_paise, schedule, eta_minutes, estimated_delivery_at)
            values ('ord_crossuser2', ${otherUser}, ${victimConfirmation}, 'R801', '{}', 25000, 25000, '{}', 30, now())`,
        SQLSTATE.foreignKeyViolation,
      );
    });

    it('requires exact line totals and valid quantities', async () => {
      const { orderId } = await placedOrder();
      const line = (lineNo: number, dishId: string, unit: number, qty: number, total: number) =>
        sql`insert into order_items (order_id, line_no, dish_id, dish_name, veg_type, allergens,
              unit_price_paise, quantity, line_total_paise)
            values (${orderId}, ${lineNo}, ${dishId}, 'X', 'veg', '{}', ${unit}, ${qty}, ${total})`;
      await expectSqlState(line(2, 'D8002', 12000, 2, 24001), SQLSTATE.checkViolation);
      await expectSqlState(line(2, 'D8002', 12000, 0, 0), SQLSTATE.checkViolation);
      await expectSqlState(line(2, 'D8002', -12000, 1, -12000), SQLSTATE.checkViolation);
      await line(2, 'D8002', 12000, 2, 24000);
    });

    it('keeps order items and order snapshots immutable', async () => {
      const { orderId } = await placedOrder();
      await expectSqlState(
        sql`update order_items set unit_price_paise = 1, line_total_paise = 1 where order_id = ${orderId}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`delete from order_items where order_id = ${orderId}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`update orders set total_paise = 1, subtotal_paise = 1 where id = ${orderId}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`update orders set address_snapshot = '{"line1":"elsewhere"}' where id = ${orderId}`,
        SQLSTATE.restrictViolation,
      );
      await expectSqlState(
        sql`delete from orders where id = ${orderId}`,
        SQLSTATE.restrictViolation,
      );
      // Cancellation (with its status) is the one permitted snapshot change, and only once.
      await sql`update orders set status = 'CANCELLED', cancelled_at = now() where id = ${orderId}`;
      await expectSqlState(
        sql`update orders set cancelled_at = now() + interval '1 hour' where id = ${orderId}`,
        SQLSTATE.restrictViolation,
      );
      // The historical price survives a later catalogue price change.
      await sql`update dishes set price_paise = 99900 where id = 'D8001'`;
      const [item] = await sql<{ unit_price_paise: number }[]>`
        select unit_price_paise from order_items where order_id = ${orderId}`;
      expect(item?.unit_price_paise).toBe(25_000);
      await sql`update dishes set price_paise = 25000 where id = 'D8001'`;
    });

    it('records each lifecycle status at most once per order', async () => {
      const { orderId } = await placedOrder();
      await sql`insert into order_status_events (order_id, status, source) values (${orderId}, 'PLACED', 'system')`;
      await expectSqlState(
        sql`insert into order_status_events (order_id, status, source) values (${orderId}, 'PLACED', 'system')`,
        SQLSTATE.uniqueViolation,
      );
      await expectSqlState(
        sql`insert into order_status_events (order_id, status, source) values (${orderId}, 'ACCEPTED', 'restaurant_note')`,
        SQLSTATE.checkViolation,
      );
    });
  });

  describe('M2 identity, limits and challenges', () => {
    it('ties credentials to the user origin (web has them, evaluation users never do)', async () => {
      await expectSqlState(sql`insert into users (origin) values ('web')`, SQLSTATE.checkViolation);
      await expectSqlState(
        sql`insert into users (origin, email, password_hash) values ('eval', 'a@b.co', 'scrypt$x')`,
        SQLSTATE.checkViolation,
      );
      await expectSqlState(
        sql`insert into users (origin, email, password_hash) values ('web', 'Upper@b.co', 'scrypt$x')`,
        SQLSTATE.checkViolation,
      );
      await sql`insert into users (origin, email, password_hash) values ('web', 'one@b.co', 'scrypt$x')`;
      await expectSqlState(
        sql`insert into users (origin, email, password_hash) values ('web', 'one@b.co', 'scrypt$y')`,
        SQLSTATE.uniqueViolation,
      );
    });

    it('stores an explicit spending limit only as a positive amount with its timestamp', async () => {
      const cartId = await newCart(await newUser(), null);
      await expectSqlState(
        sql`update carts set explicit_limit_paise = 50000 where id = ${cartId}`,
        SQLSTATE.checkViolation,
      );
      await expectSqlState(
        sql`update carts set explicit_limit_paise = 0, limit_set_at = now() where id = ${cartId}`,
        SQLSTATE.checkViolation,
      );
      await sql`update carts set explicit_limit_paise = 50000, limit_set_at = now() where id = ${cartId}`;
    });

    it('accepts only the two approval codes, bound to the owner of the cart', async () => {
      const userId = await newUser();
      const cartId = await newCart(userId, null);
      const insert = (code: string, owner: string) =>
        sql`insert into approval_challenges (user_id, cart_id, cart_version, profile_version, lines_hash,
              address_hash, total_paise, code, expires_at)
            values (${owner}, ${cartId}, 0, 1, ${hash()}, ${hash()}, 250001, ${code}, now() + interval '10 minutes')`;
      await expectSqlState(insert('diet_override', userId), SQLSTATE.checkViolation);
      await expectSqlState(
        insert('high_value_over_2000', await newUser()),
        SQLSTATE.foreignKeyViolation,
      );
      await insert('high_value_over_2000', userId);
    });
  });
});
