# V2.1 performance profile (V1, local)

- **Status:** measured.
- **Code:** `src/` identical to `v1.0.0`.
- **Script:** `scripts/bench/profile.sh`.
- **Results:** `bench/results/v1-local-{statements,top-statements,cpu-profile,profile-load,memory-*,nondue-sweep-*}.jsonl` and `v1-local-explain.txt`.
- **Scope:** all EXPLAIN ANALYZE runs were on the isolated `twiggy_bench_test` database. These are **local** results.

Each item is labelled either **proven** (a measurement or experiment shows the cause) or **observation** (a measured effect whose cause is not yet established).

## 1. Statements per request, by endpoint

One user, 50 sequential calls per step, on a fresh database with no active orders, counted with `pg_stat_statements`.

| Step | Statements per request |
|---|---|
| search (catalogue served from memory) | 5.1 |
| menu | 4.1 |
| cart view | 6.1 |
| cart set | 13.3 |
| preview | 17.1 |
| **cart set + preview + place** (one checkout cycle, 3 requests) | **89.6**, so place alone is ≈ 59 |
| profile (`GET /api/profile`) | 16.4 |

**Proven:**
- Every authenticated request pays a fixed cost: a token lookup, plus a throttled `last_used_at` update.
- Search returns no database rows of its own, yet still costs about 5 statements. That is the authentication, plus loading the shopper's restrictions for filtering.

**Observation: repeated reads.** In the 20-user load run (`top-statements`):
- `addresses` was read **2,505 times for 501 placements** (about 5 per checkout cycle).
- `dishes` was read **1,503 times** (3 per cycle: cart set, preview and place each re-read the same rows).
- `auth_tokens` was read 4,007 times (about 1.2 per request).

The shopper (profile, allergens, addresses) is reloaded inside each transaction by design, because of the row-lock order. Whether the reads can be merged without weakening those locks is a V2.6 question, not a conclusion.

## 2. The order-status sweep

**Proven: the sweep's cost depends on the number of active orders, not on the number that are due.**
- **Cause:** every 5 s, `OrderService.advanceDue()` selects up to 200 non-terminal orders (`orders.ts:285-299`, via `start.ts:93-108`) and opens one locking transaction for each, whether or not anything is due.
- **Experiment:** `SIM_TIME_SCALE=1` (a slow lifecycle), with 470 active orders, almost none of them due.

| Window | Status events added | DB transactions/s | Order-row locks/s | Server CPU |
|---|---|---|---|---|
| 1 | 0 | 45.5 | 43.4 | 16.3% |
| 2 | 0 | 47.2 | 45.5 | 21.0% |
| 3 | 196 | 47.5 | 44.5 | 14.5% |

In windows 1 and 2, all ~1,250 row locks did no work.

**Due orders** (default lifecycle, after the load phases): about 2,600 active orders gave 42–46 locks/s and 460–570 status events per 28 s. That is the same lock rate, which is capped by `LIMIT 200` every 5 s.

**Proven: candidate selection is a sequential scan with a top-N sort of every non-terminal order.** There is no index on `(status, placed_at)`. EXPLAIN: `Seq Scan on orders … Filter: status <> ALL (…)` → `Sort … top-N heapsort` → `Limit 200`. It is cheap at 501 rows, but it grows with the table.

**Observation: with more than 200 active orders, the sweep only reaches the oldest 200** in each cycle. Newer orders advance when they are read: tracking and history call the same lazy advance. So status is correct whenever it is read, but the background sweep is effectively a queue. This changes nothing a user sees today, and V2.6 should keep that property.

**Empty database:** 0.6 transactions/s and 0 locks/s. That is the floor.

## 3. CPU profile

**Setup:** REST, 20 users, 60 s, under `--cpu-prof`. 88.9 s were profiled in total, including startup and shutdown.

**Self-time by group:**

| Group | Self time |
|---|---|
| idle | 16.9% |
| native socket writes (`writeBuffer`, `writev`; native frames have no URL) | 15.8% |
| program and GC | 6.0% |
| other runtime internals (microtasks and the like) | 4.5% |
| `drizzle-orm` (query building, `is()` entity checks, `buildQueryFromSourceParams`) | 22.6% |
| `postgres` (driver: protocol and result parsing) | 11.1% |
| application search scoring (`domain/search.js`) | 3.0% |
| undici, Buffer, Hono, `@hono/node-server`, streams | about 7% |
| module resolution (startup) | 1.2% |

The first four rows add up to the 43.2% that the summary script reports as a single group. The script groups native frames that have no URL together with idle, so the 15.8% of socket writes is shown separately here.

**Proven:** the query builder and the driver together take **33.7%** of profiled time, which is more than half of the non-idle CPU. The application's own logic, such as search scoring, is small.

**Observation:** `drizzle-orm`'s `is()` alone is 5.4%. Prepared or reused query objects on the hottest paths are a V2.6 candidate, to be measured before and after.

**Not proven:** whether socket writes are mostly PostgreSQL traffic or HTTP responses. The profile does not separate them.

## 4. Pool behaviour

