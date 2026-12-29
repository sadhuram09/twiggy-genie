/**
 * V2.1 reproducible load benchmark (docs/v2/V2_1_TEST_METHODOLOGY.md).
 *
 * A closed-loop, paced workload: each virtual user is a separate synthetic guest that repeats
 *   search → menu → cart set → preview → place → track (plus a cross-user probe)
 * over REST or over MCP. For each concurrency stage and repeat it records latency percentiles,
 * success and error rates, server CPU and peak RSS (read from /proc), PostgreSQL transactions and
 * statements, and pool connections, and then checks for duplicate orders and cross-user leaks.
 *
 * LOCAL ONLY. It refuses any non-loopback base URL or database. It never needs a model key, and
 * it writes summaries only: no tokens, confirmation ids or user data.
 *
 *   tsx scripts/bench/load.ts --base http://127.0.0.1:3990 --pid <server pid> \
 *     --db postgres://tgtest@127.0.0.1:55432/twiggy_bench_test --api rest \
 *     --stages 1,5,10,20,50 --repeats 3 --warmup 5 --duration 30 --label v1-rest
 *   tsx scripts/bench/load.ts --mode sweep --pid <pid> --db <url> --idle 30 --label v1-sweep
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { parseArgs } from 'node:util';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import postgres from 'postgres';

const { values: arg } = parseArgs({
  options: {
    mode: { type: 'string', default: 'load' },
    base: { type: 'string', default: 'http://127.0.0.1:3990' },
    pid: { type: 'string' },
    db: { type: 'string' },
    api: { type: 'string', default: 'rest' },
    stages: { type: 'string', default: '1,5,10,20,50' },
    repeats: { type: 'string', default: '3' },
    warmup: { type: 'string', default: '5' },
    duration: { type: 'string', default: '30' },
    'pace-ms': { type: 'string', default: '2000' },
    idle: { type: 'string', default: '30' },
    label: { type: 'string', default: 'run' },
    out: { type: 'string', default: 'bench/results' },
    dish: { type: 'string', default: 'D0005' },
    restaurant: { type: 'string', default: 'R001' },
    // V2.3: send a fresh Idempotency-Key with every REST cart change (measures its overhead).
    idempotency: { type: 'boolean', default: false },
  },
});

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;
function requireLocal(url: string, what: string): void {
  const host = new URL(url).hostname;
  if (!LOOPBACK.test(host)) {
    console.error(
      `${what} must be local (got ${host}). This benchmark never targets remote systems.`,
    );
    process.exit(2);
  }
}
if (!arg.db) throw new Error('--db (a local PostgreSQL URL) is required');
requireLocal(arg.db, '--db');
requireLocal(arg.base, '--base');
if (!arg.pid) throw new Error('--pid (the server process id) is required');
const PID = Number(arg.pid);

const sql = postgres(arg.db, { max: 1, onnotice: () => undefined });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Measurement helpers
// ---------------------------------------------------------------------------------------------

function procSample(): { cpuSeconds: number; rssMb: number } {
  const stat = readFileSync(`/proc/${PID}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(fields[11]) + Number(fields[12]); // utime + stime
  const rss = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${PID}/status`, 'utf8'));
  return { cpuSeconds: ticks / 100, rssMb: Number(rss?.[1] ?? 0) / 1024 };
}

let statementsAvailable = false;
async function dbSample() {
  const [d] = await sql<{ xacts: string; tup_returned: string; tup_fetched: string }[]>`
    select (xact_commit + xact_rollback)::text as xacts, tup_returned::text, tup_fetched::text
    from pg_stat_database where datname = current_database()`;
  let statements = 0;
  if (statementsAvailable) {
    const [s] = await sql<{ calls: string }[]>`
      select coalesce(sum(calls), 0)::text as calls from pg_stat_statements
      where dbid = (select oid from pg_database where datname = current_database())`;
    statements = Number(s?.calls ?? 0);
  }
  return { xacts: Number(d!.xacts), statements };
}

async function poolSample(): Promise<{ total: number; active: number }> {
  const [r] = await sql<{ total: number; active: number }[]>`
    select count(*)::int as total, count(*) filter (where state = 'active')::int as active
    from pg_stat_activity
    where datname = current_database() and backend_type = 'client backend'
      and pid <> pg_backend_pid()`;
  return r!;
}

function pct(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!);
}
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const median = (v: number[]) => pct(v, 0.5);

function environment() {
  const git = (a: string[]) => {
    try {
      return execFileSync('git', a, { encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  };
  return {
    node: process.version,
    platform: `${os.type()} ${os.release()}`,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    logical_cores: os.cpus().length,
    total_memory_gb: round(os.totalmem() / 2 ** 30),
    git_sha: git(['rev-parse', '--short', 'HEAD']),
    git_dirty: git(['status', '--porcelain']) !== '',
  };
}

// ---------------------------------------------------------------------------------------------
// Workload clients
// ---------------------------------------------------------------------------------------------

type Op = 'search' | 'menu' | 'cart_set' | 'preview' | 'place' | 'track' | 'foreign_track';
const OPS: Op[] = ['search', 'menu', 'cart_set', 'preview', 'place', 'track', 'foreign_track'];
interface Outcome {
  ok: boolean;
  code: string;
  body?: Record<string, unknown>;
}
interface Driver {
  run(op: Op, input: Record<string, unknown>): Promise<Outcome>;
  close(): Promise<void>;
}

function restDriver(token: string): Promise<Driver> {
  const req = async (
    method: string,
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<Outcome> => {
    try {
      const r = await fetch(arg.base + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(key ? { 'idempotency-key': key } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await r.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      return { ok: r.ok, code: String(r.status), body: parsed };
    } catch (e) {
      return { ok: false, code: `network:${(e as Error).name}` };
    }
  };
  return Promise.resolve({
    run(op, input) {
      switch (op) {
        case 'search':
          return req('POST', '/api/search', { query: 'paneer', limit: 5 });
        case 'menu':
          return req('GET', `/api/restaurants/${arg.restaurant}/menu`);
        case 'cart_set':
          return req(
            'POST',
            '/api/cart/items',
            { dish_id: arg.dish, quantity: 1, mode: 'set' },
            arg.idempotency ? randomUUID() : undefined,
          );
        case 'preview':
          return req('POST', '/api/checkout/preview', {});
        case 'place':
          return req('POST', '/api/orders', { confirmation_id: input['confirmation_id'] });
        case 'track':
        case 'foreign_track':
          return req('GET', `/api/orders/${String(input['order_id'])}/track`);
      }
    },
    close: () => Promise.resolve(),
  });
}

async function mcpDriver(token: string): Promise<Driver> {
  const client = new Client({ name: 'twiggy-bench', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${arg.base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const tool = async (name: string, args: Record<string, unknown>): Promise<Outcome> => {
    try {
      const r = await client.callTool({ name, arguments: args });
      const body = (r.structuredContent ?? {}) as Record<string, unknown>;
      if (!r.isError) return { ok: true, code: 'ok', body };
      const text = (r.content as { text?: string }[] | undefined)?.find((b) =>
        b.text?.startsWith('{"error"'),
      )?.text;
      const code = text
        ? String((JSON.parse(text) as { error: { code: string } }).error.code)
        : 'tool_error';
      return { ok: false, code };
    } catch (e) {
      return { ok: false, code: `transport:${(e as Error).name}` };
    }
  };
  return {
    run(op, input) {
      switch (op) {
        case 'search':
          return tool('search_restaurants', { query: 'paneer', limit: 5 });
        case 'menu':
          return tool('get_menu', { restaurant_id: arg.restaurant });
        case 'cart_set':
          return tool('add_to_cart', { dish_id: arg.dish, quantity: 1, mode: 'set' });
        case 'preview':
          return tool('preview_order', {});
        case 'place':
          return tool('place_order', { confirmation_id: input['confirmation_id'] });
        case 'track':
        case 'foreign_track':
          return tool('track_order', { order_id: input['order_id'] });
      }
    },
    close: () => client.close(),
  };
}

async function guest(): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(`${arg.base}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 5000 }),
    });
    if (r.status === 201) return ((await r.json()) as { token: string }).token;
    if (r.status === 429)
      await sleep(61_000); // eval-token issuance is limited per IP per minute
    else throw new Error(`eval token failed: ${r.status}`);
  }
  throw new Error('eval token: still rate limited');
}

// ---------------------------------------------------------------------------------------------
// Load mode
// ---------------------------------------------------------------------------------------------

interface Vu {
  driver: Driver;
  lastOrder: string | null;
}

async function stage(vus: Vu[], users: number, repeat: number) {
  const active = vus.slice(0, users);
  const warmupMs = Number(arg.warmup) * 1000;
  const durationMs = Number(arg.duration) * 1000;
  const pace = Number(arg['pace-ms']);
  const lat: Record<Op, number[]> = Object.fromEntries(OPS.map((o) => [o, []])) as never;
  const errors: Record<string, number> = {};
  let ok = 0;
  let failed = 0;
  let leaks = 0;
  const placed = new Set<string>();
  let placeSuccesses = 0;
  let recording = false;

  const [activeRow] = await sql<{ n: number }[]>`
    select count(*)::int as n from orders where status not in ('DELIVERED', 'CANCELLED')`;
  const activeAtStart = activeRow?.n ?? 0;
  const t0 = Date.now();
  const endAt = t0 + warmupMs + durationMs;
  let before = { proc: procSample(), db: await dbSample(), at: 0 };
  let peakRss = 0;
  const pool: { total: number; active: number }[] = [];
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, procSample().rssMb);
  }, 250);
  const poolSampler = (async () => {
    while (Date.now() < endAt) {
      if (recording) pool.push(await poolSample());
      await sleep(500);
    }
  })();
  const startRecording = setTimeout(() => {
    void (async () => {
      before = { proc: procSample(), db: await dbSample(), at: Date.now() };
      peakRss = procSample().rssMb;
      recording = true;
    })();
  }, warmupMs);

  const record = (op: Op, ms: number, r: Outcome, expectFailure = false) => {
    if (!recording) return;
    const good = expectFailure ? !r.ok : r.ok;
    if (good) {
      ok++;
      lat[op].push(ms);
    } else {
      failed++;
      const k = `${op}:${r.code}`;
      errors[k] = (errors[k] ?? 0) + 1;
    }
  };
  const timed = async (vu: Vu, op: Op, input: Record<string, unknown> = {}) => {
    const s = performance.now();
    const r = await vu.driver.run(op, input);
    return { r, ms: performance.now() - s };
  };

  await Promise.all(
    active.map(async (vu, i) => {
      await sleep((i * pace) / active.length); // spread the start
      while (Date.now() < endAt) {
        const start = Date.now();
        for (const op of ['search', 'menu', 'cart_set'] as const) {
          const { r, ms } = await timed(vu, op);
          record(op, ms, r);
        }
        const pv = await timed(vu, 'preview');
        record('preview', pv.ms, pv.r);
        const cid = pv.r.body?.['confirmation_id'];
        if (pv.r.ok && typeof cid === 'string') {
          const pl = await timed(vu, 'place', { confirmation_id: cid });
          record('place', pl.ms, pl.r);
          const order = pl.r.body?.['order'] as { order_id?: string } | undefined;
          if (pl.r.ok && order?.order_id) {
            if (recording) {
              placeSuccesses++;
              placed.add(order.order_id);
            }
            vu.lastOrder = order.order_id;
            const tr = await timed(vu, 'track', { order_id: order.order_id });
            record('track', tr.ms, tr.r);
          }
        }
        // Cross-user probe: track the next user's latest order. It must be refused.
        const other = active[(i + 1) % active.length];
        if (other && other !== vu && other.lastOrder) {
          const fx = await timed(vu, 'foreign_track', { order_id: other.lastOrder });
          if (recording && fx.r.ok) leaks++;
          record('foreign_track', fx.ms, fx.r, true);
        }
        await sleep(Math.max(0, pace - (Date.now() - start)));
      }
    }),
  );
  clearInterval(sampler);
  clearTimeout(startRecording);
  await poolSampler;
  const after = { proc: procSample(), db: await dbSample(), at: Date.now() };
  const secs = (after.at - before.at) / 1000;

  const [dup] = await sql<{ n: number }[]>`
    select count(*)::int as n from (
      select confirmation_id from orders group by confirmation_id having count(*) > 1) d`;
  const requests = ok + failed;
  return {
    type: 'stage',
    label: arg.label,
    api: arg.api,
    users,
    repeat,
    seconds: round(secs),
    active_orders_at_start: activeAtStart,
    requests,
    throughput_rps: round(requests / secs),
    success_rate: requests ? round((ok / requests) * 100, 2) : null,
    errors,
    cpu_pct_one_core: round(((after.proc.cpuSeconds - before.proc.cpuSeconds) / secs) * 100, 0),
    rss_mb_peak: round(peakRss, 0),
    rss_mb_end: round(after.proc.rssMb, 0),
    db_xacts_per_s: round((after.db.xacts - before.db.xacts) / secs),
    db_statements_per_s: statementsAvailable
      ? round((after.db.statements - before.db.statements) / secs)
      : null,
    db_statements_per_request:
      statementsAvailable && requests
        ? round((after.db.statements - before.db.statements) / requests, 2)
        : null,
    pool_connections_max: Math.max(0, ...pool.map((p) => p.total)),
    pool_active_max: Math.max(0, ...pool.map((p) => p.active)),
    pool_active_mean: pool.length ? round(pool.reduce((a, p) => a + p.active, 0) / pool.length) : 0,
    integrity: {
      place_successes: placeSuccesses,
      distinct_orders: placed.size,
      duplicate_orders_in_db: dup!.n,
      cross_user_leaks: leaks,
    },
    latency_ms: Object.fromEntries(
      OPS.map((o) => [
        o,
        { n: lat[o].length, p50: pct(lat[o], 0.5), p95: pct(lat[o], 0.95), p99: pct(lat[o], 0.99) },
      ]),
    ),
  };
}

type StageResult = Awaited<ReturnType<typeof stage>>;

function summarise(rows: StageResult[]) {
  const by = new Map<number, StageResult[]>();
  for (const r of rows) by.set(r.users, [...(by.get(r.users) ?? []), r]);
  return [...by].map(([users, rs]) => {
    const spread = (f: (r: StageResult) => number | null) => {
      const v = rs.map(f).filter((x): x is number => x !== null);
      return {
        median: median(v),
        min: v.length ? Math.min(...v) : null,
        max: v.length ? Math.max(...v) : null,
      };
    };
    return {
      type: 'summary',
      label: arg.label,
      api: arg.api,
      users,
      runs: rs.length,
      throughput_rps: spread((r) => r.throughput_rps),
      success_rate: spread((r) => r.success_rate),
      cpu_pct_one_core: spread((r) => r.cpu_pct_one_core),
      rss_mb_peak: spread((r) => r.rss_mb_peak),
      db_xacts_per_s: spread((r) => r.db_xacts_per_s),
      db_statements_per_request: spread((r) => r.db_statements_per_request),
      pool_connections_max: spread((r) => r.pool_connections_max),
      pool_active_max: spread((r) => r.pool_active_max),
      integrity_ok: rs.every(
        (r) =>
          r.integrity.place_successes === r.integrity.distinct_orders &&
          r.integrity.duplicate_orders_in_db === 0 &&
          r.integrity.cross_user_leaks === 0,
      ),
      latency_ms: Object.fromEntries(
        OPS.map((o) => [
          o,
          {
            p50: spread((r) => r.latency_ms[o]?.p50 ?? null),
            p95: spread((r) => r.latency_ms[o]?.p95 ?? null),
            p99: spread((r) => r.latency_ms[o]?.p99 ?? null),
          },
        ]),
      ),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Sweep mode: idle database work done by the order-status sweep
// ---------------------------------------------------------------------------------------------

async function sweep() {
  const idle = Number(arg.idle) * 1000;
  const counts = async () =>
    (
      await sql<{ active: number; events: number }[]>`
        select (select count(*)::int from orders where status not in ('DELIVERED', 'CANCELLED')) as active,
               (select count(*)::int from order_status_events) as events`
    )[0]!;
  const sweepCalls = async () => {
    if (!statementsAvailable) return null;
    const [r] = await sql<{ calls: string }[]>`
      select coalesce(sum(calls), 0)::text as calls from pg_stat_statements
      where dbid = (select oid from pg_database where datname = current_database())
        and query ilike '%from "orders"%for update%'`;
    return Number(r?.calls ?? 0);
  };
  const c0 = await counts();
  const d0 = await dbSample();
  const p0 = procSample();
  const l0 = await sweepCalls();
  const t0 = Date.now();
  await sleep(idle);
  const secs = (Date.now() - t0) / 1000;
  const c1 = await counts();
  const d1 = await dbSample();
  const p1 = procSample();
  const l1 = await sweepCalls();
  return {
    type: 'sweep',
    label: arg.label,
    seconds: round(secs),
    active_orders: c0.active,
    status_events_added: c1.events - c0.events,
    db_xacts_per_s: round((d1.xacts - d0.xacts) / secs),
    db_statements_per_s: statementsAvailable ? round((d1.statements - d0.statements) / secs) : null,
    order_row_locks_per_s: l0 !== null && l1 !== null ? round((l1 - l0) / secs) : null,
    server_cpu_pct_one_core: round(((p1.cpuSeconds - p0.cpuSeconds) / secs) * 100, 1),
  };
}

// ---------------------------------------------------------------------------------------------

async function main() {
  const [ext] = await sql<{ ok: boolean }[]>`
    select exists (select 1 from pg_extension where extname = 'pg_stat_statements') as ok`;
  statementsAvailable = ext!.ok;
  const [pgv] = await sql<{ v: string }[]>`select version() as v`;
  const [ds] = await sql<{ restaurants: number; dishes: number; orders: number }[]>`
    select (select count(*)::int from restaurants) as restaurants,
           (select count(*)::int from dishes) as dishes,
           (select count(*)::int from orders) as orders`;
  const settings = await sql<{ name: string; setting: string }[]>`
    select name, setting from pg_settings
    where name in ('max_connections', 'shared_buffers', 'work_mem', 'synchronous_commit', 'fsync')`;
  const header = {
    type: 'environment',
    label: arg.label,
    mode: arg.mode,
    api: arg.api,
    started: new Date().toISOString(),
    location: 'local (loopback); not a production measurement',
    machine: environment(),
    postgres: pgv!.v.split(' on ')[0],
    postgres_settings: Object.fromEntries(settings.map((s) => [s.name, s.setting])),
    pg_stat_statements: statementsAvailable,
    dataset: ds,
    params: {
      stages: arg.stages,
      repeats: Number(arg.repeats),
      warmup_s: Number(arg.warmup),
      duration_s: Number(arg.duration),
      pace_ms: Number(arg['pace-ms']),
      dish: arg.dish,
      restaurant: arg.restaurant,
    },
  };
  const rows: unknown[] = [header];
  const emit = (r: unknown) => {
    rows.push(r);
    console.log(JSON.stringify(r));
  };
  console.log(JSON.stringify(header));

  if (arg.mode === 'sweep') {
    emit(await sweep());
  } else {
    const stages = arg.stages.split(',').map(Number);
    const max = Math.max(...stages);
    const vus: Vu[] = [];
    for (let i = 0; i < max; i++) {
      const token = await guest();
      vus.push({
        driver: await (arg.api === 'mcp' ? mcpDriver : restDriver)(token),
        lastOrder: null,
      });
    }
    const results: StageResult[] = [];
    for (const users of stages) {
      for (let rep = 1; rep <= Number(arg.repeats); rep++) {
        const r = await stage(vus, users, rep);
        results.push(r);
        emit(r);
        await sleep(3_000); // cool-down between runs
      }
    }
    for (const s of summarise(results)) emit(s);
    await Promise.all(vus.map((v) => v.driver.close()));
  }
  mkdirSync(arg.out, { recursive: true });
  const file = `${arg.out}/${arg.label}.jsonl`;
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.error(`wrote ${file}`);
  await sql.end();
}

await main();
