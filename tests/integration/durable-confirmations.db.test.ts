import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createCommerceServices } from '../../src/server/commerce/index.js';
import { createDatabase } from '../../src/server/db/client.js';
import { VaultKeyRing } from '../../src/server/genie/vault-crypto.js';
import { DurableVault } from '../../src/server/genie/vault.js';
import type { GenieEvent } from '../../src/shared/genie-events.js';
import { ScriptedModel } from '../helpers/mock-llm.js';
import type { GenieHarness, Harness } from './commerce-harness.js';
import {
  addSyntheticRestaurant,
  call,
  createHarness,
  evalToken,
  userIdOf,
} from './commerce-harness.js';
import { testDatabaseUrl } from './db-helpers.js';

/**
 * V2.2 durable confirmations (docs/v2/V2_2_DURABLE_CONFIRMATIONS.md): real PostgreSQL, the real
 * /mcp endpoint over HTTP, the production agent with a scripted model, and simulated restarts
 * (a fresh agent and vault instance on the same database).
 */

const llm = new ScriptedModel();
let h: Harness;
let g: GenieHarness;
let base: { url: string; close(): Promise<void> };

const R = 'R991';
const BOWL = 'D9911'; // ₹150
const SIDE = 'D9912'; // ₹60
const MINUTE = 60_000;

beforeAll(async () => {
  h = await createHarness({ genie: { model: llm.model } });
  g = h.genie!;
  await addSyntheticRestaurant(h, R, [
    { id: BOWL, pricePaise: 15_000 },
    { id: SIDE, pricePaise: 6_000 },
  ]);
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

async function confirmationStatus(uid: string): Promise<string | undefined> {
  const [c] = await h.db.sql<{ status: string }[]>`
    select status from confirmations where user_id = ${uid} order by created_at desc limit 1`;
  return c?.status;
}

async function heldRows(conv: string) {
  return h.db.sql<
    {
      user_id: string;
      action_id: string;
      confirmation_row_id: string;
      key_id: string;
      iv: Buffer;
      sealed: Buffer;
    }[]
  >`select user_id, action_id, confirmation_row_id, key_id, iv, sealed
      from genie_held_confirmations where conversation_id = ${conv}`;
}

async function previewInChat(uid: string, conv: string): Promise<string> {
  llm.clear(); // a preview ends the turn before the scripted closing text is used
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

/** The raw confirmation id, read through trusted test access only (never from events). */
async function rawConfirmationId(uid: string, conv: string, actionId: string): Promise<string> {
  const entry = await g.vault.peek(uid, conv, actionId);
  expect(entry).not.toBeNull();
  return entry!.held.confirmationId;
}

/** Leaves the order committed with the outcome unknown to Genie (K-01 set-up). */
async function uncertainPlacement(uid: string, conv: string, actionId: string) {
  g.faults.lostPlaceReplies = 2;
  g.faults.outcomeFailures = 1;
  const events = await approve(uid, conv, actionId);
  expect(said(events)).toMatch(/couldn't confirm whether your order went through/);
  expect(await orders(uid)).toHaveLength(1);
}

describe('storage', () => {
  it('stores only ciphertext bound to plaintext identifiers; the reference matches the state', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    const raw = await rawConfirmationId(uid, conv, actionId);
    const [row] = await heldRows(conv);
    expect(row).toMatchObject({ user_id: uid, action_id: actionId, key_id: 'test' });
    expect(row!.iv).toHaveLength(12);
    expect(row!.sealed.includes(Buffer.from(raw))).toBe(false);
    expect(row!.sealed.includes(Buffer.from('cnf_'))).toBe(false);
    expect(row!.sealed.includes(Buffer.from('Place R991'))).toBe(false); // the preview card
    const { state } = await g.store.get(uid, conv);
    expect(state.pending).toMatchObject({ kind: 'final_order', id: actionId });
    expect(
      state.pending && 'confirmation_ref' in state.pending && state.pending.confirmation_ref,
    ).toBe(row!.confirmation_row_id);
    expect(JSON.stringify(state)).not.toContain(raw);
  });

  it('holds at most one entry per conversation: a new preview replaces it', async () => {
    const { uid, conv } = await user();
    await previewInChat(uid, conv);
    const second = await previewInChat(uid, conv);
    const rows = await heldRows(conv);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action_id).toBe(second);
  });

  it('purges expired entries, and deletes them with their conversation', async () => {
    const a = await user();
    await previewInChat(a.uid, a.conv);
    const b = await user();
    await previewInChat(b.uid, b.conv);
    await h.db.sql`delete from genie_conversations where id = ${b.conv}`;
    expect(await heldRows(b.conv)).toHaveLength(0);
    h.clock.advance(11 * MINUTE);
    try {
      expect(await g.vault.purgeExpired()).toBeGreaterThanOrEqual(1);
      expect(await heldRows(a.conv)).toHaveLength(0);
    } finally {
      h.clock.advance(-11 * MINUTE);
    }
  });

  it('every vault operation and the outcome check work with a single database connection', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    const entry = (await g.vault.peek(uid, conv, actionId))!;
    const small = createDatabase(testDatabaseUrl, { max: 1 });
    const within = <T>(p: Promise<T>) =>
      Promise.race([
        p,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), 5_000)),
      ]);
    try {
      const vault = new DurableVault(small, g.ring, h.clock.now);
      await within(vault.put(entry));
      expect((await within(vault.peek(uid, conv, actionId)))?.actionId).toBe(actionId);
      expect(await within(vault.heldFor(uid, conv))).not.toBeNull();
      const services = createCommerceServices({
        db: small,
        catalog: h.catalog,
        clock: h.clock.now,
        config: { simTimeScale: 0.1 },
      });
      const outcome = await within(
        services.checkout.confirmationOutcome(uid, entry.confirmationRef, { settle: false }),
      );
      expect(outcome.kind).toBe('pending');
      expect((await within(vault.take(uid, conv, actionId)))?.actionId).toBe(actionId);
      await within(vault.drop(uid, conv));
      await within(vault.purgeExpired());
    } finally {
      await small.close();
    }
  });
});

