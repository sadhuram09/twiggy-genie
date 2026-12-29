#!/usr/bin/env bash
# V2.3 two-process verification (docs/v2/V2_3_DISTRIBUTED_STATE.md §8). LOCAL ONLY.
#
#   BENCH_DB_ADMIN_URL=postgres://tgtest@127.0.0.1:55432/postgres \
#     scripts/bench/multi-instance.sh [postgres|memory]
#
# Starts two production server processes (no model keys, no .env) on one fresh local database,
# with the given RATE_LIMIT_STORE, and runs scripts/bench/multi-instance.ts against both.
set -euo pipefail
cd "$(dirname "$0")/../.."

STORE=${1:-postgres}
ADMIN=${BENCH_DB_ADMIN_URL:?set BENCH_DB_ADMIN_URL to a local PostgreSQL admin URL}
case "$ADMIN" in
  postgres://*@127.0.0.1:*|postgres://*@localhost:*) ;;
  *) echo "refusing non-local database" >&2; exit 2 ;;
esac
DB_NAME=twiggy_bench_test
DB_URL="${ADMIN%/*}/$DB_NAME"
NODE=$(command -v node)
LOGS=$(mktemp -d)
KEY="mi:$(openssl rand -base64 32)" # both processes share the vault key ring, as in production
PIDS=()

psql "$ADMIN" -qc "drop database if exists $DB_NAME" -c "create database $DB_NAME"
env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/migrate.ts > /dev/null
env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/seed.ts > /dev/null
test -f dist/server/main.js || pnpm -s build

start() {
  env -i HOME="$HOME" DATABASE_URL="$DB_URL" NODE_ENV=production HOST=127.0.0.1 PORT="$1" \
    GENIE_VAULT_KEYS="$KEY" GENIE_VAULT_ACTIVE_KEY_ID=mi RATE_LIMIT_STORE="$STORE" \
    RATE_LIMIT_INSTANCES=2 LOG_LEVEL=warn "$NODE" dist/server/main.js > "$LOGS/server-$1.log" 2>&1 &
  PIDS+=($!)
}
stop() { for p in "${PIDS[@]}"; do kill "$p" 2> /dev/null || true; wait "$p" 2> /dev/null || true; done; rm -rf "$LOGS"; }
trap stop EXIT

start 3991
start 3992
for port in 3991 3992; do
  for _ in $(seq 1 60); do
    curl -fsS "http://127.0.0.1:$port/readyz" > /dev/null 2>&1 && break
    sleep 0.5
  done
done

EXPECT=shared
OUTAGE=--outage
if [ "$STORE" = memory ]; then EXPECT=memory; OUTAGE=; fi
# The outage check stops and restarts this isolated local server (never any other).
export OUTAGE_PGDATA="$PWD/.tmp/pg" OUTAGE_PG_CTL=$(command -v pg_ctl || echo /usr/lib/postgresql/16/bin/pg_ctl)
export OUTAGE_PGOPTS="-p 55432 -k $PWD/.tmp/sock -c listen_addresses=127.0.0.1 -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=all"
case "$ADMIN" in *:55432/*) ;; *) OUTAGE= ;; esac
npx tsx scripts/bench/multi-instance.ts --a http://127.0.0.1:3991 --b http://127.0.0.1:3992 \
  --db "$DB_URL" --admin "$ADMIN" --expect "$EXPECT" $OUTAGE
