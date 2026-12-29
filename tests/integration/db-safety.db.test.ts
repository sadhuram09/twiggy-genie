import { createHash, createHmac } from 'node:crypto';

import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  limiterHashKey,
  PgRateLimiter,
  purgeRateLimitBuckets,
} from '../../src/server/auth/rate-limit.js';
import { withTx } from '../../src/server/commerce/context.js';
import { createCommerceServices } from '../../src/server/commerce/index.js';
import { createDatabase } from '../../src/server/db/client.js';
import { testDatabaseUrl } from './db-helpers.js';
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
 * V2.3 connection and transaction safety, and the shared rate limiter. Deterministic: real
 * PostgreSQL, server-side timeouts set low, and contention created from a separate connection.
 */

let h: Harness;
const R = 'R994';
const BOWL = 'D9941';

const TIMEOUTS = {
  statementTimeoutMs: 400,
  lockTimeoutMs: 300,
  idleInTransactionTimeoutMs: 600,
  acquireTimeoutMs: 300,
};

beforeAll(async () => {
  h = await createHarness({ dbTimeouts: TIMEOUTS });
  await addSyntheticRestaurant(h, R, [{ id: BOWL, pricePaise: 15_000 }]);
  await h.catalog.load();
}, 120_000);

afterAll(async () => {
  await h.close();
});

const admin = () => postgres(testDatabaseUrl, { max: 1, onnotice: () => undefined });

async function cart(token: string): Promise<number[]> {
  const lines = (await call(h, 'GET', '/api/cart', { token })).body.cart.lines as {
    quantity: number;
  }[];
  return lines.map((l) => l.quantity);
}

