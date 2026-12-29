/**
 * V2.3 micro-benchmarks of the new distributed-state mechanisms (docs/v2/V2_3_DISTRIBUTED_STATE.md
 * §10). LOCAL ONLY: it refuses a non-loopback database. Prints one JSON line of latencies (ms).
 *
 *   tsx scripts/bench/v23-micro.ts --db postgres://tgtest@127.0.0.1:55432/twiggy_bench_test
 *
 * The database must be migrated (scripts/bench/v23-micro.sh creates a fresh one).
 */
import { parseArgs } from 'node:util';

import { sql } from 'drizzle-orm';

import {
  PgRateLimiter,
  purgeRateLimitBuckets,
  RateLimiter,
} from '../../src/server/auth/rate-limit.js';
import { withTx } from '../../src/server/commerce/context.js';
import { createCommerceServices } from '../../src/server/commerce/index.js';
import { createDatabase, SERVER_DB_TIMEOUTS } from '../../src/server/db/client.js';
import { runFenced } from '../../src/server/db/fence.js';
import type { LockedConversation } from '../../src/server/genie/store.js';
import { ConversationStore, fenceOf } from '../../src/server/genie/store.js';

const { values: arg } = parseArgs({
  options: { db: { type: 'string' }, n: { type: 'string', default: '2000' } },
});
if (!arg.db || !/^postgres:\/\/[^@]+@(127\.0\.0\.1|localhost):/.test(arg.db)) {
  console.error('--db must be a local PostgreSQL URL');
  process.exit(2);
}
const N = Number(arg.n);
const db = createDatabase(arg.db, { max: 10, timeouts: SERVER_DB_TIMEOUTS });

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p: number) => Number(s[Math.min(s.length - 1, Math.floor(p * s.length))]!.toFixed(3));
  return {
    n: s.length,
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    mean: Number((s.reduce((a, b) => a + b, 0) / s.length).toFixed(3)),
  };
}

/** `count` calls of `fn`, `concurrency` at a time; per-call latency samples. */
async function measure(count: number, concurrency: number, fn: (i: number) => Promise<unknown>) {
  const samples: number[] = [];
  let next = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < count) {
        const i = next++;
        const t = performance.now();
        await fn(i);
        samples.push(performance.now() - t);
      }
    }),
  );
  const seconds = (performance.now() - t0) / 1000;
  return { ...stats(samples), per_second: Math.round(count / seconds) };
}

const out: Record<string, unknown> = { n: N };
const progress = (s: string) =>
  process.env['MICRO_DEBUG'] && console.error(new Date().toISOString(), s);

// 1. Rate limiter: in-memory (V1) versus PostgreSQL (V2.3), one hot key and spread keys.
const mem = new RateLimiter(1e9, 60_000);
const pg = new PgRateLimiter(db, 'micro', 1e9, 60_000);
progress('limiter_memory');
out['limiter_memory'] = await measure(N, 1, () => Promise.resolve(mem.hit('k')));
progress('limiter_pg_sequential');
out['limiter_pg_sequential'] = await measure(N, 1, (i) => pg.hit(`k${i}`));
progress('limiter_pg_hot_key_c20');
out['limiter_pg_hot_key_c20'] = await measure(N, 20, () => pg.hit('hot'));
progress('limiter_pg_spread_c20');
out['limiter_pg_spread_c20'] = await measure(N, 20, (i) => pg.hit(`s${i % 500}`));

// 2. Transactions: a trivial transaction without a fence versus with the V2.3 fence check.
const services = createCommerceServices({
  db,
  catalog: {
    current: () => {
      throw new Error('catalog not needed');
    },
  },
});
progress('setup');
const issued = await services.auth.createEvaluationUser({
  diet: 'veg',
  allergens: [],
  city: 'Bengaluru',
  budget: 500,
});
const ctx = await services.auth.authenticate(issued.token);
if (!ctx) throw new Error('setup: no user');
const store = new ConversationStore(db, () => new Date(), 30);
const conv = await store.create(ctx.userId);
const locked = await store.lock(ctx.userId, conv.id, 30_000);
// Both variants write one row, as every business transaction does (so both pay the commit flush).
await db.sql`create table if not exists micro_probe (n int)`;
const trivial = () => withTx(db, (tx) => tx.execute(sql`insert into micro_probe values (1)`));
progress('tx_unfenced');
out['tx_unfenced'] = await measure(N, 1, trivial);
progress('tx_fenced');
out['tx_fenced'] = await measure(N, 1, () => runFenced(fenceOf(locked), trivial));

// 3. Lease renewal (the heartbeat's statement), sequential and 20 conversations at once.
progress('lease_renew');
out['lease_renew'] = await measure(N, 1, () => store.renew(locked, 30_000));
const many: LockedConversation[] = [];
for (let i = 0; i < 20; i++) {
  const c = await store.create(ctx.userId); // one at a time (setup, not measured)
  many.push(await store.lock(ctx.userId, c.id, 30_000));
}
progress('lease_renew_c20');
out['lease_renew_c20'] = await measure(N, 20, (i) => store.renew(many[i % 20]!, 30_000));
await store.release(locked);
for (const c of many) await store.release(c);

// 4. Cleanup: expired limiter windows and idempotency records, 50 000 of each.
await db.sql`
  insert into rate_limit_buckets (name, key_hash, window_start, hits, expires_at)
  select 'purge', sha256(i::text::bytea), now() - interval '2 hours', 1, now() - interval '1 hour'
  from generate_series(1, 50000) i`;
let t = performance.now();
const purgedBuckets = await purgeRateLimitBuckets(db);
progress('purge_rate_limit_50k');
out['purge_rate_limit_50k'] = { removed: purgedBuckets, ms: Math.round(performance.now() - t) };
await db.sql`
  insert into idempotency_keys (user_id, scope, key_hash, request_hash, status, response_status,
                                response, created_at, updated_at, expires_at)
  select ${ctx.userId}, 'cart.mutation', sha256(i::text::bytea), sha256('r'::bytea), 'completed',
         200, '{"ok":true}'::jsonb, now() - interval '2 days', now() - interval '2 days',
         now() - interval '1 day'
  from generate_series(1, 50000) i`;
t = performance.now();
const purgedKeys = await services.idempotency.purgeExpired();
progress('purge_idempotency_50k');
out['purge_idempotency_50k'] = { removed: purgedKeys, ms: Math.round(performance.now() - t) };
progress('note');
out['note'] = 'latencies in milliseconds; one local machine';

console.log(JSON.stringify(out));
await db.close();
