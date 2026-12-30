import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { VaultKeyRing } from '../../src/server/genie/vault-crypto.js';
import type { GenieEvent } from '../../src/shared/genie-events.js';
import { initialState } from '../../src/server/genie/state.js';
import postgres from 'postgres';

import { ScriptedModel } from '../helpers/mock-llm.js';
import { requestDigest, sha256 } from '../../src/server/commerce/idempotency.js';
import { runFenced } from '../../src/server/db/fence.js';
import { DEFAULT_LIMITS } from '../../src/server/genie/agent.js';
import { GenieMcpSession } from '../../src/server/genie/mcp-client.js';
import { fenceOf } from '../../src/server/genie/store.js';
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

async function waitFor(check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 20));
  }
}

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

describe('FI-04 / V2.0 L-05: duplicate Genie messages (K-02, fixed in V2.3)', () => {
  // Each test generates its own key and sends that same key for every delivery of its request.
  async function post(token: string, id: string, message: string, key: string) {
    const res = await fetch(`${base.url}/api/genie/conversations/${id}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify({ message }),
    });
    return {
      status: res.status,
      text: await res.text(),
      replayed: res.headers.get('idempotent-replayed'),
    };
  }
  const addOneBowl = () =>
    llm.script(
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'add' } }] },
      { text: 'Added one bowl.' },
    );

  it('the same message delivered twice with the same Idempotency-Key runs once and the retry replays it', async () => {
    const { token } = await user();
    const created = await call(h, 'POST', '/api/genie/conversations', { token });
    const id = created.body.conversation.id as string;
    const key = randomUUID();
    addOneBowl();
    const first = await post(token, id, 'add one bowl', key); // the client "loses" this reply
    const modelCalls = llm.calls.length;
    addOneBowl(); // would run if the message were executed again
    const second = await post(token, id, 'add one bowl', key);

    expect(await cartQuantity(token)).toEqual([1]);
    expect(llm.calls.length).toBe(modelCalls); // no second model turn
    expect(second.status).toBe(200);
    expect(second.replayed).toBe('true');
    expect(second.text).toContain('Added one bowl.');
    expect(second.text).toContain('"replayed":true');
    expect(first.text).not.toContain('"replayed":true');
    const history = await call(h, 'GET', `/api/genie/conversations/${id}`, { token });
    expect(history.body.messages.filter((m: { role: string }) => m.role === 'user')).toHaveLength(
      1,
    );
  });

  it('two concurrent deliveries of one message: one model turn, one add, the other is told it is in progress', async () => {
    const { token } = await user();
    const id = (await call(h, 'POST', '/api/genie/conversations', { token })).body.conversation
      .id as string;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    llm.script(
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'add' } }] },
      { gate, then: { text: 'Added one bowl.' } },
    );
    const key = randomUUID();
    addOneBowl();
    const first = post(token, id, 'add one bowl', key);
    await waitFor(async () => (await cartQuantity(token)).length === 1);
    const dup = await post(token, id, 'add one bowl', key);
    open();
    await first;
    expect(dup.status).toBe(409);
    expect(JSON.parse(dup.text).error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(await cartQuantity(token)).toEqual([1]);
    const after = await post(token, id, 'add one bowl', key);
    expect(after.replayed).toBe('true');
    expect(await cartQuantity(token)).toEqual([1]);
  });

  it('the same key with a different message is rejected (422), and nothing runs', async () => {
    const { token } = await user();
    const id = (await call(h, 'POST', '/api/genie/conversations', { token })).body.conversation
      .id as string;
    const key = randomUUID();
    addOneBowl();
    await post(token, id, 'add one bowl', key);
    const calls = llm.calls.length;
    const other = await post(token, id, 'add two bowls', key);
    expect(other.status).toBe(422);
    expect(JSON.parse(other.text).error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(llm.calls.length).toBe(calls);
    expect(await cartQuantity(token)).toEqual([1]);
  });

  it('a turn that died mid-way (crash) is never re-run: the retry is told it was interrupted', async () => {
    const { token, uid } = await user();
    const id = (await call(h, 'POST', '/api/genie/conversations', { token })).body.conversation
      .id as string;
    // The process claims the key, adds the bowl, then dies before finishing the turn.
    const key = randomUUID();
    const crashed = await g.store.lock(uid, id, 30_000);
    const claim = {
      userId: uid,
      scope: 'genie.message' as const,
      keyHash: sha256(key),
      requestHash: requestDigest({
        scope: 'genie.message',
        conversation_id: id,
        message: 'add one bowl',
        input: 'text',
      }),
    };
    await g.store.startTurn(crashed, 'add one bowl', claim);
    await call(h, 'POST', '/api/cart/items', {
      token,
      body: { dish_id: BOWL, quantity: 1, mode: 'add' },
    });
    // Its lease expires; the client retries the same request.
    h.clock.advance(31_000);
    addOneBowl();
    const calls = llm.calls.length;
    const retry = await post(token, id, 'add one bowl', key);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain('REQUEST_INTERRUPTED');
    expect(llm.calls.length).toBe(calls); // not run again
    expect(await cartQuantity(token)).toEqual([1]);
    // The dead turn cannot finish later either.
    await expect(g.store.saveState(crashed, initialState())).rejects.toMatchObject({
      reason: 'CONVERSATION_LEASE_LOST',
    });
    const again = await post(token, id, 'add one bowl', key);
    expect(again.text).toContain('REQUEST_INTERRUPTED');
    llm.clear();
  });

  it('without the header, V1 behaviour is unchanged (each delivery is a new message)', async () => {
    const { token } = await user();
    const id = (await call(h, 'POST', '/api/genie/conversations', { token })).body.conversation
      .id as string;
    for (let i = 0; i < 2; i++) {
      addOneBowl();
      await fetch(`${base.url}/api/genie/conversations/${id}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'add one bowl' }),
      }).then((r) => r.text());
    }
    expect(await cartQuantity(token)).toEqual([2]);
  });
});

