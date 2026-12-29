/**
 * Compares two benchmark result files stage by stage (docs/v2/V2_3_DISTRIBUTED_STATE.md §11).
 * Prints Markdown tables: the median of the repeats, with [min–max], and the change of the
 * median. It reads stage records only; it never contacts a server or a database.
 *
 *   tsx scripts/bench/compare.ts bench/results/v2_3/v21code-rest.jsonl bench/results/v2_3/v23-rest.jsonl
 */
import { readFileSync } from 'node:fs';

interface Latency {
  n: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}
interface Stage {
  type: 'stage';
  users: number;
  repeat: number;
  throughput_rps: number;
  success_rate: number;
  errors: Record<string, number>;
  cpu_pct_one_core: number;
  rss_mb_peak: number;
  db_xacts_per_s: number;
  db_statements_per_request: number | null;
  integrity: { duplicate_orders_in_db: number; cross_user_leaks: number };
  latency_ms: Record<string, Latency>;
}

const [fileA, fileB] = process.argv.slice(2);
if (!fileA || !fileB) {
  console.error('usage: compare.ts <before.jsonl> <after.jsonl>');
  process.exit(2);
}

function stages(file: string): Map<number, Stage[]> {
  const out = new Map<number, Stage[]>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    const r = JSON.parse(line) as { type?: string };
    if (r.type !== 'stage') continue;
    const s = r as Stage;
    out.set(s.users, [...(out.get(s.users) ?? []), s]);
  }
  return out;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const fmt = (x: number) =>
  x >= 100 ? Math.round(x).toLocaleString('en-US') : String(Number(x.toFixed(1)));
const cell = (xs: number[]) =>
  xs.length ? `${fmt(median(xs))} [${fmt(Math.min(...xs))}–${fmt(Math.max(...xs))}]` : '—';
const change = (a: number[], b: number[]) => {
  if (!a.length || !b.length) return '—';
  const ma = median(a);
  const mb = median(b);
  if (ma === 0) return '—';
  const pct = ((mb - ma) / ma) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(0)}%`;
};

const A = stages(fileA);
const B = stages(fileB);
const users = [...new Set([...A.keys(), ...B.keys()])].sort((a, b) => a - b);

const metric = (name: string, pick: (s: Stage) => number | null) => {
  console.log(`\n**${name}** (before → after, change of the median)\n`);
  console.log('| Users | Before | After | Change |\n|---|---|---|---|');
  for (const u of users) {
    const a = (A.get(u) ?? []).map(pick).filter((x): x is number => x !== null);
    const b = (B.get(u) ?? []).map(pick).filter((x): x is number => x !== null);
    console.log(`| ${u} | ${cell(a)} | ${cell(b)} | ${change(a, b)} |`);
  }
};

metric('Requests/s', (s) => s.throughput_rps);
metric('CPU (% of one core)', (s) => s.cpu_pct_one_core);
metric('Peak RSS (MB)', (s) => s.rss_mb_peak);
metric('DB transactions/s', (s) => s.db_xacts_per_s);
metric('Statements per request', (s) => s.db_statements_per_request);

const ops = ['search', 'menu', 'cart_set', 'preview', 'place', 'track'];
for (const q of ['p50', 'p95', 'p99'] as const) {
  console.log(`\n**${q} latency, ms** (median of runs: before → after)\n`);
  console.log(`| Users | ${ops.join(' | ')} |\n|---|${ops.map(() => '---|').join('')}`);
  for (const u of users) {
    const row = ops.map((op) => {
      const a = (A.get(u) ?? [])
        .map((s) => s.latency_ms[op]?.[q] ?? null)
        .filter((x): x is number => x !== null);
      const b = (B.get(u) ?? [])
        .map((s) => s.latency_ms[op]?.[q] ?? null)
        .filter((x): x is number => x !== null);
      return a.length && b.length ? `${fmt(median(a))} → ${fmt(median(b))}` : '—';
    });
    console.log(`| ${u} | ${row.join(' | ')} |`);
  }
}

const quality = (m: Map<number, Stage[]>) => {
  const all = [...m.values()].flat();
  return {
    runs: all.length,
    min_success_rate: Math.min(...all.map((s) => s.success_rate)),
    errors: all.reduce<Record<string, number>>((acc, s) => {
      for (const [k, v] of Object.entries(s.errors)) acc[k] = (acc[k] ?? 0) + v;
      return acc;
    }, {}),
    duplicate_orders: all.reduce((n, s) => n + s.integrity.duplicate_orders_in_db, 0),
    cross_user_leaks: all.reduce((n, s) => n + s.integrity.cross_user_leaks, 0),
  };
};
console.log('\n**Run quality**\n');
console.log('```json');
console.log(JSON.stringify({ before: quality(A), after: quality(B) }, null, 2));
console.log('```');
