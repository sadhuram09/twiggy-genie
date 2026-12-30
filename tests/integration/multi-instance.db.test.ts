import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { defaultRateLimits } from '../../src/server/auth/rate-limit.js';
import { initialState } from '../../src/server/genie/state.js';
import type { GenieEvent } from '../../src/shared/genie-events.js';
import { ScriptedModel } from '../helpers/mock-llm.js';
import type { Harness } from './commerce-harness.js';
import {
  addSyntheticRestaurant,
  call,
  createHarness,
  evalToken,
  generousLimits,
  userIdOf,
} from './commerce-harness.js';

/**
 * V2.3: two independent application instances (each with its own connection pool, agent, MCP
 * endpoint and HTTP server) on one PostgreSQL database, as two processes behind a load
 * balancer. Nothing is shared between them except the database and the vault keys.
 */

const llmA = new ScriptedModel();
const llmB = new ScriptedModel();
let a: Harness;
let b: Harness;
let urlA: { url: string; close(): Promise<void> };
let urlB: { url: string; close(): Promise<void> };

const R = 'R993';
const BOWL = 'D9931'; // ₹150

beforeAll(async () => {
  a = await createHarness({ genie: { model: llmA.model } });
  await addSyntheticRestaurant(a, R, [{ id: BOWL, pricePaise: 15_000 }]);
  await a.catalog.load();
  // Instance B: same database and clock, its own everything else. Its shared limiters count in
  // the same table as A's (built on B's own pool).
  b = await createHarness({ genie: { model: llmB.model }, attachTo: a });
  urlA = await a.listen();
  urlB = await b.listen();
  a.genie!.setBaseUrl(urlA.url);
  b.genie!.setBaseUrl(urlB.url);
}, 120_000);

afterAll(async () => {
  await urlA.close();
  await urlB.close();
  await b.close();
  await a.close();
});

beforeEach(() => {
  llmA.clear();
  llmB.clear();
});

async function user() {
  const token = await evalToken(a);
  const uid = await userIdOf(a, token);
  const conv = (await a.genie!.store.create(uid)).id;
  return { token, uid, conv };
}

async function post(base: string, token: string, conv: string, message: string, key?: string) {
  const res = await fetch(`${base}/api/genie/conversations/${conv}/messages`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: JSON.stringify({ message }),
  });
  return { status: res.status, text: await res.text() };
}

const cart = async (token: string) =>
  ((await call(a, 'GET', '/api/cart', { token })).body.cart.lines as { quantity: number }[]).map(
    (l) => l.quantity,
  );

const of = <T extends GenieEvent['type']>(events: GenieEvent[], type: T) =>
  events.filter((e): e is Extract<GenieEvent, { type: T }> => e.type === type);

async function waitFor(check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('two instances, one conversation', () => {
  it('a message on instance B while A runs a turn is refused (busy); only one model turn runs', async () => {
    const { token, conv } = await user();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    llmA.script({ gate, then: { text: 'Done on A.' } });
    llmB.script({ text: 'Done on B.' });
    const callsA = llmA.calls.length; // calls accumulate across tests
    const callsB = llmB.calls.length;
    const onA = post(urlA.url, token, conv, 'hello from A');
    await waitFor(() => llmA.calls.length > callsA);
    const onB = await post(urlB.url, token, conv, 'hello from B');
    open();
    const resultA = await onA;
    expect(resultA.text).toContain('Done on A.');
    expect(onB.text).toContain('CONVERSATION_BUSY');
    expect(llmB.calls).toHaveLength(callsB);
  });

  it('a retry of the same keyed message on the other instance replays it, without a model call there', async () => {
    const { token, conv } = await user();
    llmA.script(
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'add' } }] },
      { text: 'Added one bowl.' },
    );
    const key = randomUUID();
    await post(urlA.url, token, conv, 'add one bowl', key);
    const callsB = llmB.calls.length;
    llmB.script(
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'add' } }] },
      { text: 'Added one bowl.' },
    );
    const retry = await post(urlB.url, token, conv, 'add one bowl', key);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain('"replayed":true');
    expect(llmB.calls).toHaveLength(callsB);
    expect(await cart(token)).toEqual([1]);
  });

  it('instance A dies mid-turn: B takes over after the lease expires, and A can no longer write', async () => {
    const { token, uid, conv } = await user();
    const dead = await a.genie!.store.lock(uid, conv, 30_000); // A holds the lease, then "crashes"
    const busy = await post(urlB.url, token, conv, 'are you there?');
    expect(busy.text).toContain('CONVERSATION_BUSY');
    a.clock.advance(30_001); // the lease is not renewed: it expires
    llmB.script({ text: 'B here.' });
    const taken = await post(urlB.url, token, conv, 'are you there?');
    expect(taken.text).toContain('B here.');
    await expect(a.genie!.store.saveState(dead, initialState())).rejects.toMatchObject({
      reason: 'CONVERSATION_LEASE_LOST',
    });
    const assistant = await a.db.sql<{ content: string }[]>`
      select content from genie_messages where conversation_id = ${conv} and role = 'assistant'`;
    expect(assistant.map((m) => m.content)).toEqual(['B here.']);
  });
});

