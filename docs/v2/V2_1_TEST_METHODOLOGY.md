# V2.1 test methodology

- **Phase:** V2.1, reproducible measurement and fault injection.
- **Code under test:** `src/` at the V2.1 commits is byte-identical to `v1.0.0` (`b85dbb5`), checked with `git diff --quiet b85dbb5 HEAD -- src`. V2.1 adds measurement code and tests only.
- **Location:** every measurement in V2.1 is **local**. None was taken on the competition deployment or its database, and none of them is a production figure.

## 1. Environment

| Item | Value |
|---|---|
| Machine | AMD Ryzen 5 5500U, 12 logical cores, 4.8 GB RAM visible to WSL2 |
| OS | Linux 6.6.87.2-microsoft-standard-WSL2 |
| Node | v24.24.0 (`.node-version`) |
| PostgreSQL | 16.16, local cluster in `.tmp/pg` on 127.0.0.1:55432, started with `shared_preload_libraries=pg_stat_statements`, `pg_stat_statements.track=all` |
| PostgreSQL settings | `max_connections=100`, `shared_buffers=128MB`, `fsync=on`, `synchronous_commit=on`; recorded in each result file |
| Application | production build (`pnpm build`, `NODE_ENV=production`, `LOG_LEVEL=warn`), one process, started with `env -i` so no model keys, `.env` or production URLs reach it |
| Application pool | postgres.js, `max 10`, `idle_timeout 30 s` (V1 default) |
| Lifecycle | `SIM_TIME_SCALE` default (0.1): order statuses advance in simulated time, and the sweep runs every 5 s |

Each result file starts with an `environment` record: machine, git SHA, whether the tree was dirty, the PostgreSQL version and settings, the dataset counts, and the parameters.

**What the environment does not represent:**
- The database is on the same machine, so network latency is close to zero. Production reaches Neon over the network.
- Production runs on Render Free, with 0.1 CPU and 512 MB.
- Results are for **comparing versions on the same machine**. They are not capacity figures for production.

## 2. Dataset

- **Fresh per phase:** `scripts/bench/baseline.sh` drops and recreates `twiggy_bench_test` before each phase.
- **Contents:** migrated (7 migrations) and seeded with the official catalogue (120 restaurants, 3,000 dishes, 6 cities).
- **No leftover orders:** every phase starts with 0 orders, so the order-status sweep starts with no work.
- **Migrate and seed directly:** they are always called with explicit local URLs (`scripts/db/migrate.ts`, `scripts/db/seed.ts`), never through `pnpm db:*`, which reads `.env`.

## 3. Workload (`scripts/bench/load.ts`)

**Users:**
- Each virtual user is its own synthetic guest from `POST /api/eval/token`: veg diet, no allergens, Bengaluru, ₹5,000 budget.
- Users are created once per phase and reused across stages, because eval-token issuance is limited per IP per minute.
- Users never share a cart.

**Each iteration**, paced to one every 2,000 ms per user:

| Step | REST | MCP tool |
|---|---|---|
| search | `POST /api/search` (`paneer`, limit 5) | `search_restaurants` |
| menu | `GET /api/restaurants/R001/menu` | `get_menu` |
| cart_set | `POST /api/cart/items` (D0005 × 1, `set`) | `add_to_cart` |
| preview | `POST /api/checkout/preview` | `preview_order` |
| place | `POST /api/orders` | `place_order` |
| track | `GET /api/orders/:id/track` | `track_order` |
| foreign_track | track the **next** user's latest order: must be refused | `track_order` |

- **Rate limits:** 7 requests every 2 s is about 210 per minute per user, 70% of the V1 per-user limits (300/min for REST, 300/min per MCP token). A first attempt paced at 1.5 s (about 280/min) produced some `429` responses, because a fixed window lets the two runs on either side of a boundary add up. It was discarded and rerun. Any `429` is reported as an error, never hidden.
- **Offered load:** about 3.5 requests/s per user. Once the server saturates, the closed loop slows down instead of piling up requests.
- **Stages:** 1, 5, 10, 20 and 50 concurrent users. Each stage runs **3 times**, with a **5 s warm-up** (not recorded), a **30 s measured window** and a 3 s cool-down between runs.

