import { randomBytes } from 'node:crypto';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { VaultKeyRing } from '../../src/server/genie/vault-crypto.js';
import type { GenieEvent } from '../../src/shared/genie-events.js';
import { initialState } from '../../src/server/genie/state.js';
import postgres from 'postgres';

import { ScriptedModel } from '../helpers/mock-llm.js';
import { testDatabaseUrl } from './db-helpers.js';
import type { GenieHarness, Harness } from './commerce-harness.js';
import {
  addSyntheticRestaurant,
  call,
  createHarness,
  evalToken,
  userIdOf,
} from './commerce-harness.js';

/**
 * V2.1 fault injection (docs/v2/V2_1_FAULT_INJECTION.md). Deterministic: a scripted model, the
 * real /mcp endpoint over HTTP, real PostgreSQL, and simulated restarts (a fresh agent and an
 * empty in-memory vault on the same database).
 *
 * Two kinds of test live here:
 * - Regression tests: behaviour V1 gets right and V2 must keep.
 * - Known-defect pins, named "[known defect K-xx]": they assert what V1 ACTUALLY does today, which is
 *   wrong. They pass on V1 so CI stays green, and they fail the moment the behaviour changes. The
 *   fix must then replace the pin with the correct expectation (written in each test's comment)
 *   and update the known-defect register in the doc. They are never "expected failures" that
 *   could hide an unrelated error.
 *
 * Scenarios already covered elsewhere are listed in the doc and not duplicated here.
 */

const llm = new ScriptedModel();
let h: Harness;
let g: GenieHarness;
let base: { url: string; close(): Promise<void> };

const R = 'R990';
const BOWL = 'D9901'; // ₹150, records nothing

beforeAll(async () => {
  h = await createHarness({ genie: { model: llm.model } });
  g = h.genie!;
  await addSyntheticRestaurant(h, R, [{ id: BOWL, pricePaise: 15_000 }]);
  await h.catalog.load();
  base = await h.listen();
  g.setBaseUrl(base.url);
}, 120_000);

afterAll(async () => {
  await base.close();
  await h.close();
});

beforeEach(() => {
  llm.clear();
  g.restart();
});

async function user() {
  const token = await evalToken(h);
  const uid = await userIdOf(h, token);
  const conv = (await g.store.create(uid)).id;
  return { token, uid, conv };
}

async function turn(uid: string, conv: string, text: string): Promise<GenieEvent[]> {
  const events: GenieEvent[] = [];
  await g.agent.sendMessage(uid, conv, text, (e) => events.push(e));
  return events;
}

async function approve(uid: string, conv: string, actionId: string): Promise<GenieEvent[]> {
  const events: GenieEvent[] = [];
  await g.agent.resolveAction(uid, conv, actionId, 'approve', (e) => events.push(e));
  return events;
}

const of = <T extends GenieEvent['type']>(events: GenieEvent[], type: T) =>
  events.filter((e): e is Extract<GenieEvent, { type: T }> => e.type === type);
const said = (events: GenieEvent[]) =>
  of(events, 'text-delta')
    .map((e) => e.text)
    .join('');

async function orders(uid: string) {
  return h.db.sql<{ id: string }[]>`select id from orders where user_id = ${uid}`;
}

async function cartQuantity(token: string): Promise<number[]> {
  const lines = (await call(h, 'GET', '/api/cart', { token })).body.cart.lines as {
    quantity: number;
  }[];
  return lines.map((l) => l.quantity);
}

async function previewInChat(uid: string, conv: string): Promise<string> {
  llm.script(
    { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'set' } }] },
    { calls: [{ name: 'preview_order', args: {} }] },
    { text: 'Confirm?' },
  );
  const events = await turn(uid, conv, 'order the bowl');
  const preview = of(events, 'preview')[0];
  expect(preview).toBeDefined();
  return preview!.action_id;
}

