/**
 * V2.3 multi-process verification (docs/v2/V2_3_DISTRIBUTED_STATE.md §8). LOCAL ONLY.
 *
 * Drives two production server processes that share one local PostgreSQL database and checks
 * that the shared rate limits hold across both (each request alternates between them), that a
 * keyed cart change sent to both applies once, and how the processes behave while the database
 * refuses connections and after it is back. It prints one JSON summary: counts and statuses only,
 * never tokens or user data.
 *
 *   tsx scripts/bench/multi-instance.ts --a http://127.0.0.1:3991 --b http://127.0.0.1:3992 \
 *     --db postgres://tgtest@127.0.0.1:55432/twiggy_bench_test --admin <local admin url> \
 *     [--expect shared|memory] [--outage]
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: arg } = parseArgs({
  options: {
    a: { type: 'string', default: 'http://127.0.0.1:3991' },
    b: { type: 'string', default: 'http://127.0.0.1:3992' },
    db: { type: 'string' },
    admin: { type: 'string' },
    expect: { type: 'string', default: 'shared' },
    outage: { type: 'boolean', default: false },
    dish: { type: 'string', default: 'D0005' },
  },
});

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;
for (const u of [arg.a, arg.b, arg.db, arg.admin]) {
  if (u && !LOOPBACK.test(new URL(u).hostname)) {
    console.error('every URL must be local: this check never targets remote systems');
    process.exit(2);
  }
}
const bases = [arg.a, arg.b];
/**
 * Shared limits: exactly the limit is allowed across both processes. Per-process limits (the V1
 * behaviour, RATE_LIMIT_STORE=memory): more than the limit gets through, up to twice it.
 */
const holds = (limit: number, attempts: number, allowed: number) =>
  arg.expect === 'memory'
    ? allowed > limit && allowed <= 2 * limit
    : allowed === Math.min(limit, attempts);

async function req(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  try {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    return { status: r.status, body: parsed };
  } catch {
    return { status: 0, body: null };
  }
}

const tally = (statuses: number[]) =>
  statuses.reduce<Record<string, number>>(
    (m, s) => ((m[String(s)] = (m[String(s)] ?? 0) + 1), m),
    {},
  );

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait for the start of the next fixed (epoch-aligned) window, so nothing earlier counts in it.
 * Polls the wall clock: timers follow a monotonic clock, which can drift from it (WSL2).
 */
async function nextWindow(windowMs: number): Promise<void> {
  const target = Math.floor(Date.now() / windowMs) + 1;
  while (Math.floor(Date.now() / windowMs) < target) {
    await sleep(Math.min(250, target * windowMs - Date.now() + 5));
  }
  await sleep(250);
}

/** Wait, if needed, so that the current fixed window has at least `needMs` left. */
async function freshWindow(windowMs: number, needMs: number): Promise<void> {
  if (windowMs - (Date.now() % windowMs) < needMs) await nextWindow(windowMs);
}

async function evalToken(i: number): Promise<string> {
  const r = await req(bases[i % 2]!, 'POST', '/api/eval/token', {
    diet: 'veg',
    allergens: [],
    city: 'Bengaluru',
    budget: 500,
  });
  const token = r.body?.['token'];
  if (typeof token !== 'string') throw new Error(`eval token failed: ${r.status}`);
  return token;
}

const results: Record<string, unknown> = { expect: arg.expect };
let failures = 0;
const check = (name: string, ok: boolean, detail: Record<string, unknown>) => {
  results[name] = { ok, ...detail };
  if (!ok) failures++;
};

// One evaluation user for the MCP and cart checks, created before the eval-token check.
const token = await evalToken(0);

// 1. Login attempts for one e-mail address (limit 10 per 15 minutes), alternating processes.
{
  await freshWindow(15 * 60_000, 60_000);
  const email = `nobody-${randomUUID().slice(0, 8)}@example.invalid`;
  const statuses: number[] = [];
  for (let i = 0; i < 25; i++) {
    const r = await req(
      bases[i % 2]!,
      'POST',
      '/api/auth/login',
      {
        email,
        password: 'not-the-right-password-1',
      },
      { origin: new URL(bases[i % 2]!).origin },
    );
    statuses.push(r.status);
  }
  const allowed = statuses.filter((s) => s !== 429).length;
  check('login_per_email', holds(10, 25, allowed), {
    limit: 10,
    attempts: 25,
    allowed,
    statuses: tally(statuses),
  });
}

// 2. Evaluation tokens per client IP (limit 60 per minute), alternating processes.
{
  await nextWindow(60_000);
  const statuses = await Promise.all(
    Array.from({ length: 130 }, (_, i) =>
      req(bases[i % 2]!, 'POST', '/api/eval/token', {
        diet: 'veg',
        allergens: [],
        city: 'Bengaluru',
        budget: 500,
      }).then((r) => r.status),
    ),
  );
  const created = statuses.filter((s) => s === 201).length;
  check('eval_token_per_ip', holds(60, 130, created), {
    limit: 60,
    attempts: 130,
    created,
    statuses: tally(statuses),
  });
}