describe('restarts and uncertain outcomes', () => {
  it('restart before approval: two concurrent approvals place exactly one order', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    g.restart();
    const results = await Promise.allSettled([
      approve(uid, conv, actionId),
      approve(uid, conv, actionId),
    ]);
    const placed = results.filter(
      (r) => r.status === 'fulfilled' && of(r.value, 'order-placed').length === 1,
    );
    expect(placed).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.reason).toMatchObject({
      reason: expect.stringMatching(/CONVERSATION_BUSY|NO_PENDING_ACTION/),
    });
    expect(await orders(uid)).toHaveLength(1);
  });

  it('restart after placement: nothing stays held, the action is spent and the order is intact', async () => {
    const { uid, conv, token } = await user();
    const actionId = await previewInChat(uid, conv);
    const placed = of(await approve(uid, conv, actionId), 'order-placed')[0]!.order;
    expect(await heldRows(conv)).toHaveLength(0);
    g.restart();
    await expect(approve(uid, conv, actionId)).rejects.toThrow(/Nothing is waiting/);
    const res = await call(h, 'GET', `/api/orders/${placed.order_id}`, { token });
    expect(res.status).toBe(200);
    expect(await orders(uid)).toHaveLength(1);
  });

  it('commit followed by one lost response: the idempotent retry returns the same order', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    g.faults.lostPlaceReplies = 1;
    const events = await approve(uid, conv, actionId);
    const order = of(events, 'order-placed')[0]?.order;
    expect(order?.replayed).toBe(true);
    expect(order?.order_id).toBe((await orders(uid))[0]?.id);
    expect(await orders(uid)).toHaveLength(1);
  });

  it('duplicate recovery attempts after a restart report the one order and place nothing new', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    await uncertainPlacement(uid, conv, actionId);
    g.restart();
    const results = await Promise.allSettled([
      approve(uid, conv, actionId),
      approve(uid, conv, actionId),
    ]);
    const reported = results.filter(
      (r) => r.status === 'fulfilled' && of(r.value, 'order-placed').length === 1,
    );
    expect(reported).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'fulfilled') expect(said(r.value)).not.toMatch(/nothing was ordered/i);
    }
    expect(await orders(uid)).toHaveLength(1);
  });

  it('an order remains reported after its confirmation and the held entry have expired', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    await uncertainPlacement(uid, conv, actionId);
    h.clock.advance(15 * MINUTE);
    try {
      g.restart();
      const after = await approve(uid, conv, actionId);
      expect(said(after)).not.toMatch(/nothing was ordered/i);
      expect(of(after, 'order-placed')[0]?.order.order_id).toBe((await orders(uid))[0]?.id);
      expect(await orders(uid)).toHaveLength(1);
    } finally {
      h.clock.advance(-15 * MINUTE);
    }
  });

  it('an outcome check that keeps failing says the outcome is unknown, never "nothing was ordered"', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    await uncertainPlacement(uid, conv, actionId);
    g.restart({ vault: 'memory' }); // the held entry is gone too
    g.faults.outcomeFailures = 1;
    const after = await approve(uid, conv, actionId);
    expect(said(after)).toMatch(/couldn't confirm whether your order went through/);
    expect(said(after)).not.toMatch(/nothing was ordered/i);
    expect(of(after, 'error')[0]?.code).toBe('ORDER_OUTCOME_UNKNOWN');
    expect(await orders(uid)).toHaveLength(1);
  });

  it('declining after an uncertain placement reports the order instead of "not placed"', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    await uncertainPlacement(uid, conv, actionId);
    const events: GenieEvent[] = [];
    await g.agent.resolveAction(uid, conv, actionId, 'decline', (e) => events.push(e));
    expect(said(events)).not.toMatch(/have not placed/);
    expect(said(events)).toMatch(/did go through/);
    expect(of(events, 'order-placed')).toHaveLength(1);
    expect(await orders(uid)).toHaveLength(1);
  });
});