describe('FI-03 / V2.0 L-01a: lost placement replies followed by a restart (K-01, fixed in V2.2)', () => {
  // V1 pinned the wrong reply here ("nothing was ordered" while one order existed). Since V2.2
  // the agent asks the database what became of the confirmation before saying anything.

  it('every reply lost: the order is reported at once from the database, and placed only once', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    g.faults.lostPlaceReplies = 2; // the first attempt and its idempotent retry both lose the reply
    const events = await approve(uid, conv, actionId);
    expect(said(events)).not.toMatch(/nothing was ordered/i);
    expect(said(events)).toMatch(/did go through/);
    const placed = of(events, 'order-placed')[0]?.order;
    expect(placed?.replayed).toBe(true);
    expect(placed?.order_id).toBe((await orders(uid))[0]?.id);
    expect(await orders(uid)).toHaveLength(1);
    await expect(approve(uid, conv, actionId)).rejects.toThrow(/Nothing is waiting/);
  });

  it('replies lost and the outcome check failing, then a restart: the existing order is reported, never "nothing was ordered"', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    g.faults.lostPlaceReplies = 2;
    g.faults.outcomeFailures = 1; // the in-turn check fails too: the outcome stays unknown
    const unknown = await approve(uid, conv, actionId);
    expect(said(unknown)).toMatch(/couldn't confirm whether your order went through/);
    expect(await orders(uid)).toHaveLength(1); // it was in fact committed

    g.restart(); // the process restarts before the user presses Confirm again
    const after = await approve(uid, conv, actionId);
    expect(said(after)).not.toMatch(/nothing was ordered/i);
    expect(of(after, 'error')).toHaveLength(0);
    const order = of(after, 'order-placed')[0]?.order;
    expect(order?.replayed).toBe(true);
    expect(order?.order_id).toBe((await orders(uid))[0]?.id);
    expect(await orders(uid)).toHaveLength(1);
  });

  for (const [name, restart] of [
    ['the memory vault (credential lost)', { vault: 'memory' as const }],
    ['a key that cannot open the entry (key lost)', { ring: 'other' as const }],
  ] as const) {
    it(`the same after a restart with ${name}: the database still reports the order`, async () => {
      const { uid, conv } = await user();
      const actionId = await previewInChat(uid, conv);
      g.faults.lostPlaceReplies = 2;
      g.faults.outcomeFailures = 1;
      await approve(uid, conv, actionId);
      g.restart(
        'ring' in restart
          ? { ring: VaultKeyRing.of('test', { test: randomBytes(32) }) }
          : { vault: restart.vault },
      );
      const after = await approve(uid, conv, actionId);
      expect(said(after)).not.toMatch(/nothing was ordered/i);
      expect(of(after, 'order-placed')[0]?.order.order_id).toBe((await orders(uid))[0]?.id);
      expect(await orders(uid)).toHaveLength(1);
    });
  }

  it('a restart while the outcome is unknown never creates a second order', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    g.faults.lostPlaceReplies = 2;
    g.faults.outcomeFailures = 1;
    await approve(uid, conv, actionId);
    g.restart();
    await approve(uid, conv, actionId); // reports the existing order; the pending action is cleared
    await expect(approve(uid, conv, actionId)).rejects.toThrow(/Nothing is waiting/);
    expect(await orders(uid)).toHaveLength(1);
  });
});