describe('FI-05: duplicate cart mutations over REST (K-03, fixed in V2.3)', () => {
  const add = (token: string, key: string, quantity = 1) =>
    call(h, 'POST', '/api/cart/items', {
      token,
      headers: { 'idempotency-key': key },
      body: { dish_id: BOWL, quantity, mode: 'add' },
    });

  it('a retried "add" with the same Idempotency-Key is applied once and replays the first reply', async () => {
    const { token } = await user();
    const key = randomUUID();
    const first = await add(token, key);
    const second = await add(token, key);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(await cartQuantity(token)).toEqual([1]);
  });

  it('50 concurrent deliveries of one keyed "add" increment the cart exactly once', async () => {
    const { token } = await user();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 50 }, () => add(token, key)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.headers.get('idempotent-replayed') !== 'true')).toHaveLength(1);
    expect(await cartQuantity(token)).toEqual([1]);
  });

  it('the same key with a different body is rejected (422) and changes nothing', async () => {
    const { token } = await user();
    const key = randomUUID();
    await add(token, key);
    const other = await add(token, key, 2);
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await cartQuantity(token)).toEqual([1]);
  });

  it('different keys are different requests, and keys are per user', async () => {
    const a = await user();
    const b = await user();
    const key1 = randomUUID();
    await add(a.token, key1);
    await add(a.token, randomUUID());
    const forB = await add(b.token, key1); // same key, another user
    expect(forB.headers.get('idempotent-replayed')).toBeNull();
    expect(await cartQuantity(a.token)).toEqual([2]);
    expect(await cartQuantity(b.token)).toEqual([1]);
  });

  it('a mutation the server rejects records nothing, so a corrected request with that key still applies', async () => {
    const { token } = await user();
    await add(token, randomUUID(), 15);
    const key = randomUUID();
    const over = await add(token, key, 10); // 25 > 20 per dish: CART_LIMIT
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('CART_LIMIT');
    expect(await cartQuantity(token)).toEqual([15]);
    const fixed = await add(token, key, 5);
    expect(fixed.status).toBe(200);
    expect(await cartQuantity(token)).toEqual([20]);
  });

  it('expired records are purged; the purge never removes live records', async () => {
    const { token, uid } = await user();
    const key = randomUUID();
    await add(token, key);
    h.clock.advance(23 * 3_600_000);
    await h.services.idempotency.purgeExpired();
    const live = await h.db.sql<{ n: number }[]>`
      select count(*)::int as n from idempotency_keys where user_id = ${uid}`;
    expect(live[0]?.n).toBe(1);
    h.clock.advance(2 * 3_600_000);
    expect(await h.services.idempotency.purgeExpired()).toBeGreaterThanOrEqual(1);
    const gone = await h.db.sql<{ n: number }[]>`
      select count(*)::int as n from idempotency_keys where user_id = ${uid}`;
    expect(gone[0]?.n).toBe(0);
    // After expiry the key is a new request again.
    await add(token, key);
    expect(await cartQuantity(token)).toEqual([2]);
  });

  it('a malformed key is a validation error', async () => {
    const { token } = await user();
    const r = await add(token, 'short'); // deliberately malformed (too short)
    expect(r.status).toBe(400);
    expect(await cartQuantity(token)).toEqual([]);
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

describe('FI-10: an expired lease and overlapping turns (K-04, fixed in V2.3)', () => {
  it('a turn whose lease expired and was taken over cannot commit; the current holder can', async () => {
    const { uid, conv } = await user();
    const a = await g.store.lock(uid, conv, 1_000);
    h.clock.advance(2_000); // turn A outlives its lease
    const b = await g.store.lock(uid, conv, 60_000); // turn B legitimately takes the lease
    expect(b.lease.epoch).toBeGreaterThan(a.lease.epoch);
    await expect(g.store.saveState(a, initialState())).rejects.toMatchObject({
      reason: 'CONVERSATION_LEASE_LOST',
    });
    await expect(g.store.appendUser(a, 'late')).rejects.toMatchObject({
      reason: 'CONVERSATION_LEASE_LOST',
    });
    await expect(g.store.saveState(b, initialState())).resolves.toBeUndefined();
    await g.store.release(a); // A's late release must not free B's lease
    await expect(g.store.lock(uid, conv, 60_000)).rejects.toMatchObject({
      reason: 'CONVERSATION_BUSY',
    });
    expect(await g.store.renew(a, 60_000)).toBe(false);
    expect(await g.store.renew(b, 60_000)).toBe(true);
    await g.store.release(b);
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
    expect(results[1]?.status).toBe('fulfilled'); // and it is the current holder's
    await g.store.release(b);
  });

  it("a stale turn's side effects are fenced too: cart writes over MCP and in process, and the vault", async () => {
    const { uid, conv, token } = await user();
    const a = await g.store.lock(uid, conv, 1_000);
    const staleToken = await h.services.auth.issueToken(uid, 'genie', { fence: fenceOf(a) });
    h.clock.advance(2_000);
    const b = await g.store.lock(uid, conv, 60_000);

    // Over MCP, with the stale turn's lease-bound token.
    const session = await GenieMcpSession.open({
      url: `${base.url}/mcp`,
      token: staleToken.token,
      timeoutMs: 10_000,
      held: null,
    });
    const r = await session.callModelTool('add_to_cart', { dish_id: BOWL, quantity: 1 });
    await session.close();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.code).toBe('CONVERSATION_LEASE_LOST');
    // In process (the agent's direct dependencies run under the turn's fence).
    await expect(
      runFenced(fenceOf(a), () =>
        h.services.carts.mutate(uid, {
          dish_id: BOWL,
          quantity: 1,
          mode: 'add',
          replace_cart: false,
        }),
      ),
    ).rejects.toMatchObject({ reason: 'CONVERSATION_LEASE_LOST' });
    await expect(runFenced(fenceOf(a), () => g.vault.drop(uid, conv))).rejects.toMatchObject({
      reason: 'CONVERSATION_LEASE_LOST',
    });
    expect(await cartQuantity(token)).toEqual([]);

    // The current holder's token works.
    const live = await h.services.auth.issueToken(uid, 'genie', { fence: fenceOf(b) });
    const s2 = await GenieMcpSession.open({
      url: `${base.url}/mcp`,
      token: live.token,
      timeoutMs: 10_000,
      held: null,
    });
    const ok = await s2.callModelTool('add_to_cart', { dish_id: BOWL, quantity: 1 });
    await s2.close();
    expect(ok.ok).toBe(true);
    expect(await cartQuantity(token)).toEqual([1]);
    await g.store.release(b);
  });

  it('a turn that loses its lease is cancelled by the heartbeat and saves nothing', async () => {
    const { uid, conv, token } = await user();
    const saved = { ...DEFAULT_LIMITS };
    // A short lease so the heartbeat runs during the test.
    Object.assign(DEFAULT_LIMITS, { leaseMs: 300 });
    g.restart();
    try {
      llm.script({ hang: true });
      const events: GenieEvent[] = [];
      const before = llm.calls.length; // calls accumulate across tests
      const running = g.agent.sendMessage(uid, conv, 'add a bowl', (e) => events.push(e));
      await waitFor(() => llm.calls.length > before);
      // Another process takes the conversation over (its lease expired from that process's view).
      await h.db.sql`update genie_conversations set lease_token = gen_random_uuid(),
        lease_epoch = lease_epoch + 1 where id = ${conv}`;
      await expect(running).rejects.toBeDefined();
      expect(of(events, 'done')).toHaveLength(0);
      expect(await cartQuantity(token)).toEqual([]);
      const msgs = await h.db.sql<{ n: number }[]>`
        select count(*)::int as n from genie_messages where conversation_id = ${conv} and role = 'assistant'`;
      expect(msgs[0]?.n).toBe(0);
    } finally {
      Object.assign(DEFAULT_LIMITS, saved);
      g.restart();
      await h.db
        .sql`update genie_conversations set lease_token = null, busy_until = null where id = ${conv}`;
    }
  });

  it('a crashed holder is taken over once its lease expires, with a higher epoch', async () => {
    const { uid, conv } = await user();
    const crashed = await g.store.lock(uid, conv, 30_000);
    await expect(g.store.lock(uid, conv, 30_000)).rejects.toMatchObject({
      reason: 'CONVERSATION_BUSY',
    });
    h.clock.advance(30_001);
    llm.script({ text: 'Hello again.' });
    const next = await turn(uid, conv, 'hello');
    expect(said(next)).toMatch(/Hello again/);
    const [row] = await h.db.sql<{ epoch: string }[]>`
      select lease_epoch::text as epoch from genie_conversations where id = ${conv}`;
    expect(Number(row?.epoch)).toBeGreaterThan(crashed.lease.epoch);
  });
});