describe('invalid, expired and rolled-back confirmations', () => {
  it('modified cart after preview: nothing is ordered, and the confirmation is dead', async () => {
    const { uid, conv, token } = await user();
    const actionId = await previewInChat(uid, conv);
    const add = await call(h, 'POST', '/api/cart/items', {
      token,
      body: { dish_id: SIDE, quantity: 1, mode: 'add' },
    });
    expect(add.status).toBe(200);
    const events = await approve(uid, conv, actionId);
    expect(said(events)).toMatch(/Nothing was ordered/);
    expect(await orders(uid)).toHaveLength(0);
    expect(await heldRows(conv)).toHaveLength(0);
    expect(await confirmationStatus(uid)).toBe('superseded');
  });

  it('expired confirmation: nothing is ordered, and the database agrees', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    h.clock.advance(11 * MINUTE);
    try {
      const events = await approve(uid, conv, actionId);
      expect(of(events, 'error')[0]?.code).toBe('PREVIEW_EXPIRED');
      expect(said(events)).toMatch(/nothing was ordered/);
      expect(await orders(uid)).toHaveLength(0);
      expect(await confirmationStatus(uid)).toBe('superseded');
    } finally {
      h.clock.advance(-11 * MINUTE);
    }
  });

  it('a database rollback during placement orders nothing, and the confirmation can never place later', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    const raw = await rawConfirmationId(uid, conv, actionId);
    await h.db.sql.unsafe(`
      create or replace function v22_fail_order() returns trigger language plpgsql as $$
      begin raise exception 'injected failure'; end $$;
      create trigger v22_fail_order before insert on orders
        for each row execute function v22_fail_order();`);
    let events: GenieEvent[];
    try {
      events = await approve(uid, conv, actionId);
    } finally {
      await h.db.sql.unsafe(`
        drop trigger if exists v22_fail_order on orders;
        drop function if exists v22_fail_order();`);
    }
    expect(await orders(uid)).toHaveLength(0);
    expect(of(events, 'order-placed')).toHaveLength(0);
    // /mcp reports INTERNAL_ERROR ("do not assume the action happened or failed"). V1 replied
    // "Nothing was ordered" without checking; V2.2 says so only after withdrawing the
    // confirmation, so the statement stays true.
    expect(said(events)).toMatch(/Nothing was ordered/);
    expect(await confirmationStatus(uid)).toBe('superseded');
    await expect(h.services.checkout.place(uid, raw)).rejects.toMatchObject({
      code: 'CONFIRMATION_EXPIRED',
    });
    expect(await orders(uid)).toHaveLength(0);
  });
});

