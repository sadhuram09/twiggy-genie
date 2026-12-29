#!/usr/bin/env bash
# V2.1 controlled baseline (docs/v2/V2_1_TEST_METHODOLOGY.md). LOCAL ONLY.
#
#   BENCH_DB_ADMIN_URL=postgres://tgtest@127.0.0.1:55432/postgres scripts/bench/baseline.sh <label>
#
# For each phase it creates a fresh database (so every phase starts with the same dataset and
# zero orders), migrates and seeds it with explicit local URLs (never `pnpm db:*`, which reads
# .env), starts the production build without model keys, and runs one benchmark.
set -euo pipefail
cd "$(dirname "$0")/../.."

LABEL=${1:?usage: baseline.sh <label>}
ADMIN=${BENCH_DB_ADMIN_URL:?set BENCH_DB_ADMIN_URL to a local PostgreSQL admin URL}
case "$ADMIN" in
  postgres://*@127.0.0.1:*|postgres://*@localhost:*) ;;
  *) echo "refusing non-local database: benchmarks run on local PostgreSQL only" >&2; exit 2 ;;
esac
DB_NAME=twiggy_bench_test
DB_URL="${ADMIN%/*}/$DB_NAME"
PORT=${BENCH_PORT:-3990}
STAGES=${BENCH_STAGES:-1,5,10,20,50}
REPEATS=${BENCH_REPEATS:-3}
DURATION=${BENCH_DURATION:-30}
WARMUP=${BENCH_WARMUP:-5}
OUT=${BENCH_OUT:-bench/results}
APIS=${BENCH_APIS:-rest mcp}            # V2.3: choose phases, e.g. "mcp"
SERVER_ENV=${BENCH_SERVER_ENV:-}         # V2.3: extra server settings, e.g. "RATE_LIMIT_STORE=memory"
LOAD_FLAGS=${BENCH_LOAD_FLAGS:-}         # V2.3: extra load.ts flags, e.g. "--idempotency"
SWEEPS=${BENCH_SWEEPS:-1}                # V2.3: 0 skips the idle-sweep phases
NODE=$(command -v node)
LOGS=$(mktemp -d) # server logs stay out of the result folder (and out of git status)

fresh_db() {
  psql "$ADMIN" -qc "drop database if exists $DB_NAME" -c "create database $DB_NAME"
  env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/migrate.ts > /dev/null
  env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/seed.ts > /dev/null
  psql "$DB_URL" -qc "create extension if not exists pg_stat_statements" 2> /dev/null \
    || echo "note: pg_stat_statements unavailable; statement counts will be null" >&2
}

start_server() {
  # env -i: no model keys, no .env, no production URLs reach the server.
  env -i HOME="$HOME" DATABASE_URL="$DB_URL" NODE_ENV=production HOST=127.0.0.1 PORT="$PORT" \
    GENIE_VAULT_KEYS="bench:$(openssl rand -base64 32)" GENIE_VAULT_ACTIVE_KEY_ID=bench \
    LOG_LEVEL=warn $SERVER_ENV "$NODE" dist/server/main.js > "$LOGS/server-$1.log" 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 60); do
    curl -fsS "http://127.0.0.1:$PORT/readyz" > /dev/null 2>&1 && return 0
    sleep 0.5
  done
  echo "server did not become ready" >&2
  exit 1
}

stop_server() { kill "$SERVER_PID" 2> /dev/null || true; wait "$SERVER_PID" 2> /dev/null || true; }
trap stop_server EXIT

mkdir -p "$OUT"
test -f dist/server/main.js || pnpm -s build

for API in $APIS; do
  fresh_db
  start_server "$API"
  npx tsx scripts/bench/load.ts --base "http://127.0.0.1:$PORT" --pid "$SERVER_PID" --db "$DB_URL" \
    --api "$API" --stages "$STAGES" --repeats "$REPEATS" --warmup "$WARMUP" --duration "$DURATION" \
    --label "$LABEL-$API" --out "$OUT" $LOAD_FLAGS
  # Idle sweep cost with the orders this phase left behind (all still active).
  [ "$SWEEPS" = 1 ] || { stop_server; continue; }
  sleep 10
  for rep in $(seq 1 "$REPEATS"); do
    npx tsx scripts/bench/load.ts --mode sweep --pid "$SERVER_PID" --db "$DB_URL" --idle 30 \
      --label "$LABEL-$API-sweep-$rep" --out "$OUT"
  done
  stop_server
done

# Idle sweep cost with no orders at all (fresh database).
if [ "$SWEEPS" != 1 ]; then rm -rf "$LOGS"; echo "results in $OUT/$LABEL-*.jsonl"; exit 0; fi
fresh_db
start_server empty
sleep 10
for rep in $(seq 1 "$REPEATS"); do
  npx tsx scripts/bench/load.ts --mode sweep --pid "$SERVER_PID" --db "$DB_URL" --idle 30 \
    --label "$LABEL-empty-sweep-$rep" --out "$OUT"
done
stop_server
rm -rf "$LOGS"
echo "results in $OUT/$LABEL-*.jsonl"