**Recorded per run:**
- latency p50, p95 and p99 per step (successful requests only)
- success rate, with errors grouped by step and status or code
- throughput
- server CPU (from `/proc/<pid>/stat`, utime+stime, as a percentage of one core) and peak RSS (sampled every 250 ms)
- PostgreSQL transactions per second (`pg_stat_database`) and statements per request (`pg_stat_statements`)
- pool connections, total and active, sampled every 500 ms from `pg_stat_activity`

**Integrity checks per run:**
- each successful placement returned a distinct order
- no confirmation has more than one order in the database
- no cross-user probe succeeded

**Summaries** report the **median of the 3 runs** with the minimum and maximum, which serve as the variation.

**Sweep mode** (`--mode sweep`) records, over an idle 30 s window:
- active orders
- status events added
- transactions per second
- order-row locks per second (`pg_stat_statements` calls on the `SELECT … FOR UPDATE` on `orders`)
- server CPU

It runs 3 times after each load phase (with the orders that phase left behind) and 3 times on an empty database.

## 4. Fault injection

- **Tests:** `tests/integration/fault-injection.db.test.ts`, plus existing tests listed in `V2_1_FAULT_INJECTION.md`.
- **Setup:** a scripted model, the real `/mcp` over HTTP and real PostgreSQL.
- **Simulated restart:** `GenieHarness.restart()` creates a fresh agent and an empty in-memory vault on the same database.
- **Lost replies:** `faults.lostPlaceReplies` and `faults.lostAddReplies` make a request take effect while its reply is lost.
- **Connection interruption:** `pg_terminate_backend` is issued from a separate admin connection.

**Known-defect pins:**
- Tests named `[known defect K-xx]` assert today's **wrong** V1 behaviour.
- They pass on V1, so CI stays green, and each one fails as soon as the behaviour changes. The fix must then replace the pin with the correct assertion, which is written in the test's comment.
- They are deliberately not `it.fails`, which would also pass on an unrelated error.

**Stress reproductions** need an explicit opt-in (`FI_STRESS=1`) and are not CI gates.

## 5. AI baseline

**No new real-model calls were made in V2.1**, because the local Gemini key shares its quota with production. The AI baseline is aggregated from the stored historical result files (`eval/results/*.json`, December 24–25, 2026, single runs). It is saved, with no case text, as `bench/results/ai-baseline-historical.json`.

**Tool execution latency without a model** is the MCP benchmark (section 3), because Genie calls the same MCP tools over HTTP.

## 6. Reproduction

```bash
export PATH=$HOME/.nvm/versions/node/v24.24.0/bin:$PATH
pnpm install --frozen-lockfile && pnpm dataset:fetch && pnpm build
# local PostgreSQL with pg_stat_statements (optional; statement counts are null without it)
pg_ctl -D .tmp/pg -w restart -o "-p 55432 -k $PWD/.tmp/sock -c listen_addresses=127.0.0.1 \
  -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=all"
BENCH_DB_ADMIN_URL=postgres://tgtest@127.0.0.1:55432/postgres scripts/bench/baseline.sh v1-local
# fault injection (CI runs the same file)
TEST_DATABASE_URL=postgres://tgtest@127.0.0.1:55432/twiggy_test \
  npx vitest run --project integration tests/integration/fault-injection.db.test.ts
FI_STRESS=1 TEST_DATABASE_URL=… npx vitest run --project integration \
  tests/integration/fault-injection.db.test.ts -t stress   # O-02 stress reproduction
```

**In CI:**
- `.github/workflows/ci.yml` runs every deterministic suite on pushes to `main` and `v2/**`.
- `.github/workflows/bench.yml` runs the baseline **only when started manually** (`workflow_dispatch`), against a disposable PostgreSQL 18 service, without secrets or deployment.
- Runner results are labelled `ci-runner` and are not compared with local results.

## 7. Rules followed

- No production endpoint, database or deployment was used. The harness refuses non-loopback hosts.
- No model quota was used in V2.1.
- Synthetic guests only. Result files contain aggregates only: no tokens, confirmation ids or user data.
- A number in these documents comes from a committed result file or from a test assertion. Anything else is labelled an observation.
