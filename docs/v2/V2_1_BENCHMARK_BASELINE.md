# V2.1 benchmark baseline (V1, local)

**Status:** these are measured results.
- **Code:** `src/` identical to `v1.0.0` (`b85dbb5`). Harness commit `ab32986`.
- **Run:** 2026-12-28, on the machine and setup described in `V2_1_TEST_METHODOLOGY.md`.
- **Local results only.** They are a same-machine baseline for comparing V2 changes, **not production measurements**. Production (Render Free: 0.1 CPU and 512 MB, with Neon over the network) was not measured and will not be load-tested.

**Raw results:** `bench/results/v1-local-rest.jsonl`, `v1-local-mcp.jsonl`, `v1-local-*-sweep-*.jsonl`. Every stage record and every summary is included.

**A note on `git_dirty`:** the MCP result file records `git_dirty: true`. The REST phase's server log was in the result folder while the MCP phase ran; `baseline.sh` now writes server logs to a temporary folder. `src/` and the harness were unchanged.

**How to read the tables:**
- Each value is the **median of 3 runs**. A range is shown as [min–max] across the runs.
- Latencies are in milliseconds, for successful requests.
- Runs are 30 s, after a 5 s warm-up. Each user paces one iteration every 2 s.

**Quality of every run:** across all 30 load runs (15 REST, 15 MCP) the success rate was **100%**. There were **0** duplicate orders and **0** cross-user leaks, and every successful placement returned a distinct order.

**A rejected first attempt:** a first run, paced at 1.5 s, produced 429s from the per-user rate limit. It was discarded (`V2_1_TEST_METHODOLOGY.md` §3).

## 1. REST

| Users | Requests/s | CPU (% of 1 core) | Peak RSS (MB) | DB transactions/s | Statements/request | Pool max / active max |
|---|---|---|---|---|---|---|
| 1 | 2.9 [2.8–3.1] | 11 [11–12] | 180 [150–253] | 17.3 | 22.1 | 1 / 1 |
| 5 | 17.4 [17.2–17.5] | 65 [43–68] | 281 [230–318] | 90.1 | 18.7 | 5 / 3 |
| 10 | 34.8 [34.6–35.5] | 76 [61–81] | 332 [261–341] | 141.0 | 15.4 | 10 / 7 |
| 20 | 55.5 [54.2–66.0] | 97 [92–106] | 351 [350–351] | 181.5 | 13.5 | 10 / 8 |
| 50 | 81.1 [78.8–90.1] | 107 [106–111] | 364 [358–365] | 245.4 | 12.6 | 10 / 8 |

**p50 and p95 latency** (p95 range in brackets):

| Users | search | menu | cart set | preview | place | track |
|---|---|---|---|---|---|---|
| 1 | 30 / 76 [73–77] | 16 / 28 [23–68] | 51 / 81 [75–153] | 41 / 90 [60–124] | 58 / 127 [81–161] | 18 / 44 [32–53] |
| 5 | 40 / 129 [53–132] | 28 / 70 [31–76] | 85 / 178 [87–328] | 64 / 160 [75–264] | 94 / 247 [124–258] | 30 / 88 [36–108] |
| 10 | 27 / 205 [44–233] | 17 / 137 [32–164] | 61 / 491 [92–515] | 51 / 386 [77–472] | 74 / 612 [120–691] | 21 / 180 [37–216] |
| 20 | 91 / 652 [362–659] | 63 / 500 [297–540] | 184 / 664 [440–680] | 157 / 565 [400–650] | 235 / 922 [561–929] | 66 / 366 [219–395] |
| 50 | 857 / 1,636 [1,289–1,845] | 673 / 1,351 [1,089–1,489] | 495 / 1,044 [860–1,058] | 475 / 933 [754–978] | 703 / 1,339 [1,118–1,440] | 376 / 782 [669–806] |

**p99** (median of runs):

| Users | search | menu | cart set | preview | place | track |
|---|---|---|---|---|---|---|
| 10 | 262 | 191 | 578 | 480 | 736 | 244 |
| 20 | 851 | 791 | 899 | 691 | 1,043 | 509 |
| 50 | 2,182 | 1,860 | 1,284 | 1,301 | 1,568 | 1,033 |

With 1 user there are about 20 samples per step in a run, so p99 equals the maximum and is not reported.

## 2. MCP (the same workload over `/mcp`, one MCP client per user)

| Users | Requests/s | CPU (% of 1 core) | Peak RSS (MB) | DB transactions/s | Statements/request | Pool max / active max |
|---|---|---|---|---|---|---|
| 1 | 3.1 [2.9–3.1] | 14 [14–18] | 185 [179–254] | 20.5 | 23.8 | 3 / 1 |
| 5 | 17.5 [17.4–17.7] | 58 [55–73] | 344 [303–348] | 107.6 | 21.4 | 6 / 3 |
| 10 | 34.8 [33.7–35.2] | 80 [75–85] | 379 [365–380] | 175.2 | 17.6 | 10 / 6 |
| 20 | 63.5 [61.8–65.5] | 106 [105–107] | 383 [383–387] | 262.6 | 15.2 | 10 / 8 |
| 50 | 71.2 [67.7–72.3] | 109 [109–111] | 389 [388–393] | 264.7 | 14.3 | 10 / 9 |

