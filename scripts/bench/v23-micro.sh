#!/usr/bin/env bash
# V2.3 micro-benchmarks (docs/v2/V2_3_DISTRIBUTED_STATE.md §10). LOCAL ONLY.
#   BENCH_DB_ADMIN_URL=postgres://tgtest@127.0.0.1:55432/postgres scripts/bench/v23-micro.sh <label>
set -euo pipefail
cd "$(dirname "$0")/../.."
LABEL=${1:?usage: v23-micro.sh <label>}
ADMIN=${BENCH_DB_ADMIN_URL:?set BENCH_DB_ADMIN_URL to a local PostgreSQL admin URL}
case "$ADMIN" in
  postgres://*@127.0.0.1:*|postgres://*@localhost:*) ;;
  *) echo "refusing non-local database" >&2; exit 2 ;;
esac
DB_URL="${ADMIN%/*}/twiggy_bench_test"
OUT=${BENCH_OUT:-bench/results/v2_3}
mkdir -p "$OUT"
: > "$OUT/$LABEL.jsonl"
for rep in $(seq 1 "${BENCH_REPEATS:-3}"); do
  psql "$ADMIN" -qc "drop database if exists twiggy_bench_test" -c "create database twiggy_bench_test"
  env MIGRATION_DATABASE_URL="$DB_URL" DATABASE_URL="$DB_URL" npx tsx scripts/db/migrate.ts > /dev/null
  npx tsx scripts/bench/v23-micro.ts --db "$DB_URL" >> "$OUT/$LABEL.jsonl"
done
echo "results in $OUT/$LABEL.jsonl"
