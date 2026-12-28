#!/usr/bin/env bash
# V2.2: Genie confirmation-path overhead, memory vault vs durable vault (LOCAL ONLY).
#   BENCH_DB_ADMIN_URL=postgres://tgtest@127.0.0.1:55432/postgres scripts/bench/confirm.sh <label>
set -euo pipefail
cd "$(dirname "$0")/../.."

LABEL=${1:?usage: confirm.sh <label>}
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
LOGS=$(mktemp -d)
BASE="http://127.0.0.1:$PORT"
test -f dist/server/main.js || pnpm -s build

for VAULT in memory durable; do
  psql "$ADMIN" -qc "drop database if exists $DB_NAME" -c "create database $DB_NAME"
  env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/migrate.ts > /dev/null
  env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/seed.ts > /dev/null
  psql "$DB_URL" -qc "create extension if not exists pg_stat_statements"
  if [ "$VAULT" = durable ]; then
    VAULT_ENV=(GENIE_VAULT_KEYS="bench:$(openssl rand -base64 32)" GENIE_VAULT_ACTIVE_KEY_ID=bench)
  else
    VAULT_ENV=(GENIE_VAULT=memory)
  fi
  env -i HOME="$HOME" DATABASE_URL="$DB_URL" NODE_ENV=production HOST=127.0.0.1 PORT="$PORT" \
    LOG_LEVEL=warn "${VAULT_ENV[@]}" "$NODE" dist/server/main.js > "$LOGS/server-$VAULT.log" 2>&1 &
  PID=$!
  for _ in $(seq 1 60); do curl -fsS "$BASE/readyz" > /dev/null 2>&1 && break; sleep 0.5; done
  npx tsx scripts/bench/confirm.ts --base "$BASE" --db "$DB_URL" --vault "$VAULT" \
    --label "$LABEL-$VAULT" --out "$OUT"
  kill -INT "$PID"; wait "$PID" || true
done
rm -rf "$LOGS"