**p50 and p95 latency** (p95 range in brackets):

| Users | search | menu | cart set | preview | place | track |
|---|---|---|---|---|---|---|
| 1 | 32 / 93 [74–98] | 24 / 65 [49–78] | 55 / 109 [97–176] | 47 / 83 [75–95] | 63 / 154 [114–183] | 25 / 85 [51–92] |
| 5 | 27 / 62 [58–98] | 22 / 57 [53–68] | 59 / 108 [102–201] | 47 / 80 [78–159] | 61 / 151 [114–180] | 24 / 55 [52–85] |
| 10 | 29 / 130 [109–152] | 23 / 98 [85–118] | 53 / 342 [304–351] | 45 / 261 [238–271] | 72 / 358 [341–389] | 26 / 116 [101–123] |
| 20 | 294 / 563 [473–616] | 226 / 487 [389–530] | 285 / 543 [455–598] | 250 / 448 [415–518] | 323 / 630 [521–639] | 152 / 291 [272–350] |
| 50 | 976 / 1,681 [1,558–1,766] | 817 / 1,472 [1,393–1,552] | 649 / 1,096 [971–1,836] | 687 / 1,066 [962–1,814] | 767 / 1,182 [1,014–1,682] | 564 / 814 [794–887] |

**p99 at 50 users:** search 1,918, place 1,295.

**These MCP figures double as the tool-execution latency for Genie**, which calls the same tools over HTTP. The model's own latency comes on top (see `V2_1_PERFORMANCE_PROFILE.md` §6).

## 3. Order-status sweep at idle (30 s windows, 3 runs each)

| Database state | Active orders | DB transactions/s | Statements/s | Order-row locks/s | Status events added per 28 s | Server CPU (% of 1 core) |
|---|---|---|---|---|---|---|
| Empty (fresh) | 0 | 0.6 [0.6–0.7] | 0.4 | 0 | 0 | 0.2–2.6 |
| After the REST phase | 2,596–2,888 | 44.6 [43.4–45.5] | 178.7 [172.8–184.1] | 44.0 [42.3–46.1] | 490–517 | 21.7–28.7 |
| After the MCP phase | 2,365–2,682 | 46.2 [42.9–48.9] | 186.1 [171.5–194.2] | 44.0 [43.2–46.6] | 458–572 | 20.1–33.6 |

An idle server holding about 2,500 active orders spends 20–34% of a core and about 45 database transactions/s on the sweep. The ceiling is set by the sweep's batch limit (200 orders every 5 s), not by how many orders are due. See `V2_1_PERFORMANCE_PROFILE.md` §2.

## 4. What the baseline shows (observations)

1. **The single process saturates at about one core.**
   - REST reaches 97% CPU at 20 users and 107% at 50; MCP reaches 106–109%.
   - Past that point throughput levels off (REST about 81 requests/s, MCP about 71) while latency grows with the queue.
   - Up to 10 users, p50 stays below 100 ms for every step.
2. **The pool reaches its 10-connection limit from 10 users upwards.** As many as 8–9 connections are active at once. The pool is near full at the same point where CPU saturates, so it is not shown to be the bottleneck. Pool wait time is not measured by the driver (a V2.4 metric).
3. **Statements per request fall as concurrency rises** (REST 22.1 → 12.6). A fixed number of statements per iteration is spread over more requests, and the cheap cross-user probe only runs with 2 or more users. Per-endpoint counts are in the performance profile.
4. **Variance is largest at the edge of saturation.** At 10 users the REST cart-set p95 ranges from 92 to 515 ms across runs. Single runs are therefore not reliable for comparisons; every V2 comparison uses at least 3 runs.
5. **The sweep's background work grows with the number of orders** and competes with the load in later stages. Each stage record includes `active_orders_at_start`. The sweep is a confounder that V2.6 removes, and the effect will be measured then.
6. **MCP costs more than REST** at the same load: 1.2–1.4× the statements per request, about 15% more RSS, and slightly lower throughput when saturated.

## 5. Proposed V2 targets (same machine, same harness, N=3, medians)

| Metric | V1 baseline | V2 target | Phase |
|---|---|---|---|
| Idle sweep transactions/s with about 2,500 active orders | 44.6 | ≤ 1 | V2.6 |
| REST throughput at 50 users | 81.1 requests/s | ≥ 105 (≥ 1.3×) | V2.6 |
| REST place p95 at 20 users | 922 ms | ≤ 650 ms | V2.6 |
| REST statements per place cycle (cart set + preview + place) | see profile §1 | −25% | V2.6 |
| Peak RSS at 50 users (REST / MCP) | 364 / 389 MB | < 400 MB (no regression) | all |
| Success rate and integrity at every stage | 100% / 0 / 0 | unchanged | all |
| p95 overhead of tracing on, no exporter (20 users) | — | ≤ 5% | V2.4 |
| p95 at 20 users after the V2.3 idempotency layer | as above | ≤ baseline × 1.10 | V2.3 |
