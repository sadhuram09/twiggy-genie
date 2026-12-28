# V2 current state audit (V1 as frozen)

- **Status:** V2.0 research. Nothing in this document is a V2 feature. It describes V1 as it is.
- **Audited code:** application commit `b85dbb5`, which production runs and which is tagged locally as `v1.0.0`. Documentation commit `b68157a`.
- **Branch:** `v2/develop`, created from `b68157a`. `main` and production are unchanged.
- **Date:** 2026-12-28.

## 1. Method

- **Code reading:** every component named below, with file and line references at `b85dbb5`.
- **Records:**
  - `DECISION_LOG.md` (99 entries)
  - the independent audits A1, A2 and A3
  - `docs/FINAL_RELEASE_REPORT.md`
  - the evaluation results in `eval/results/`
- **New local measurements** (section 4):
  - **Load test:** an isolated database, `twiggy_bench_test`, on the local PostgreSQL 16 cluster, freshly migrated and seeded. The production build ran with no model keys, and the load test used synthetic guest users.
  - **Profiling:** a V8 CPU profile, and `pg_stat` counters.
  - **No production access:** nothing touched production, the production database or the shared Gemini quota.
- **Model figures:** these come from the logs of the final real-model regression (December 2026, 10 turns) and from the recorded M6 result. No new model calls were made.

A finding is **verified** only if the code path was read and, where stated, measured. Code-path findings that have no reproducing test yet are marked so. Each gets a reproducing test before it is fixed (see the implementation plan).

## 2. What V1 already does well (keep)

- **Checkout:**
  - Each order needs a preview. The confirmation is bound to the cart version, a hash of the lines, the profile version, a hash of the address, and the total.
  - Only the SHA-256 of the confirmation is stored (`confirmations.token_hash`).
  - Placing an order is idempotent for a given confirmation. A replay returns `replayed: true`.
  - A partial unique index allows only one issued confirmation per user (`confirmations_one_issued_per_user`).
- **Guardrails:**
  - Diet and allergen conflicts can never be approved away.
  - An explicit spending limit can only be raised with a session token (`PUT /api/cart/spending-limit`).
  - Approval challenges are bound to the version they were issued for. A stale approval is re-asked (A2-02).
- **Genie safety:**
  - A voice transcript can never confirm an order.
  - Conditional or mixed-language affirmations are not approvals (A2-01: other scripts → `other`).
  - A chat restriction reaches other channels only through an explicit profile save (A1 closure).
- **Raw confirmation ids** never reach the model or the browser. The server keeps them in the vault (`src/server/genie/vault.ts`).
- **Logs:** the logger redacts `tg_` and `cnf_` values, API keys and DSN passwords. The access log records paths only.
- **Tests:**
  - 478 unit tests, 258 integration tests against PostgreSQL, and 33 Playwright tests.
  - Three smoke suites.
  - CI checks migrations against the schema and runs the seed twice to prove it is idempotent.
- **MCP:** 8 tools with output schemas. Both protocol eras are verified (`smoke:mcp` 23/23 each, Inspector CLI 2.20.0).

V2 keeps all of this. Where a V2 design touches one of these properties, the design states how that property is preserved.

## 3. Verified limitations

Severity reflects a multi-instance or production-grade target. Several items are acceptable for the single-instance competition deployment and are documented there as accepted risks (A2 residual risks; FINAL_RELEASE_REPORT §2).