describe('tampering, keys and isolation', () => {
  const tamper: [string, (conv: string) => Promise<unknown>][] = [
    [
      'a flipped ciphertext byte',
      (conv) =>
        h.db.sql`update genie_held_confirmations
          set sealed = overlay(sealed placing decode(lpad(to_hex((get_byte(sealed, 0) # 1)), 2, '0'), 'hex') from 1 for 1)
          where conversation_id = ${conv}`,
    ],
    [
      'a flipped IV byte',
      (conv) =>
        h.db.sql`update genie_held_confirmations
          set iv = overlay(iv placing decode(lpad(to_hex((get_byte(iv, 0) # 1)), 2, '0'), 'hex') from 1 for 1)
          where conversation_id = ${conv}`,
    ],
    [
      'an extended expiry',
      (conv) =>
        h.db.sql`update genie_held_confirmations set expires_at = expires_at + interval '1 day'
          where conversation_id = ${conv}`,
    ],
    [
      'an unknown key id',
      (conv) =>
        h.db.sql`update genie_held_confirmations set key_id = 'other'
          where conversation_id = ${conv}`,
    ],
  ];
  for (const [name, apply] of tamper) {
    it(`${name}: the entry does not open, nothing is placed from it, and the claim is backed by the database`, async () => {
      const { uid, conv } = await user();
      const actionId = await previewInChat(uid, conv);
      const raw = await rawConfirmationId(uid, conv, actionId);
      await apply(conv);
      expect(await g.vault.peek(uid, conv, actionId)).toBeNull();
      const events = await approve(uid, conv, actionId);
      expect(of(events, 'order-placed')).toHaveLength(0);
      expect(said(events)).toMatch(/nothing was ordered/);
      expect(await orders(uid)).toHaveLength(0);
      expect(await confirmationStatus(uid)).toBe('superseded');
      expect(h.logs.some((l) => l.includes('genie vault entry unreadable'))).toBe(true);
      expect(h.logs.join('\n')).not.toContain(raw);
    });
  }

  it('a row copied to another user and conversation does not open there', async () => {
    const a = await user();
    const actionId = await previewInChat(a.uid, a.conv);
    const b = await user();
    await h.db.sql`
      insert into genie_held_confirmations
        (conversation_id, user_id, action_id, confirmation_row_id, key_id, iv, sealed, expires_at)
      select ${b.conv}, ${b.uid}, action_id, confirmation_row_id, key_id, iv, sealed, expires_at
        from genie_held_confirmations where conversation_id = ${a.conv}`;
    expect(await g.vault.peek(b.uid, b.conv, actionId)).toBeNull();
    expect(await g.vault.take(b.uid, b.conv, actionId)).toBeNull();
    expect(await g.vault.peek(a.uid, a.conv, actionId)).not.toBeNull(); // the owner's still opens
  });

  it('another user or conversation cannot take, peek or drop the entry', async () => {
    const a = await user();
    const actionId = await previewInChat(a.uid, a.conv);
    const b = await user();
    expect(await g.vault.take(b.uid, a.conv, actionId)).toBeNull();
    expect(await g.vault.take(a.uid, b.conv, actionId)).toBeNull();
    expect(await g.vault.peek(b.uid, a.conv, actionId)).toBeNull();
    expect(await g.vault.heldFor(b.uid, a.conv)).toBeNull();
    await g.vault.drop(b.uid, a.conv);
    expect(await g.vault.peek(a.uid, a.conv, actionId)).not.toBeNull();
  });

  it('the outcome check is scoped to the owner: another user reads "missing" and withdraws nothing', async () => {
    const a = await user();
    const actionId = await previewInChat(a.uid, a.conv);
    const ref = (await g.vault.peek(a.uid, a.conv, actionId))!.confirmationRef;
    const b = await user();
    expect(await h.services.checkout.confirmationOutcome(b.uid, ref, { settle: true })).toEqual({
      kind: 'none',
      reason: 'missing',
    });
    expect(await confirmationStatus(a.uid)).toBe('issued');
    expect(of(await approve(a.uid, a.conv, actionId), 'order-placed')).toHaveLength(1);
  });

  it('concurrent takes release the entry exactly once', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    const taken = await Promise.all(
      Array.from({ length: 6 }, () => g.vault.take(uid, conv, actionId)),
    );
    expect(taken.filter(Boolean)).toHaveLength(1);
  });

  it('a rotated key ring opens entries sealed under the previous key', async () => {
    const { uid, conv } = await user();
    const actionId = await previewInChat(uid, conv);
    const rotated = VaultKeyRing.parse(
      `next:${randomBytes(32).toString('base64')},test:${g.ring.key('test')!.toString('base64')}`,
      'next',
    );
    g.restart({ ring: rotated });
    expect(of(await approve(uid, conv, actionId), 'order-placed')).toHaveLength(1);
    expect(await orders(uid)).toHaveLength(1);
  });
});