describe('FI-04 / V2.0 L-05: duplicate Genie messages', () => {
  it('[known defect K-02] the same message delivered twice with the same Idempotency-Key is executed twice', async () => {
    const { token } = await user();
    const created = await call(h, 'POST', '/api/genie/conversations', { token });
    const id = created.body.conversation.id as string;
    const send = async () => {
      llm.script(
        { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'add' } }] },
        { text: 'Added one bowl.' },
      );
      const res = await fetch(`${base.url}/api/genie/conversations/${id}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': 'b8f0c1c2-6f0e-4a57-9d39-4f1f6a1e0001',
        },
        body: JSON.stringify({ message: 'add one bowl' }),
      });
      return res.text();
    };
    await send(); // the reply is "lost" by the client, which resends the same message
    await send();

    // V1 ACTUAL (wrong): no server-side deduplication, so the add runs twice. V2.3 EXPECTED:
    // the second request replays the first outcome (quantity stays [1]) and the model is
    // called only for the first one.
    expect(await cartQuantity(token)).toEqual([2]);
  });
});

describe('FI-05: duplicate cart mutations over REST', () => {
  it('[known defect K-03] a retried "add" with the same Idempotency-Key is applied twice', async () => {
    const { token } = await user();
    const add = () =>
      call(h, 'POST', '/api/cart/items', {
        token,
        headers: { 'idempotency-key': 'b8f0c1c2-6f0e-4a57-9d39-4f1f6a1e0002' },
        body: { dish_id: BOWL, quantity: 1, mode: 'add' },
      });
    expect((await add()).status).toBeLessThan(300);
    expect((await add()).status).toBeLessThan(300);
    // V1 ACTUAL (wrong for a retry): [2]. V2.3 EXPECTED: [1], and the second reply is the first one replayed.
    expect(await cartQuantity(token)).toEqual([2]);
  });

  it('a retried "set" is already idempotent', async () => {
    const { token } = await user();
    const set = () =>
      call(h, 'POST', '/api/cart/items', {
        token,
        body: { dish_id: BOWL, quantity: 2, mode: 'set' },
      });
    await set();
    await set();
    expect(await cartQuantity(token)).toEqual([2]);
  });
});

describe('cross-user isolation under concurrency', () => {
  const scenario = async (n: number) => {
    const users = await Promise.all(Array.from({ length: n }, () => user()));
    const previews = await Promise.all(
      users.map(async (u) => {
        await call(h, 'POST', '/api/cart/items', {
          token: u.token,
          body: { dish_id: BOWL, quantity: 1, mode: 'set' },
        });
        return (await call(h, 'POST', '/api/checkout/preview', { token: u.token, body: {} })).body
          .confirmation_id as string;
      }),
    );
    // Every user also tries the next user's confirmation, concurrently with their own.
    const attempts = await Promise.all(
      users.flatMap((u, i) => [
        call(h, 'POST', '/api/orders', { token: u.token, body: { confirmation_id: previews[i] } }),
        call(h, 'POST', '/api/orders', {
          token: u.token,
          body: { confirmation_id: previews[(i + 1) % users.length] },
        }),
      ]),
    );
    const own = attempts.filter((_, k) => k % 2 === 0);
    const foreign = attempts.filter((_, k) => k % 2 === 1);
    expect(own.every((r) => r.status === 201)).toBe(true);
    expect(foreign.every((r) => r.status >= 400 && r.status < 500)).toBe(true);
    for (const u of users) expect(await orders(u.uid)).toHaveLength(1);
  };

  it("8 users placing concurrently each get exactly their own order, and nobody can place another user's confirmation", () =>
    scenario(8));

  // O-02 (open, docs/v2/V2_1_FAULT_INJECTION.md): with 20 users (40 concurrent placements on a
  // 12-connection pool) this hung in about 1 run in 4 locally, with every pooled connection idle in a
  // transaction. It is a manual stress reproduction, not a CI gate, until the cause is known.
  it.runIf(process.env['FI_STRESS'] === '1')('[stress, O-02] the same with 20 users', () =>
    scenario(20),
  );
});

describe('FI-07: database connection interruption', () => {
  /**
   * Kills every client connection of the test database from a separate admin connection (so the
   * pool under test is not the one issuing it), then waits for the kernel to deliver the resets.
   */
  async function terminateOthers() {
    const admin = postgres(testDatabaseUrl, { max: 1, onnotice: () => undefined });
    try {
      await admin`select pg_terminate_backend(pid) from pg_stat_activity
                  where datname = current_database() and pid <> pg_backend_pid()
                    and backend_type = 'client backend'`;
    } finally {
      await admin.end({ timeout: 1 });
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  /** Uses every pooled connection, so the next test starts with live connections only. */
  async function drain() {
    for (let round = 0; round < 3; round++)
      await Promise.allSettled(Array.from({ length: 12 }, () => h.db.sql`select pg_sleep(0.02)`));
  }
  afterEach(drain);

  it('after the connections are killed and the resets are delivered, requests succeed without a restart', async () => {
    const { token } = await user();
    await Promise.all(Array.from({ length: 12 }, () => h.db.sql`select pg_sleep(0.05)`)); // fill the pool
    await terminateOthers();
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++)
      statuses.push((await call(h, 'GET', '/api/cart', { token })).status);
    expect(statuses.every((s) => s === 200)).toBe(true);
    // Observed but not pinned (it depends on timing): a request that reaches a connection before its reset
    // has been delivered fails with 500 INTERNAL_ERROR, retryable: false. See observation O-01 in
    // docs/v2/V2_1_FAULT_INJECTION.md.
  });

  it('connections killed between preview and place: placement still succeeds exactly once', async () => {
    const { token, uid } = await user();
    await call(h, 'POST', '/api/cart/items', {
      token,
      body: { dish_id: BOWL, quantity: 1, mode: 'set' },
    });
    const preview = await call(h, 'POST', '/api/checkout/preview', { token, body: {} });
    expect(preview.status).toBe(200);
    await terminateOthers();
    // A request may still fail while dead connections are discarded (O-01). It must fail cleanly
    // (no 2xx without an order, no partial order), and a retry must succeed.
    const place = () =>
      call(h, 'POST', '/api/orders', {
        token,
        body: { confirmation_id: preview.body.confirmation_id },
      });
    let r = await place();
    for (let i = 0; i < 12 && r.status >= 500; i++) {
      expect(await orders(uid)).toHaveLength(0); // a failed attempt placed nothing
      r = await place();
    }
    expect([200, 201]).toContain(r.status);
    const again = await place();
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(await orders(uid)).toHaveLength(1);
  });

  it('pool connections killed before a Genie turn: the conversation is never left locked', async () => {
    const { uid, conv } = await user();
    await terminateOthers();
    llm.script({ calls: [{ name: 'view_cart', args: {} }] }, { text: 'Here is your cart.' });
    await turn(uid, conv, 'show my cart').catch(() => undefined); // may fail: O-01
    await drain();
    expect(await g.store.isBusy(uid, conv)).toBe(false);
    llm.clear();
    llm.script({ text: 'Still here.' });
    const next = await turn(uid, conv, 'hello');
    expect(said(next)).toMatch(/Still here/);
  });
});

describe('FI-10: an expired lease and overlapping turns', () => {
  it('[known defect K-04] a turn whose lease expired can still commit state over the current holder', async () => {
    const { uid, conv } = await user();
    const a = await g.store.lock(uid, conv, 1_000);
    h.clock.advance(2_000); // turn A outlives its lease
    const b = await g.store.lock(uid, conv, 60_000); // turn B legitimately takes the lock
    const stale = initialState();

    // V1 ACTUAL (wrong): A's commit is checked only against state_version, so it succeeds and
    // B, the current lease holder, is the one rejected. V2.3 EXPECTED: A's commit is rejected
    // (lease token/epoch fencing) and B's succeeds.
    await expect(g.store.saveState(a, stale)).resolves.toBeUndefined();
    await expect(g.store.saveState(b, stale)).rejects.toMatchObject({
      reason: 'CONVERSATION_BUSY',
    });
    await g.store.release(uid, conv, b.leaseUntil);
  });

  it('overlapping turns never both commit: at most one of two concurrent commits wins', async () => {
    const { uid, conv } = await user();
    const a = await g.store.lock(uid, conv, 1_000);
    h.clock.advance(2_000);
    const b = await g.store.lock(uid, conv, 60_000);
    const results = await Promise.allSettled([
      g.store.saveState(a, initialState()),
      g.store.saveState(b, initialState()),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await g.store.release(uid, conv, b.leaseUntil);
  });
});