// 3. MCP calls per token (limit 300 per minute), alternating processes. Every request counts
//    against the limit before it is parsed, so a bare JSON-RPC ping is enough.
{
  await freshWindow(60_000, 40_000);
  const statuses: number[] = [];
  for (let wave = 0; wave < 8; wave++) {
    const batch = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        req(
          bases[(wave * 50 + i) % 2]!,
          'POST',
          '/mcp',
          { jsonrpc: '2.0', id: i, method: 'ping' },
          { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
        ).then((r) => r.status),
      ),
    );
    statuses.push(...batch);
  }
  const allowed = statuses.filter((s) => s !== 429).length;
  check('mcp_per_token', holds(300, 400, allowed), {
    limit: 300,
    attempts: 400,
    allowed,
    statuses: tally(statuses),
  });

  // 4. One keyed cart change delivered 40 times, split over both processes: applied once.
  const key = randomUUID();
  const adds = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      req(
        bases[i % 2]!,
        'POST',
        '/api/cart/items',
        { dish_id: arg.dish, quantity: 1, mode: 'add' },
        { authorization: `Bearer ${token}`, 'idempotency-key': key },
      ).then((r) => r.status),
    ),
  );
  const cart = await req(bases[0]!, 'GET', '/api/cart', undefined, {
    authorization: `Bearer ${token}`,
  });
  const lines = ((cart.body?.['cart'] as { lines?: { quantity: number }[] } | undefined)?.lines ??
    []) as { quantity: number }[];
  check('keyed_add_across_processes', lines.length === 1 && lines[0]!.quantity === 1, {
    deliveries: 40,
    statuses: tally(adds),
    quantity: lines[0]?.quantity ?? 0,
  });

  // 5. Database outage and recovery: the local PostgreSQL server is stopped (every connection
  //    reset, new ones refused), probed from both processes, then started again.
  if (arg.outage) {
    const pgdata = process.env['OUTAGE_PGDATA'];
    const pgopts = process.env['OUTAGE_PGOPTS'];
    const pgctl = process.env['OUTAGE_PG_CTL'] ?? 'pg_ctl';
    if (!pgdata || !pgopts) throw new Error('--outage needs OUTAGE_PGDATA and OUTAGE_PGOPTS');
    const auth = { authorization: `Bearer ${token}` };
    const probes = (base: string) =>
      [
        ['GET /api/cart', req(base, 'GET', '/api/cart', undefined, auth)],
        [
          'POST /api/auth/login',
          req(
            base,
            'POST',
            '/api/auth/login',
            { email: 'x@example.invalid', password: 'y-yyyyyyyy1' },
            { origin: new URL(base).origin },
          ),
        ],
        [
          'POST /api/cart/items (keyed)',
          req(
            base,
            'POST',
            '/api/cart/items',
            { dish_id: arg.dish, quantity: 1, mode: 'add' },
            { ...auth, 'idempotency-key': randomUUID() },
          ),
        ],
        ['GET /readyz', req(base, 'GET', '/readyz')],
      ] as const;
    let restarted = false;
    try {
      execFileSync(pgctl, ['-D', pgdata, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' });
      const during: Record<string, string> = {};
      let all503 = true;
      for (const [i, base] of bases.entries()) {
        for (const [name, p] of probes(base)) {
          const r = await p;
          const code = (r.body?.['error'] as { code?: string } | undefined)?.code;
          during[`${'AB'[i]} ${name}`] = `${r.status}${code ? ` ${code}` : ''}`;
          if (r.status !== 503) all503 = false;
        }
      }
      execFileSync(
        pgctl,
        ['-D', pgdata, '-w', '-l', `${pgdata}/../pg.log`, '-o', pgopts, 'start'],
        {
          stdio: 'ignore',
        },
      );
      restarted = true;
      // Recovery: the pools reconnect on their own.
      let recoveredMs: number | null = null;
      const t0 = Date.now();
      while (Date.now() - t0 < 30_000) {
        const r = await Promise.all(
          bases.map((base) => req(base, 'GET', '/api/cart', undefined, auth)),
        );
        if (r.every((x) => x.status === 200)) {
          recoveredMs = Date.now() - t0;
          break;
        }
        await sleep(250);
      }
      const after = await req(bases[1]!, 'GET', '/api/cart', undefined, auth);
      const afterLines = ((after.body?.['cart'] as { lines?: { quantity: number }[] } | undefined)
        ?.lines ?? []) as { quantity: number }[];
      check(
        'outage_and_recovery',
        all503 && recoveredMs !== null && afterLines[0]?.quantity === 1,
        {
          during,
          recovered_ms_after_restart: recoveredMs,
          cart_quantity_after: afterLines[0]?.quantity ?? 0,
        },
      );
    } finally {
      if (!restarted) {
        execFileSync(
          pgctl,
          ['-D', pgdata, '-w', '-l', `${pgdata}/../pg.log`, '-o', pgopts, 'start'],
          {
            stdio: 'ignore',
          },
        );
      }
    }
  }
}

console.log(JSON.stringify({ ...results, failures }, null, 2));
process.exit(failures ? 1 : 0);
