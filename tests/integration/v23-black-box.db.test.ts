import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ScriptedModel } from '../helpers/mock-llm.js';
import type { Harness } from './commerce-harness.js';
import {
  addSyntheticRestaurant,
  call,
  createHarness,
  evalToken,
  userIdOf,
} from './commerce-harness.js';

/**
 * V2.3 black-box regressions for K-02, K-03 and K-04. They use only the HTTP API, the database
 * and harness features that already existed in V2.2, so the same file runs unchanged against
 * V2.2 (where the K-02/K-03/K-04 tests fail) and V2.3 (where they pass). See
 * docs/v2/V2_3_DISTRIBUTED_STATE.md §9.
 */

const llm = new ScriptedModel();
let h: Harness;
let server: { url: string; close(): Promise<void> };
const R = 'R995';
const BOWL = 'D9951';

beforeAll(async () => {
  h = await createHarness({ genie: { model: llm.model } });
  await addSyntheticRestaurant(h, R, [{ id: BOWL, pricePaise: 15_000 }]);
  await h.catalog.load();
  server = await h.listen();
  h.genie!.setBaseUrl(server.url);
}, 120_000);

afterAll(async () => {
  await server.close();
  await h.close();
});

beforeEach(() => {
  llm.clear();
});

async function user() {
  const token = await evalToken(h);
  const uid = await userIdOf(h, token);
  const conv = (await h.genie!.store.create(uid)).id;
  return { token, uid, conv };
}

const cart = async (token: string) =>
  ((await call(h, 'GET', '/api/cart', { token })).body.cart.lines as { quantity: number }[]).map(
    (l) => l.quantity,
  );

const addKeyed = (token: string, key: string, quantity = 1) =>
  call(h, 'POST', '/api/cart/items', {
    token,
    headers: { 'idempotency-key': key },
    body: { dish_id: BOWL, quantity, mode: 'add' },
  });

async function message(token: string, conv: string, text: string, key?: string) {
  const res = await fetch(`${server.url}/api/genie/conversations/${conv}/messages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: JSON.stringify({ message: text }),
  });
  return { status: res.status, text: await res.text() };
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('K-03: REST cart mutations with an Idempotency-Key', () => {
  it('a retry of the same keyed add (its first response lost) is applied once', async () => {
    const { token } = await user();
    const retryKey = randomUUID();
    expect((await addKeyed(token, retryKey)).status).toBe(200);
    expect((await addKeyed(token, retryKey)).status).toBe(200);
    expect(await cart(token)).toEqual([1]);
  });

  it('20 concurrent deliveries of one keyed add increment once', async () => {
    const { token } = await user();
    const concurrentKey = randomUUID();
    await Promise.all(Array.from({ length: 20 }, () => addKeyed(token, concurrentKey)));
    expect(await cart(token)).toEqual([1]);
  });

  it('reusing a key for a different change is refused and changes nothing', async () => {
    const { token } = await user();
    const conflictKey = randomUUID();
    await addKeyed(token, conflictKey, 1);
    const reused = await addKeyed(token, conflictKey, 3);
    expect(reused.status).toBe(422);
    expect(await cart(token)).toEqual([1]);
  });
});

describe('K-02: Genie messages with an Idempotency-Key', () => {
  it('a retry of a completed keyed message runs no second model turn and repeats no tool call', async () => {
    const { token, conv } = await user();
    const turn = () => [
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'add' } }] },
      { text: 'Added one bowl.' },
    ];
    llm.script(...turn(), ...turn()); // enough for a second run, if one (wrongly) happens
    const genieKey = randomUUID();
    await message(token, conv, 'add one bowl', genieKey);
    const calls = llm.calls.length;
    const retry = await message(token, conv, 'add one bowl', genieKey);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain('Added one bowl.');
    expect(llm.calls.length).toBe(calls);
    expect(await cart(token)).toEqual([1]);
    const users = await h.db.sql`
      select id from genie_messages where conversation_id = ${conv} and role = 'user'`;
    expect(users).toHaveLength(1);
  });
});

describe('K-04: a turn whose conversation was taken over', () => {
  it('cannot change the cart or save its reply after another worker took over', async () => {
    const { token, conv } = await user();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    llm.script(
      // Turn A stalls in the model call, past the end of its lease.
      {
        gate,
        then: {
          calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 5, mode: 'add' } }],
        },
      },
      { text: 'Turn B took over.' }, // turn B
      { text: 'Turn A finished late.' }, // turn A, after its tool call
    );
    const before = llm.calls.length;
    const a = message(token, conv, 'add five bowls');
    await waitFor(() => llm.calls.length > before);
    h.clock.advance(10 * 60_000); // A's lease has expired (V2.2 and V2.3 lease lengths alike)
    const b = await message(token, conv, 'hello');
    expect(b.text).toContain('Turn B took over.');
    open();
    await a;
    expect(await cart(token)).toEqual([]); // the stale turn's add was refused
    const replies = await h.db.sql<{ content: string }[]>`
      select content from genie_messages
      where conversation_id = ${conv} and role = 'assistant' order by created_at`;
    expect(replies.map((m) => m.content)).toEqual(['Turn B took over.']);
  });
});

describe('V2.2 regressions (pass on both)', () => {
  it('approving the same preview twice places one order', async () => {
    const { token, uid, conv } = await user();
    llm.script(
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'set' } }] },
      { calls: [{ name: 'preview_order', args: {} }] },
      { text: 'Confirm?' },
    );
    const first = await message(token, conv, 'order the bowl');
    const actionId = /"action_id":"([^"]+)"/.exec(first.text)?.[1];
    expect(actionId).toBeDefined();
    const approve = () =>
      call(h, 'POST', `/api/genie/conversations/${conv}/actions/${actionId}`, {
        token,
        body: { decision: 'approve' },
      });
    await Promise.all([approve(), approve()]);
    await approve();
    expect(await h.db.sql`select id from orders where user_id = ${uid}`).toHaveLength(1);
  });
});