| ID | Limitation | Evidence | Severity for V2 target |
|---|---|---|---|
| L-01 | **Pending confirmations live only in process memory.** A restart loses every held preview. | `vault.ts` (a `Map` keyed by `userId:conversationId`). `agent.ts:1651`: when `vault.take` returns nothing, the reply is "expired or is no longer valid, so nothing was ordered". | Medium on its own: the user re-previews. |
| L-01a | **A restart after an uncertain placement can make Genie say "nothing was ordered" when the order may exist.** After a lost reply, the entry goes back into memory only (`agent.ts:1684-1705`, the A1-06 path). After a restart, or a crash during `placeApproved`, the next Confirm takes the L-01 branch. That branch does not look up the confirmation row's status or its order. | Code path read. No reproducing test yet (planned first in V2.1). | **High** (it reports the wrong order outcome). |
| L-02 | **Rate limits are in-memory fixed windows, per process.** They reset on restart, and a window boundary allows up to twice the limit in a burst. | `auth/rate-limit.ts:79-88`: 10 limiters, for example `apiPerUser` 300/min, `mcpPerToken` 300/min, `genieTurnsPerUser` 60/h. | Medium. Low for one instance. |
| L-03 | **The concurrency cap counts only this process's turns.** | `agent.ts:307,576` (`#activeTurns`, `GENIE_MAX_CONCURRENT_TURNS=8`). | Medium if there is more than one instance. |
| L-04 | **The turn lease is not renewed, and there is no fencing token for downstream writes.** Two things guard each turn: the lease (`busy_until`, the turn timeout plus 75 s) and the optimistic `state_version`. The release is guarded by the lease value (`store.ts:197-202`). Writes through MCP and commerce do not carry the lease, so a turn that runs past its lease could overlap with a new one. | `store.ts:156-202`. A1 deferred item 3. | Medium; low in practice, because the lease is longer than the turn timeout. |
| L-05 | **No server-side idempotency key for Genie messages.** The browser holds back a blind resend. The server cannot deduplicate a message that arrives twice (for example, from two tabs or a retrying client). | A1 deferred item 5. | Medium. |
| L-06 | **The provider chain has no health state beyond a daily-quota cool-down, and there is no global AI budget.** It has no circuit breaker, no per-user token budget and no cost accounting. Fallback is allowed only when no writes have happened, nothing is pending and no text has been streamed (A1-10). | `genie/provider.ts`; A1-09; A2 residual "No global daily AI budget". | Medium (availability and cost). |
| L-07 | **Restrictions:** a chat restriction applies only to that conversation unless it is saved to the profile. There is no restriction scoped to an order or a session. Devanagari allergen terms are refused in profile input. Detection is based on patterns. | A1 deferred items 1 and 4; A2 residual "Pattern-based text checks". | Medium (safety UX). |
| L-08 | **Consent from external MCP clients is supplied by the client.** The server binds acknowledgements to issued challenges, but cannot prove a human gave them. | A2 residual risk 1. | Medium (an inherent limit of the protocol, which elicitation partly addresses). |
| L-09 | **MCP authentication uses static bearer tokens only.** There is no OAuth protected-resource metadata or authorization-server discovery. A client that connects only through the MCP authorization flow cannot connect. | `auth/` and `mcp/` code; there is no `/.well-known/oauth-protected-resource`. | Medium (reach). |
| L-10 | **Observability is structured JSON logs only.** There is no tracing, no metrics endpoint, no cost estimate and no alerting. Token counts are already logged once per turn (`genie turn` lines: `input_tokens`, `output_tokens`, `provider_ms`, `total_ms`). | Logger and agent. | Medium. |
| L-11 | **CPU limits throughput** (section 4). One process saturates at about 1.1 cores, at roughly 55–75 requests/s for the mixed commerce workload on the test machine. The Render Free plan gives 0.1 CPU. | Section 4. | Medium (sizing). |
| L-12 | **The lifecycle sweep does work proportional to the number of active orders every 5 s.** It selects up to 200 non-terminal orders and opens one locking transaction per order, whether or not anything is due. Measured with 1,373 active orders: about 35 transactions/s on an idle server. | `start.ts:93-108`, `orders.ts:285-299`; measurement in section 4. | Low today (small volumes); Medium at scale (it keeps the database busy). |
| L-13 | **Model context cost.** The median turn sends 5,747 input tokens (range 2,530–10,513, n=9). M6 averaged 5.38 model calls and 3.45 tool calls per case. Most of the input is the system prompt and tool schemas, re-sent on every step. | `.tmp/eval-server.log` turn lines (local only); `eval/results/…official-local-final.json`. | Medium (latency and quota). |
| L-14 | **Evaluation:** one run per configuration, with no variance estimate. Model evaluations are not part of CI. CI runs only on pushes to `main` and on pull requests, so a push to `v2/develop` alone does not run CI. | `eval/results/*.json`; `.github/workflows/ci.yml:3-6`. | Medium. |
| L-15 | **Voice was tested physically in Chrome only.** MDN does not mark `SpeechRecognition` as Baseline. | README known limitations; MDN. | Low–Medium. |
| L-16 | **No accessibility audit has been performed.** | README known limitations. | Medium (no compliance claim is made). |
| L-17 | **Memory headroom:** RSS was 237 MB idle and peaked at 375 MB at 50 concurrent synthetic users, against the 512 MB of Render Free. | Section 4. | Low–Medium. |

### Not limitations (checked)

- **Search does not query the database.** The catalogue is held in memory and refreshed every 60 s (`CATALOG_SYNC_MS`). The measured database work per search is 0 table scans.
- **Sequential scans on `restaurants` (120 rows), `auth_tokens` and `cart_items` are what the planner should choose at this size.** No missing index was observed. The confirmation invalidation update uses `confirmations_one_issued_per_user` (checked with EXPLAIN ANALYZE). Index work belongs with a larger synthetic dataset (implementation plan, V2.6), not before.
- **The connection pool** (postgres.js, at most 10 connections, 30 s idle timeout) caused no errors at 50 concurrent users locally.