describe('server-side timeouts: nothing waits indefinitely, and a timed-out transaction is a known rollback', () => {
  it('a statement over the statement timeout is cancelled: 503, retryable, rolled back', async () => {
    await expect(
      withTx(h.db, async (tx) => {
        await tx.execute(sql`select pg_sleep(2)`);
      }),
    ).rejects.toMatchObject({
      reason: 'SERVICE_UNAVAILABLE',
      retryable: true,
      details: { rolled_back: true },
    });
  });

  it('a cart change blocked by another transaction’s row lock gives up after the lock timeout and changes nothing', async () => {
    const token = await evalToken(h);
    const uid = await userIdOf(h, token);
    await call(h, 'POST', '/api/cart/items', {
      token,
      body: { dish_id: BOWL, quantity: 1, mode: 'set' },
    });
    const other = admin();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = other.begin(async (tx) => {
      await tx`select id from carts where user_id = ${uid} for update`;
      locked();
      await held;
    });
    await isLocked;
    try {
      const blocked = await call(h, 'POST', '/api/cart/items', {
        token,
        body: { dish_id: BOWL, quantity: 1, mode: 'add' },
      });
      expect(blocked.status).toBe(503);
      expect(blocked.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(blocked.body.error.retryable).toBe(true);
    } finally {
      release();
      await holder;
      await other.end({ timeout: 1 });
    }
    expect(await cart(token)).toEqual([1]); // the blocked change was rolled back
    const retried = await call(h, 'POST', '/api/cart/items', {
      token,
      body: { dish_id: BOWL, quantity: 1, mode: 'add' },
    });
    expect(retried.status).toBe(200);
    expect(await cart(token)).toEqual([2]);
  });

  it('a transaction left idle is ended by the server, and its connection is not lost to the pool', async () => {
    const own = createDatabase(testDatabaseUrl, { max: 2, timeouts: TIMEOUTS });
    try {
      await own.sql`create table if not exists v23_idle_probe (n int)`;
      await expect(
        withTx(own, async (tx) => {
          await tx.execute(sql`insert into v23_idle_probe values (1)`);
          // Idle in transaction well beyond the limit: the server ends it; COMMIT then fails.
          await new Promise((r) => setTimeout(r, 1_500));
        }),
      ).rejects.toMatchObject({
        reason: 'SERVICE_UNAVAILABLE',
        retryable: true,
        details: { rolled_back: true },
      });
      const [row] = await own.sql<{ n: number }[]>`select count(*)::int as n from v23_idle_probe`;
      expect(row?.n).toBe(0); // a known rollback really was rolled back
      for (let i = 0; i < 5; i++) await own.sql`select 1`; // the pool still serves requests
      await own.sql`drop table v23_idle_probe`;
    } finally {
      await own.close();
    }
  });

  it('waiting for a pooled connection is bounded, and the abandoned transaction never runs later', async () => {
    const small = createDatabase(testDatabaseUrl, { max: 1, timeouts: TIMEOUTS });
    try {
      await small.sql`create table if not exists v23_acquire_probe (n int)`;
      const busy = small.sql`select pg_sleep(0.35)`.execute(); // holds the only connection
      await expect(
        withTx(small, async (tx) => {
          await tx.execute(sql`insert into v23_acquire_probe values (1)`);
        }),
      ).rejects.toMatchObject({ reason: 'SERVICE_UNAVAILABLE', details: { rolled_back: true } });
      await busy;
      await new Promise((r) => setTimeout(r, 200)); // the queued transaction got its turn by now
      const [row] = await small.sql<
        { n: number }[]
      >`select count(*)::int as n from v23_acquire_probe`;
      expect(row?.n).toBe(0);
      await small.sql`drop table v23_acquire_probe`;
    } finally {
      await small.close();
    }
  });
});

describe('O-01: requests that race a connection reset are never a non-retryable 500', () => {
  it('after every connection is killed, reads answer 200 (one safe retry) or a retryable 503', async () => {
    const token = await evalToken(h);
    await Promise.all(Array.from({ length: 12 }, () => h.db.sql`select pg_sleep(0.02)`));
    const killer = admin();
    await killer`select pg_terminate_backend(pid) from pg_stat_activity
                 where datname = current_database() and pid <> pg_backend_pid()
                   and backend_type = 'client backend'`;
    await killer.end({ timeout: 1 });
    await new Promise((r) => setTimeout(r, 100)); // let the resets reach the client (as FI-07)
    const results = await Promise.all(
      Array.from({ length: 20 }, () => call(h, 'GET', '/api/cart', { token })),
    );
    for (const r of results) {
      if (r.status !== 200) {
        expect(r.status).toBe(503);
        expect(r.body.error.retryable).toBe(true);
      }
    }
    // Drain so later tests start with live connections.
    for (let i = 0; i < 3; i++)
      await Promise.allSettled(Array.from({ length: 12 }, () => h.db.sql`select 1`));
  });
});

describe('shared rate limiter (PostgreSQL)', () => {
  it('counts exactly across two connection pools hit concurrently', async () => {
    const other = createDatabase(testDatabaseUrl, { max: 6 });
    try {
      const now = () => 1_700_000_000_000;
      const l1 = new PgRateLimiter(h.db, 'probe_exact', 50, 60_000, now);
      const l2 = new PgRateLimiter(other, 'probe_exact', 50, 60_000, now);
      const results = await Promise.all(
        Array.from({ length: 200 }, (_, i) => (i % 2 ? l1 : l2).hit('same-key')),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(50);
      expect(results.filter((r) => !r.ok).every((r) => r.retryAfterSeconds >= 1)).toBe(true);
    } finally {
      await other.close();
    }
  });

  it('keys are independent (one user cannot use up another’s budget) and windows roll over', async () => {
    let t = 1_800_000_000_000;
    const l = new PgRateLimiter(h.db, 'probe_isolation', 2, 60_000, () => t);
    expect((await l.hit('user-a')).ok).toBe(true);
    expect((await l.hit('user-a')).ok).toBe(true);
    expect((await l.hit('user-a')).ok).toBe(false);
    expect((await l.hit('user-b')).ok).toBe(true);
    t += 60_000;
    expect((await l.hit('user-a')).ok).toBe(true);
  });

  it('stores digests only, never the raw key (an e-mail address or IP)', async () => {
    const l = new PgRateLimiter(h.db, 'probe_privacy', 5, 60_000);
    await l.hit('person@example.com');
    const rows = await h.db.sql<{ k: string }[]>`
      select encode(key_hash, 'escape') as k from rate_limit_buckets where name = 'probe_privacy'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.k).not.toContain('person@example.com');
    const dump = await h.db.sql<
      { t: string }[]
    >`select row_to_json(b)::text as t from rate_limit_buckets b`;
    for (const r of dump) expect(r.t).not.toContain('person@example.com');
  });

  it('with a server secret the stored digest is an HMAC, not a guessable plain hash', async () => {
    const secret = limiterHashKey(Buffer.alloc(32, 7));
    const l = new PgRateLimiter(h.db, 'probe_hmac', 5, 60_000, Date.now, secret);
    await l.hit('203.0.113.9');
    const [row] = await h.db.sql<{ k: Buffer }[]>`
      select key_hash as k from rate_limit_buckets where name = 'probe_hmac'`;
    const material = 'probe_hmac\u0000203.0.113.9';
    expect(row!.k.equals(createHash('sha256').update(material, 'utf8').digest())).toBe(false);
    expect(row!.k.equals(createHmac('sha256', secret).update(material, 'utf8').digest())).toBe(
      true,
    );
    // Instances sharing the secret count together.
    const other = new PgRateLimiter(h.db, 'probe_hmac', 5, 60_000, Date.now, secret);
    await other.hit('203.0.113.9');
    const [count] = await h.db.sql<{ hits: number }[]>`
      select hits from rate_limit_buckets where name = 'probe_hmac'`;
    expect(count?.hits).toBe(2);
  });

  it('expired windows are deleted in batches; current ones are kept', async () => {
    const t0 = 1_900_000_000_000;
    const old = new PgRateLimiter(h.db, 'probe_purge', 5, 60_000, () => t0);
    for (let i = 0; i < 30; i++) await old.hit(`k${i}`);
    const live = new PgRateLimiter(h.db, 'probe_purge', 5, 60_000, () => t0 + 120_000);
    await live.hit('k0');
    const removed = await purgeRateLimitBuckets(h.db, t0 + 120_000, 7);
    expect(removed).toBeGreaterThanOrEqual(30);
    const [row] = await h.db.sql<{ n: number }[]>`
      select count(*)::int as n from rate_limit_buckets where name = 'probe_purge'`;
    expect(row?.n).toBe(1);
  });

  it('authentication with the database unreachable is a retryable 503, never a 500', async () => {
    const down = createDatabase('postgres://nobody:nothing@127.0.0.1:1/none', { max: 1 });
    try {
      const { auth } = createCommerceServices({ db: down, catalog: h.catalog, clock: h.clock.now });
      await expect(auth.authenticate(`tg_${'a'.repeat(43)}`)).rejects.toMatchObject({
        reason: 'SERVICE_UNAVAILABLE',
        retryable: true,
        details: { rolled_back: true },
      });
    } finally {
      await down.close();
    }
  });

  it('fails CLOSED when its database is unreachable: login and MCP answer 503, never unlimited', async () => {
    const down = createDatabase('postgres://nobody:nothing@127.0.0.1:1/none', { max: 1 });
    const limits = {
      ...generousLimits(),
      loginPerIp: new PgRateLimiter(down, 'login_ip', 30, 60_000),
      mcpPerToken: new PgRateLimiter(down, 'mcp_token', 300, 60_000),
    };
    const broken = await createHarness({ attachTo: h, limits });
    try {
      const login = await call(broken, 'POST', '/api/auth/login', {
        headers: { origin: 'http://localhost' },
        body: { email: 'someone@example.com', password: 'not-the-password-1' },
      });
      expect(login.status).toBe(503);
      expect(login.body.error.retryable).toBe(true);
      const token = await evalToken(broken);
      const mcp = await broken.app.request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(mcp.status).toBe(503);
    } finally {
      await broken.close();
      await down.close();
    }
  });
});