describe('two instances, one pending order', () => {
  it('approving the same preview on both instances at once places exactly one order', async () => {
    const { uid, conv } = await user();
    llmA.script(
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'set' } }] },
      { calls: [{ name: 'preview_order', args: {} }] },
      { text: 'Confirm?' },
    );
    const events: GenieEvent[] = [];
    await a.genie!.agent.sendMessage(uid, conv, 'order the bowl', (e) => events.push(e));
    const actionId = of(events, 'preview')[0]!.action_id;
    const press = (h: Harness) => {
      const out: GenieEvent[] = [];
      return h
        .genie!.agent.resolveAction(uid, conv, actionId, 'approve', (e) => out.push(e))
        .then(
          () => out,
          (error: unknown) => error,
        );
    };
    const results = await Promise.all([press(a), press(b), press(a), press(b)]);
    const placed = results.filter(
      (r) => Array.isArray(r) && of(r as GenieEvent[], 'order-placed').length > 0,
    );
    expect(placed.length).toBeGreaterThanOrEqual(1);
    const rows = await a.db.sql`select id from orders where user_id = ${uid}`;
    expect(rows).toHaveLength(1);
  });

  it('a keyed approval retried on the other instance replays the placed order (no second order)', async () => {
    const { token, uid, conv } = await user();
    llmA.script(
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'set' } }] },
      { calls: [{ name: 'preview_order', args: {} }] },
      { text: 'Confirm?' },
    );
    const events: GenieEvent[] = [];
    await a.genie!.agent.sendMessage(uid, conv, 'order the bowl', (e) => events.push(e));
    const actionId = of(events, 'preview')[0]!.action_id;
    const key = randomUUID(); // one approval, delivered to both instances
    const approve = (base: string) =>
      fetch(`${base}/api/genie/conversations/${conv}/actions/${actionId}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify({ decision: 'approve' }),
      }).then(async (r) => ({
        status: r.status,
        body: (await r.json()) as { events: GenieEvent[]; replayed?: boolean },
      }));
    const first = await approve(urlA.url);
    const second = await approve(urlB.url);
    expect(of(first.body.events, 'order-placed')).toHaveLength(1);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(of(second.body.events, 'order-placed')[0]?.order.order_id).toBe(
      of(first.body.events, 'order-placed')[0]?.order.order_id,
    );
    expect(await a.db.sql`select id from orders where user_id = ${uid}`).toHaveLength(1);
    // No raw confirmation id is ever stored in an idempotency record.
    const stored = await a.db.sql<{ t: string }[]>`
      select response::text as t from idempotency_keys where user_id = ${uid}`;
    for (const r of stored) expect(r.t).not.toMatch(/cnf_[A-Za-z0-9_-]{10,}/);
  });
});

describe('two instances, one cart', () => {
  it('50 concurrent deliveries of one keyed add, split across both instances, increment once', async () => {
    const { token } = await user();
    const key = randomUUID(); // one add, delivered 50 times
    const send = (h: Harness) =>
      call(h, 'POST', '/api/cart/items', {
        token,
        headers: { 'idempotency-key': key },
        body: { dish_id: BOWL, quantity: 1, mode: 'add' },
      });
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => send(i % 2 ? a : b)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await cart(token)).toEqual([1]);
  });
});

describe('shared rate limits across instances', () => {
  it('a per-user Genie turn limit of 4 holds across both instances (no instance multiplies it)', async () => {
    // Two more instances whose limiters live in PostgreSQL, each on its own pool.
    const mk = (h: Harness) => ({
      ...generousLimits(),
      genieTurnsPerUser: defaultRateLimits({
        shared: { db: h.db, nowMs: () => a.clock.now().getTime() },
        genieTurnsPerHour: 4,
      }).genieTurnsPerUser,
    });
    const c = await createHarness({ genie: { model: llmA.model }, attachTo: a, limits: mk(a) });
    const d = await createHarness({ genie: { model: llmB.model }, attachTo: a, limits: mk(b) });
    try {
      const { token, conv } = await user();
      const press = (h: Harness) =>
        call(h, 'POST', `/api/genie/conversations/${conv}/preview`, { token, body: {} });
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) statuses.push((await press(i % 2 ? c : d)).status);
      expect(statuses.filter((s) => s !== 429)).toHaveLength(4);
      expect(statuses.slice(4).every((s) => s === 429)).toBe(true);
    } finally {
      await c.close();
      await d.close();
    }
  });
});