## 4. Baseline measurements (local, V1 `b85dbb5`)

**Environment:**
- WSL2 on 12 logical cores, Node 24.24.0, with the production build (`NODE_ENV=production`, `LOG_LEVEL=warn`).
- The local PostgreSQL 16 cluster and the isolated `twiggy_bench_test` database (7 migrations, the seed's 120 restaurants and 3,000 dishes).
- One process and no model keys.
- The database runs on the same machine, so network latency is close to zero. These figures are therefore **not** production figures. They are a regression baseline for the same machine.

**Workload:**
- **Users:** each virtual user is a separate synthetic guest (`POST /api/eval/token`).
- **Loop:** every 1.2 s it runs `search` → `menu R001` → `cart set D0005×1` → `checkout preview` → `place order`.
- **Rate limits:** this pacing stays below the 300/min per-user API limit, so they are not tripped.
- **Stages:** each stage runs for 30 s with 5, 20 and 50 concurrent users.
- **Resource sampling:** `/proc` every 500 ms (RSS) and at the start and end of each stage (CPU).
- **Script:** a scratch script (git-ignored `.tmp/bench/load.mjs`). V2.1 replaces it with a committed harness, so later runs are reproducible from the repository.

**Eval-token issuance:** n=50, sequential. p50 23 ms, p95 51 ms.

| Users | Requests/s | Errors | CPU (% of one core) | Peak RSS | search p50/p95 | menu p50/p95 | cart set p50/p95 | preview p50/p95 | place p50/p95 |
|---|---|---|---|---|---|---|---|---|---|
| 5 | 20.7 | 0 | 80 | 275 MB | 42 / 126 ms | 28 / 86 ms | 94 / 281 ms | 78 / 266 ms | 117 / 396 ms |
| 20 (run A) | 54.4 | 0 | 111 | 338 MB | 295 / 857 ms | 237 / 621 ms | 283 / 848 ms | 251 / 709 ms | 380 / 1,250 ms |
| 20 (run B, with profiler) | 64.5 | 0 | 126 | 359 MB | 282 / 498 ms | 232 / 349 ms | — | — | — |
| 50 | 74.3 | 0 | 110 | 375 MB | 829 / 1,466 ms | 650 / 1,163 ms | 466 / 862 ms | 448 / 821 ms | 712 / 1,262 ms |

**Idle RSS** before load: 237 MB. Run B only saved its search and menu figures.

**Observations:**
1. **Latency.** Throughput levels off at about 1.1 cores, so the process is bound by its event loop. Latency then grows with the queue, not with the database.
2. **Run variance.** Runs A and B at 20 users differ by about 40% in search p95. Every V2 comparison therefore uses at least 3 runs and reports the spread.
3. **CPU profile** (run B, 40 s, self time): 38.6% idle, program or GC; 21.3% drizzle-orm; 16.6% socket writes; 10.4% postgres.js; 3.0% search scoring; 5.4% module resolution at startup. Query building and the driver together take more CPU than the application's own logic.
4. **Background sweep.** On an idle server, the database recorded about 35 transactions/s and 35 table accesses/s, all from the lifecycle sweep (L-12). Per-endpoint database counts taken during that period include this noise, so they are not reported. V2.1 measures them with the sweep paused.

**Model turns** (from logs, local real-model regression, n=9 turns with usage reported):

| Measure | Value |
|---|---|
| Input tokens | min 2,530 · median 5,747 · max 10,513 |
| Output tokens | min 10 · median 62 · max 240 |
| Provider time per turn | median 4.8 s · max 12.0 s |

**Historical model results:**
- **M6:** p95 turn 11.1 s; one Gemini 3.1 turn reached the 45 s timeout.
- **M6 official run:** 36/40 strict first attempt, 39/40 with retry, 0 constraint violations, commit `fcde1a3`. This result is preserved unchanged and is not re-labelled.

**Production (Render Free, 0.1 CPU, 512 MB):**
- Not load-tested, and it will not be. The competition deployment is not used for load or fault tests.
- Earlier records: cold start 17.8 s, warm requests about 0.2 s.
- With 0.1 CPU, the CPU-bound ceiling there is expected to be much lower than the local one. This is an expectation, not a measurement.

## 5. Summary for planning

The two highest-value problems are correctness, not scale:
1. **L-01a:** a restart can make Genie report a wrong order outcome.
2. **L-05:** duplicate Genie messages cannot be deduplicated.

The next layer is the state that blocks horizontal scaling (L-02, L-03, L-04), followed by visibility (L-10) and an evaluation that measures variance (L-14). Throughput (L-11, L-12) is cheap to improve once it can be measured repeatably.
