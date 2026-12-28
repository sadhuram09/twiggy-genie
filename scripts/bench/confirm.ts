/**
 * V2.2 benchmark: the Genie confirmation path without a model (cart set → "Review order" preview
 * → on-screen approve → order placed), measured end to end over HTTP against a local server.
 * Run once per vault (GENIE_VAULT=memory, or durable with keys) to compare. LOCAL ONLY.
 *
 *   tsx scripts/bench/confirm.ts --base http://127.0.0.1:3990 --db postgres://…/twiggy_bench_test \
 *     --vault durable --users 6 --cycles 8 --repeats 3 --label v22-local-confirm-durable
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import postgres from 'postgres';

const { values: a } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:3990' },
    db: { type: 'string' },
    vault: { type: 'string', default: 'durable' },
    users: { type: 'string', default: '6' },
    cycles: { type: 'string', default: '8' },
    repeats: { type: 'string', default: '3' },
    dish: { type: 'string', default: 'D0005' },
    label: { type: 'string', default: 'confirm' },
    out: { type: 'string', default: 'bench/results' },
  },
});
const local = (u: string) => /^(postgres|http):\/\/([^@/]*@)?(127\.0\.0\.1|localhost)[:/]/.test(u);
if (!a.db || !local(a.db) || !local(a.base)) {
  throw new Error('--db and --base must be local (127.0.0.1 or localhost)');
}
const sql = postgres(a.db, { max: 1, onnotice: () => undefined });
const users = Number(a.users);
const cycles = Number(a.cycles);

async function req(method: string, path: string, token: string | null, body?: unknown) {
  const t0 = performance.now();
  const res = await fetch(`${a.base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json, ms: performance.now() - t0 };
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]! * 10) / 10;
};
const statements = async () => {
  const [r] = await sql<{ n: string }[]>`
    select coalesce(sum(calls), 0)::text as n from pg_stat_statements
    where dbid = (select oid from pg_database where datname = current_database())
      and query not ilike '%pg_stat_statements%'`;
  return Number(r?.n ?? 0);
};

async function run(repeat: number) {
  const lat = { cart: [] as number[], preview: [] as number[], approve: [] as number[] };
  let placed = 0;
  let errors = 0;
  const before = await statements();
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: users }, async () => {
      const tok = await req('POST', '/api/eval/token', null, {
        diet: 'veg',
        allergens: [],
        city: 'Bengaluru',
        budget: 5000,
      });
      const token = tok.json['token'] as string;
      const conv = await req('POST', '/api/genie/conversations', token);
      const id = (conv.json['conversation'] as { id: string }).id;
      for (let i = 0; i < cycles; i++) {
        const cart = await req('POST', '/api/cart/items', token, {
          dish_id: a.dish,
          quantity: 1,
          mode: 'set',
        });
        lat.cart.push(cart.ms);
        const pv = await req('POST', `/api/genie/conversations/${id}/preview`, token, {});
        lat.preview.push(pv.ms);
        const events = (pv.json['events'] ?? []) as { type: string; action_id?: string }[];
        const actionId = events.find((e) => e.type === 'preview')?.action_id;
        if (pv.status !== 200 || !actionId) {
          errors++;
          continue;
        }
        const ap = await req('POST', `/api/genie/conversations/${id}/actions/${actionId}`, token, {
          decision: 'approve',
        });
        lat.approve.push(ap.ms);
        const ok = ((ap.json['events'] ?? []) as { type: string }[]).some(
          (e) => e.type === 'order-placed',
        );
        if (ap.status === 200 && ok) placed++;
        else errors++;
      }
    }),
  );
  const seconds = (performance.now() - t0) / 1000;
  const stmts = (await statements()) - before;
  const [held] = await sql<{ n: number }[]>`
    select count(*)::int as n from genie_held_confirmations`.catch(() => [{ n: -1 }]);
  return {
    type: 'confirm_run',
    label: a.label,
    vault: a.vault,
    repeat,
    users,
    cycles_per_user: cycles,
    cycles: users * cycles,
    placed,
    errors,
    seconds: Math.round(seconds * 10) / 10,
    held_rows_after: held?.n ?? null,
    statements_per_cycle: Math.round((stmts / (users * cycles)) * 10) / 10,
    latency_ms: Object.fromEntries(
      Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50: pct(v, 50), p95: pct(v, 95) }]),
    ),
  };
}

const records: unknown[] = [
  {
    type: 'environment',
    label: a.label,
    location: 'local (loopback); not a production measurement',
    node: process.version,
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    memory_gb: Math.round(totalmem() / 1e9),
    params: { users, cycles, repeats: Number(a.repeats), dish: a.dish, vault: a.vault },
  },
];
for (let r = 1; r <= Number(a.repeats); r++) {
  const rec = await run(r);
  records.push(rec);
  console.log(JSON.stringify(rec));
}
await sql.end();
mkdirSync(a.out, { recursive: true });
writeFileSync(
  join(a.out, `${a.label}.jsonl`),
  records.map((x) => JSON.stringify(x)).join('\n') + '\n',
);
console.log(`wrote ${join(a.out, `${a.label}.jsonl`)}`);