describe('secrets', () => {
  it('the raw confirmation id never reaches events, logs, the model, stored conversation data or the API; the reference stays in state', async () => {
    const { uid, conv, token } = await user();
    const events: GenieEvent[] = [];
    llm.script(
      { calls: [{ name: 'add_to_cart', args: { dish_id: BOWL, quantity: 1, mode: 'set' } }] },
      { calls: [{ name: 'preview_order', args: {} }] },
      { text: 'Confirm?' },
    );
    await g.agent.sendMessage(uid, conv, 'order the bowl', (e) => events.push(e));
    const actionId = of(events, 'preview')[0]!.action_id;
    const entry = (await g.vault.peek(uid, conv, actionId))!;
    const raw = entry.held.confirmationId;
    const ref = entry.confirmationRef;
    g.restart();
    await g.agent.resolveAction(uid, conv, actionId, 'approve', (e) => events.push(e));
    expect(of(events, 'order-placed')).toHaveLength(1);

    const api = await call(h, 'GET', `/api/genie/conversations/${conv}`, { token });
    const [stored] = await h.db.sql<{ state: unknown }[]>`
      select state from genie_conversations where id = ${conv}`;
    const messages = await h.db.sql<{ content: string }[]>`
      select content from genie_messages where conversation_id = ${conv}`;
    const surfaces: Record<string, string> = {
      events: JSON.stringify(events),
      logs: h.logs.join('\n'),
      model: llm.seenText(),
      api: JSON.stringify(api.body),
      messages: JSON.stringify(messages),
      state: JSON.stringify(stored?.state),
    };
    for (const [name, text] of Object.entries(surfaces)) {
      expect(text.includes(raw), `${name} contains the confirmation id`).toBe(false);
      expect(/cnf_[A-Za-z0-9_-]{20,}/.test(text), `${name} contains a confirmation id`).toBe(false);
      if (name !== 'state') {
        expect(text.includes(ref), `${name} contains the confirmation reference`).toBe(false);
      }
    }
  });
});
