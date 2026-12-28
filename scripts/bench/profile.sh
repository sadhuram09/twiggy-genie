#!/usr/bin/env bash
# V2.1 database and resource profiling (docs/v2/V2_1_PERFORMANCE_PROFILE.md). LOCAL ONLY.
#
#   BENCH_DB_ADMIN_URL=postgres://tgtest@127.0.0.1:55432/postgres scripts/bench/profile.sh <label>
#
# 1. Statements per request, per endpoint: one user, 50 sequential calls of each step on a fresh
#    database (no active orders, so the order sweep adds almost nothing), counted with
#    pg_stat_statements.
# 2. A 60 s REST run at 20 users under the V8 CPU profiler, then the top statements by total time
#    and EXPLAIN ANALYZE of the heaviest ones (isolated database only).
# 3. Memory: RSS after 3 consecutive 60 s runs at 10 users, then after 30 s idle.
# 4. Sweep with non-due orders: SIM_TIME_SCALE=1 (slow lifecycle), so almost no order is due.
set -euo pipefail
cd "$(dirname "$0")/../.."

LABEL=${1:?usage: profile.sh <label>}
ADMIN=${BENCH_DB_ADMIN_URL:?set BENCH_DB_ADMIN_URL to a local PostgreSQL admin URL}
case "$ADMIN" in
  postgres://*@127.0.0.1:*|postgres://*@localhost:*) ;;
  *) echo "refusing non-local database" >&2; exit 2 ;;
esac
DB_NAME=twiggy_bench_test
DB_URL="${ADMIN%/*}/$DB_NAME"
PORT=${BENCH_PORT:-3990}
OUT=${BENCH_OUT:-bench/results}
NODE=$(command -v node)
WORK=$(mktemp -d)
BASE="http://127.0.0.1:$PORT"
mkdir -p "$OUT"
test -f dist/server/main.js || pnpm -s build

fresh_db() {
  psql "$ADMIN" -qc "drop database if exists $DB_NAME" -c "create database $DB_NAME"
  env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/migrate.ts > /dev/null
  env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/seed.ts > /dev/null
  psql "$DB_URL" -qc "create extension if not exists pg_stat_statements"
}
start_server() { # $1 = extra node flags, $2 = SIM_TIME_SCALE
  env -i HOME="$HOME" DATABASE_URL="$DB_URL" NODE_ENV=production HOST=127.0.0.1 PORT="$PORT" \
    GENIE_VAULT_KEYS="bench:$(openssl rand -base64 32)" GENIE_VAULT_ACTIVE_KEY_ID=bench \
    LOG_LEVEL=warn SIM_TIME_SCALE="${2:-0.1}" "$NODE" $1 dist/server/main.js > "$WORK/server.log" 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 60); do curl -fsS "$BASE/readyz" > /dev/null 2>&1 && return 0; sleep 0.5; done
  echo "server did not become ready" >&2; exit 1
}
stop_server() { kill -INT "$SERVER_PID" 2> /dev/null || true; wait "$SERVER_PID" 2> /dev/null || true; }
trap 'stop_server; rm -rf "$WORK"' EXIT
reset_stats() { psql "$DB_URL" -qtAc "select pg_stat_statements_reset()" > /dev/null; }
calls() { psql "$DB_URL" -qtAc "select coalesce(sum(calls),0) from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database()) and query not ilike '%pg_stat_statements%'"; }

