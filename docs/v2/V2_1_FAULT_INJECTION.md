# V2.1 fault injection

- **Suite:** `tests/integration/fault-injection.db.test.ts` (new in V2.1), plus the existing tests named below.
- **Method:** see `V2_1_TEST_METHODOLOGY.md` §4.
- **Code under test:** the V1 results are for V1 code (`src/` identical to `b85dbb5`). Nothing was fixed in V2.1; later fixes are marked with the phase that made them (V2.2: K-01, K-05; V2.3: K-02, K-03, K-04, O-01).

## 1. Scenario matrix

| # | Scenario | Test(s) | V1 result |
|---|---|---|---|
| FI-01 | Server restart after preview, before placement | `genie-agent.db.test.ts` › "after a restart the persisted conversation survives but the preview must be redone" | **Safe, but the preview is lost.** Confirm returns `PREVIEW_EXPIRED`, nothing is placed and the history survives. Limitation L-01 (see FI-12). |
| FI-02 | Order committed, then the response is lost | `genie-agent.db.test.ts` › A1-06 (two tests) | **Correct.** The idempotent retry reports the one order. If every reply is lost, Genie says the outcome is unknown and keeps the same card, and a second press returns the same order. |
| FI-03 | Several lost placement responses, then a restart | `fault-injection` › FI-03 (5 positive tests since V2.2) | **K-01 fixed in V2.2:** the existing order is reported (at once, or after a restart, with the durable vault, the memory vault or a lost key); never a second order. |
| FI-04 | Duplicate Genie messages | `fault-injection` › FI-04 (5 positive tests since V2.3) | **K-02 fixed in V2.3:** a repeat with the same `Idempotency-Key` replays the first outcome with no model call; a concurrent duplicate gets 409; a different message under the key gets 422; a turn interrupted by a crash is reported, never re-run. |
| FI-05 | Duplicate cart mutations | `fault-injection` › FI-05 (7 positive tests since V2.3); `genie-agent` › A1-06 "an add whose reply was lost" | **K-03 fixed in V2.3:** a keyed REST mutation is applied once, also with 50 concurrent deliveries; a conflicting payload gets 422; a refused change records nothing. A Genie add whose reply was lost is not repeated (passes). |
| FI-06 | Concurrent attempts to place the same order | `mcp-adversarial.db.test.ts` › "16 duplicate placement (8 concurrent calls) creates exactly one order"; `fault-injection` › cross-user isolation (8 users) | **Correct.** Exactly one order per confirmation, and another user's confirmation is refused, also concurrently. |
| FI-07 | Database connection interruption | `fault-injection` › FI-07 (3 tests); `db-safety` (V2.3) | **Recovers without a restart.** Placement is exactly-once across an interruption, and the conversation is never left locked. **O-01 addressed in V2.3:** connection failures and outages answer 503 (retryable when nothing was changed, `OUTCOME_UNKNOWN` when a commit's outcome is unknown), never 500. |
| FI-08 | Model provider timeout and overload | `genie-agent.db.test.ts` › "failures and limits": upstream 500; rate-limited primary → fallback; a model out of daily quota is skipped; a hanging model times out; never falls back after a tool call | **Correct** (existing coverage). |
| FI-09 | Network disconnect after a successful tool change | `genie-agent` › A1-06 "an add whose reply was lost"; "a client disconnect after a cart change keeps it once, orders nothing and frees the conversation" | **Correct.** The real cart is reported, and the change is not repeated. |
| FI-10 | An expired conversation lease and overlapping turns | `genie-agent` › A1-08; `fault-injection` › FI-10 (5 positive tests since V2.3); `multi-instance` | **K-04 fixed in V2.3:** fenced leases (token and epoch). A stale worker's state saves, messages, cart changes, MCP tool calls and vault writes are refused; the current holder succeeds; the heartbeat cancels a turn whose lease was taken over. |
| FI-11 | A stale approval after the cart changes | `genie-agent` › A1-07 (approval bound to the cart version); "A1 closure: an old budget approval never authorises a newer challenge" (A2-02) | **Correct** (existing coverage). |
| FI-12 | Recovering a confirmation after a restart | `genie-agent` › "V2.2 (K-05)" and `durable-confirmations` | **K-05 fixed in V2.2:** Confirm works after a restart and places exactly once (memory-vault rollback variant also tested). |

**New tests:** 11 deterministic tests, all passing on V1:
- 4 known-defect pins
- 7 regression tests

They also passed 8 consecutive runs locally. One extra stress reproduction runs only with `FI_STRESS=1`.

**Integration total:** 269 passed, 1 skipped. Before V2.1 it was 258.

## 2. Known-defect register

| ID | V2.0 ref | Severity | Actual V1 behaviour (pinned) | Required V2 behaviour | Fix phase |
|---|---|---|---|---|---|
| **K-01** | L-01a | **High** (states the wrong order outcome) | After an uncertain placement and a restart, the reply is "That order preview has expired or is no longer valid, so nothing was ordered", with `PREVIEW_EXPIRED` and 1 order in the database | Report the existing order (look up the confirmation row and its order), and never say "nothing was ordered" unless the confirmation expired or was superseded with no order | **Fixed in V2.2** (`V2_2_DURABLE_CONFIRMATIONS.md`) |
| **K-02** | L-05 | Medium | A duplicate message with the same `Idempotency-Key` runs a second time | Replay the first outcome, and call the model once | **Fixed in V2.3** (`V2_3_DISTRIBUTED_STATE.md`) |
| **K-03** | L-05 | Medium | A duplicate REST `add` with the same key increments twice | Apply it once, and replay the first reply | **Fixed in V2.3** |
| **K-04** | L-04 | Medium | A stale turn (lease expired) commits, and the current holder's commit is rejected | Reject the stale turn's commit (lease token or epoch fencing) | **Fixed in V2.3**, with fencing at every write boundary, not only the final commit |
| **K-05** | L-01 | Medium | A pending confirmation is lost on restart (`PREVIEW_EXPIRED`) | Confirm works after a restart, placing exactly once | **Fixed in V2.2** |
| **K-06** | — | **High** (availability) | Withheld from this public document; reported to the owner. Reproduced only locally. | — | Owner decision first |

**Rule for fixes:** a configuration switch may turn off a V2 mechanism, but it must never bring back K-01 or K-06. Reconciliation of uncertain placements (K-01) is unconditional in V2.2 and has no off-switch. `V2_IMPLEMENTATION_PLAN.md` is updated to match.

## 3. Observations (not pinned)

### O-01: a request that races a connection reset gets a non-retryable 500

When PostgreSQL connections are killed and a request reaches a pooled connection before its reset has been delivered, the request fails with `500 INTERNAL_ERROR, retryable: false`.
- **Where it was seen:**
  - in early FI-07 runs, before the test waited for the resets to arrive
  - as `eval token failed: 500` in a test that ran right after a connection kill
  - in a standalone driver probe: the first query on a killed connection failed with `ECONNRESET`, and the next query succeeded
- **Why it is not pinned:** it depends on timing.
- **Impact:** a client cannot tell that a retry is safe.
- **V2 target:** map connection errors to `503 SERVICE_UNAVAILABLE` with `retryable: true` (or retry idempotent reads once in the driver), and count them in metrics.
- **V2.3:** addressed. Authentication retries its read once; transaction failures are classified as a known rollback (`503 SERVICE_UNAVAILABLE`, retryable) or an unknown commit outcome (`503 OUTCOME_UNKNOWN`, never retried automatically); other database failures answer 503. With the server stopped, both test processes answered 503 to every probe and recovered within about 0.1 s of its restart (94 and 117 ms in two runs) (`V2_3_DISTRIBUTED_STATE.md` §7). Metrics remain for V2.4.

### O-02: concurrent requests could hang every pooled connection

**Symptom:**
- In the integration harness, a stress test with 20 concurrent synthetic users sometimes hung indefinitely, with nothing timing out.
- A snapshot during a hang showed all 12 pooled connections *idle in transaction*, each having sent only `BEGIN` and `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`, and none waiting on a lock.

**Frequency (local):**
- 2 of 14 isolated stress runs
- 2 of 6 full-file runs before the CI test was reduced to 8 users

**Hypotheses ruled out by experiment:**
- REST cart, preview and placement transactions needing a second connection: a pool of 1 serves them without hanging.
- Driver-level queueing: 80 concurrent transactions on 12 connections over 20 rounds completed.

**Status:** **root cause identified in code**, recorded as K-06. Details are withheld from this public document until the owner decides how to handle the competition deployment.

**CI:** the CI test uses 8 users, below the pool size. The 20-user reproduction is kept as an opt-in stress test.

## 4. Reproduction

```bash
TEST_DATABASE_URL=postgres://tgtest@127.0.0.1:55432/twiggy_test \
  npx vitest run --project integration tests/integration/fault-injection.db.test.ts
FI_STRESS=1 TEST_DATABASE_URL=postgres://tgtest@127.0.0.1:55432/twiggy_test \
  npx vitest run --project integration tests/integration/fault-injection.db.test.ts -t stress
```