- **Pool size:** in the baseline, the pool reaches its maximum of 10 connections from 10 users upwards, with up to 8–9 active at once (`V2_1_BENCHMARK_BASELINE.md`).
- **Driver metrics:** the driver exposes no wait time, so how long requests queue for a connection is **not measured**. A V2.4 metric is planned.
- **Proven, availability defect K-06** (`V2_1_FAULT_INJECTION.md`):
  - A code path that waits for a second pooled connection while holding a transaction can exhaust the pool permanently.
  - Details are withheld from this public document until the owner decides on the competition deployment.
  - Separately, the V1 database client has no statement timeout, no idle-in-transaction timeout and no pool acquire timeout. A stuck transaction therefore never ends by itself (configuration in `src/server/db/client.ts`).

## 5. Memory

| Measurement | RSS |
|---|---|
| Fresh server, idle | 150–253 MB (1-user stage, varies with start-up) |
| After run 1 (10 users, 60 s) | 340 MB |
| After run 2 | 315 MB |
| After run 3 | 351 MB |
| After 30 s idle | 352 MB |
| Peak at 50 users (REST / MCP) | 364 / 389 MB |

**Observation:**
- No upward trend across three consecutive minutes: run 2 was lower than run 1.
- RSS does not fall back to the fresh-start level after the load ends.
- Three minutes is too short to rule out a slow leak. A 30-minute soak run is planned in V2.6.
- Peak RSS stays below the 512 MB of Render Free locally. The headroom there is not measured.

## 6. AI baseline (historical, no new model calls)

**Source:** `bench/results/ai-baseline-historical.json`, aggregated from `eval/results/*.json`.
- Single runs from December 24–25, 2026.
- Token counts are as reported by the provider. Cases with no reported usage are excluded from the token medians.
- No case text is included.

| Run (git) | Model | Cases | Input tokens per case (median) | Output tokens per case (median) | Model calls per case (mean) | Tool calls per case (mean) | Input tokens per model call (median) | Turn p50 / p95 / max (ms) | Provider errors |
|---|---|---|---|---|---|---|---|---|---|
| M6 official final (`fcde1a3`) | gemini-3.1-flash-lite | 40 | 15,107 | 239 | 5.38 | 3.45 | 2,982 | 4,980 / 11,122 / 29,107 | none |
| M6 baseline (`8644527`) | gemini 3.5 and 3.1 flash-lite | 40 | not reported | not reported | 6.28 | 4.47 | — | 5,435 / 16,149 / 32,581 | 1 RATE_LIMITED |
| Paraphrase (`fcde1a3`) | gemini-3.1-flash-lite | 10 | 14,463 | 226 | 4.80 | 3.10 | 2,799 | 4,713 / 6,955 / 11,135 | none |
| Hinglish r1–r4 (`d5c5b5a`) | gemini-3.5-flash-lite | 12 each | 14,022–15,550 | 206–240 | 4.00–4.33 | 2.92–3.08 | 3,131–3,232 | p95 7,022–14,120 | none |
| M7 regression (`d5c5b5a`) | gemini-3.5-flash-lite | 10 | 27,778 | 257 | 8.40 | 6.30 | 3,359 | 5,318 / 15,160 / 27,710 | none |
| M7B regression (`189ff23`) | gemini-3.5-flash-lite | 10 | 24,565 | 240 | 7.40 | 5.40 | 3,306 | 5,199 / 13,602 / 17,425 | 1 PROVIDER_BUSY |
| Groq official r1 and r2 (`189ff23`) | openai/gpt-oss-120b | 4 and 2 | 14,185 and 15,729 | 759 and 953 | 4.0 and 5.5 | 2.0 and 3.5 | 2,837 and 2,840 | p95 28,903 and 8,756 | 2 PROVIDER_ERROR (r1) |

**Context growth across turns (proxy):**
- The median input tokens **per model call**, grouped by how many typed user turns a case had.
- M6 final: 2,218 (1 turn, n=6) → 3,016 (2, n=2) → 2,993 (3, n=28) → 3,158 (4, n=4).
- M7B: 2,541 (1) → 3,241 (2) → 3,426 (3, n=8).
- **Observation:** most of each call is the fixed prefix (system prompt and tool definitions, about 2.2–2.5k tokens). History adds a few hundred tokens per turn.

**What the stored data does not contain:**
- Per-call model latency (only per-turn totals).
- Tool latency inside a turn.
- Per-turn token counts.

The final real-model regression logs (`V2_CURRENT_STATE_AUDIT.md` §4) put provider time at a median of 4.8 s per turn and a maximum of 12.0 s, over 9 turns. Tool execution without a model is the MCP benchmark: p50 of 24–63 ms per tool at 1 user. **Model time dominates turn latency** by about two orders of magnitude.

**Gaps to close in V2.4 and V2.8:** spans per model call and per tool call, and token counts per turn.

## 7. Root causes and remaining uncertainty

| Finding | Status |
|---|---|
| Idle sweep cost: O(active orders), independent of due orders | **Proven** (experiment §2) |
| Sweep candidate query: sequential scan plus sort, no supporting index | **Proven** (EXPLAIN) |
| The CPU ceiling is about 1 core, with ORM and driver over 50% of non-idle CPU | **Proven** (profile §3, baseline) |
| Repeated shopper and dish reads per checkout cycle | **Measured**; whether they can be removed is open |
| Pool wait time under load | **Not measured** (driver has no metric) |
| Memory growth over long runs | **Open** (3 minutes is not enough) |
| K-06 pool exhaustion | **Proven** (deterministic reproduction; private details) |
| O-01 non-retryable 500 on a connection reset | **Observed**; not pinned |
| Model latency split (provider, tools, orchestration) | **Partially known** (historical totals only) |