# --- 1. statements per request ------------------------------------------------------------
fresh_db
start_server "" 0.1
TOKEN=$(curl -fsS -X POST "$BASE/api/eval/token" -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":5000}' | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).token))')
H=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')
req() { curl -fsS -o "$WORK/last.json" -X "$1" "$BASE$2" "${H[@]}" ${3:+-d "$3"}; }
per_request() { # $1 name, then the request
  local name=$1; shift
  reset_stats; sleep 0.2
  # Paced below the 300/min per-user API limit (a 429 would abort the script).
  for _ in $(seq 1 50); do "$@"; sleep "${PACE:-0.25}"; done
  sleep 0.5
  echo "{\"type\":\"statements_per_request\",\"label\":\"$LABEL\",\"step\":\"$name\",\"requests\":50,\"statements_per_request\":$(echo "scale=2; $(calls)/50" | bc)}"
}
place_cycle() {
  req POST /api/cart/items '{"dish_id":"D0005","quantity":1,"mode":"set"}'
  req POST /api/checkout/preview '{}'
  local cid; cid=$(node -e 'console.log(require(process.argv[1]).confirmation_id)' "$WORK/last.json")
  req POST /api/orders "{\"confirmation_id\":\"$cid\"}"
}
{
  per_request search req POST /api/search '{"query":"paneer","limit":5}'
  per_request menu req GET /api/restaurants/R001/menu
  per_request cart_view req GET /api/cart
  per_request cart_set req POST /api/cart/items '{"dish_id":"D0005","quantity":1,"mode":"set"}'
  per_request preview req POST /api/checkout/preview '{}'
  PACE=0.8 per_request place_cycle_3_requests place_cycle
  per_request profile req GET /api/profile
} > "$OUT/$LABEL-statements.jsonl"
stop_server

# --- 2. CPU profile and top statements under load -------------------------------------------
fresh_db
start_server "--cpu-prof --cpu-prof-dir=$WORK/prof" 0.1
reset_stats
npx tsx scripts/bench/load.ts --base "$BASE" --pid "$SERVER_PID" --db "$DB_URL" --api rest \
  --stages 20 --repeats 1 --warmup 5 --duration 60 --label "$LABEL-profile-load" --out "$OUT" > /dev/null
psql "$DB_URL" -qtAc "
  select json_agg(t) from (
    select left(regexp_replace(query, '\s+', ' ', 'g'), 160) as query, calls,
           round(total_exec_time::numeric, 1) as total_ms, round(mean_exec_time::numeric, 3) as mean_ms,
           rows, shared_blks_hit, shared_blks_read
    from pg_stat_statements
    where dbid = (select oid from pg_database where datname = current_database())
      and query not ilike '%pg_stat_statements%'
    order by total_exec_time desc limit 15) t" > "$WORK/top.json"
node -e '
  const top = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  console.log(JSON.stringify({ type: "top_statements", label: process.argv[2], statements: top }));
' "$WORK/top.json" "$LABEL" > "$OUT/$LABEL-top-statements.jsonl"
stop_server
npx tsx scripts/bench/cpu-profile-summary.ts "$WORK"/prof/*.cpuprofile "$LABEL" > "$OUT/$LABEL-cpu-profile.jsonl"

# EXPLAIN ANALYZE of representative hot queries, on this isolated database only.
U=$(psql "$DB_URL" -qtAc "select user_id from orders group by 1 order by count(*) desc limit 1")
{
  echo "-- sweep candidate selection"
  psql "$DB_URL" -qtAc "explain (analyze, buffers, costs off, timing off, summary off) select id, status from orders where status not in ('DELIVERED','CANCELLED') order by placed_at limit 200"
  echo "-- order row lock (one per active order per sweep)"
  psql "$DB_URL" -qtAc "explain (analyze, buffers, costs off, timing off, summary off) select * from orders where id = (select id from orders limit 1) for update"
  echo "-- confirmation invalidation (every cart change and preview)"
  psql "$DB_URL" -qtAc "explain (analyze, buffers, costs off, timing off, summary off) update confirmations set status='superseded' where user_id='$U' and status='issued'"
  echo "-- order history list"
  psql "$DB_URL" -qtAc "explain (analyze, buffers, costs off, timing off, summary off) select * from orders where user_id='$U' order by placed_at desc limit 20"
  echo "-- bearer token lookup (every authenticated request)"
  psql "$DB_URL" -qtAc "explain (analyze, buffers, costs off, timing off, summary off) select * from auth_tokens where token_hash = (select token_hash from auth_tokens limit 1)"
} > "$OUT/$LABEL-explain.txt"

# --- 3. memory over repeated runs ----------------------------------------------------------
fresh_db
start_server "" 0.1
for rep in 1 2 3; do
  npx tsx scripts/bench/load.ts --base "$BASE" --pid "$SERVER_PID" --db "$DB_URL" --api rest \
    --stages 10 --repeats 1 --warmup 0 --duration 60 --label "$LABEL-memory-$rep" --out "$OUT" > /dev/null
done
sleep 30
echo "{\"type\":\"rss_after_idle\",\"label\":\"$LABEL\",\"idle_s\":30,\"rss_mb\":$(($(ps -o rss= -p "$SERVER_PID") / 1024))}" > "$OUT/$LABEL-memory-idle.jsonl"
stop_server

# --- 4. sweep with non-due orders ----------------------------------------------------------
fresh_db
start_server "" 1
npx tsx scripts/bench/load.ts --base "$BASE" --pid "$SERVER_PID" --db "$DB_URL" --api rest \
  --stages 50 --repeats 1 --warmup 0 --duration 40 --label "$LABEL-nondue-fill" --out "$WORK" > /dev/null
sleep 10
for rep in 1 2 3; do
  npx tsx scripts/bench/load.ts --mode sweep --pid "$SERVER_PID" --db "$DB_URL" --idle 30 \
    --label "$LABEL-nondue-sweep-$rep" --out "$OUT" > /dev/null
done
stop_server
echo "results in $OUT/$LABEL-*"
