# V2.3 Distributed state, idempotency, concurrency control and abuse prevention

**Status:** implemented on `v2/develop`. It resolves known defects **K-02** (a duplicate Genie message runs twice), **K-03** (a retried REST cart `add` is applied twice) and **K-04** (a stale turn can still write), and addresses observation **O-01** (a database connection failure surfaced as a non-retryable 500). All four were recorded in `V2_1_FAULT_INJECTION.md`.

**Scope:**
- Not deployed. The competition deployment (`v1.0.0`), `main` and the production database are unchanged.
- All measurements are local. Nothing here is a statement about production capacity.
- K-06 is still withheld. This document does not describe it, and V2.3 does not change the code path concerned (§7.5).

## 1. Problems and root causes

| Defect | What happened in V2.2 | Root cause |
|---|---|---|
| **K-02** | The same Genie message sent twice (a client retry after a dropped stream) ran two model turns and repeated their tool calls. | The `Idempotency-Key` header was ignored. A turn had no identity beyond its content. |
| **K-03** | A REST `add` retried after a lost response incremented the cart again. | No request identity. `add` is not idempotent by nature, unlike `set`. |
| **K-04** | A turn whose lease had expired could still save state, append messages and call tools, while the newer lease holder was refused. | The lock was a timestamp (`busy_until`), with no owner identity. Writes did not check who held the lease. |
| **O-01** | A request that met a reset connection, or a database outage, got `500 INTERNAL_ERROR, retryable: false`. | Driver connection errors were not classified, so a client could not tell a safe retry from an unknown outcome. |
| *(single instance)* | Login, registration, evaluation-token, MCP and Genie-turn limits were counted per process. | In-memory counters. Two instances doubled every limit. |

## 2. Architecture

PostgreSQL is the only shared state. There is no Redis, queue or other new infrastructure.

```
client ── Idempotency-Key ──► REST /api/cart/*        ─► idempotency_keys (claim + mutation, one tx)
                         └──► /api/genie/*/messages   ─► pre-check ─► agent
                                                                     ├─ lease: genie_conversations.lease_token / lease_epoch
                                                                     ├─ startTurn: claim + user message (one fenced tx)
                                                                     ├─ heartbeat: renew every lease/3, abort on loss
                                                                     ├─ MCP tool calls with a lease-bound token (fenced)
                                                                     └─ finishTurn: reply + state + outcome (one fenced tx)
every request ─► shared limiters ─► rate_limit_buckets (one upsert per hit; fail closed)
every pooled connection ─► statement / lock / idle-in-transaction timeouts; bounded pool wait
```

**Principle:** every safety decision is made by the database, inside the transaction that makes the change. A worker's memory of "I hold the lease" or "I already did this" is never trusted on its own.

## 3. Data model (migration `0008_v2_3_distributed_state`)

The migration is additive: two new tables, nullable columns and one defaulted column. No existing data is rewritten.

### 3.1 `idempotency_keys`

| Column | Type | Purpose |
|---|---|---|
| `user_id` | uuid, FK → `users` (cascade) | Keys are scoped per user: two users can use the same key |
| `scope` | text, one of `cart.mutation`, `genie.message`, `genie.action`, `genie.preview` | Keys are scoped per operation |
| `key_hash` | bytea, 32 bytes | SHA-256 of the client's key; the raw key is never stored |
| `request_hash` | bytea, 32 bytes | SHA-256 of the canonical request (method, path and body; for Genie the conversation and the message, decision or preview) |
| `status` | `in_progress`, `completed` or `interrupted` | Execution status |
| `conversation_id` | uuid, FK → `genie_conversations` (cascade), null for REST | Genie: the conversation (scopes the key to it) |
| `lease_epoch` | bigint, null for REST | Genie: the lease epoch of the turn that claimed it |
| `response_status`, `response` | smallint, jsonb (≤ 64 KB) | The recorded outcome to replay |
| `created_at`, `updated_at`, `expires_at` | timestamptz | Retention: 24 h; index on `expires_at` |

**Primary key:** `(user_id, scope, key_hash)`. A completed row must have a response (check constraint).

### 3.2 `rate_limit_buckets`

| Column | Type | Purpose |
|---|---|---|
| `name` | text | The limiter (`login_ip`, `mcp_token`, …) |
| `key_hash` | bytea, 32 bytes | HMAC-SHA-256 of `name \0 key` (§8.2); no e-mail address, IP or token id is stored |
| `window_start` | timestamptz | Start of the fixed window |
| `hits` | integer > 0 | Requests counted in the window |
| `expires_at` | timestamptz, indexed | End of the window; rows are purged after it |

**Primary key:** `(name, key_hash, window_start)`.

### 3.3 New columns

| Table | Column | Purpose |
|---|---|---|
| `genie_conversations` | `lease_token` uuid | The current lease holder's random fencing token; null when free |
| `genie_conversations` | `lease_epoch` bigint, default 0, ≥ 0 | Incremented on every acquisition; monotonic |
| `auth_tokens` | `lease_conversation_id`, `lease_token` | A Genie turn's MCP token is bound to the lease it was issued under; both or neither, Genie tokens only (check constraint) |

## 4. Idempotency

### 4.1 Semantics: effectively once, not exactly once

A network cannot deliver a message exactly once: a response can be lost after the server committed, and the client must retry. V2.3 makes the **business operation** take effect once, however many times the request is delivered:
- The first delivery claims the key and performs the change in **one transaction**, recording the response.
- Every later delivery with the same key and the same request receives the **recorded response**, with `Idempotent-Replayed: true`, and changes nothing.
- A delivery with the same key and a **different** request is refused with `422 IDEMPOTENCY_KEY_REUSED`, and changes nothing.

This holds only for requests that carry a key. Without the header, V1 behaviour is unchanged, so existing clients keep working.

**Key format:** 8–128 characters from `[A-Za-z0-9._:-]` (a UUID is recommended); anything else is `400 VALIDATION_ERROR`. The web client sends a fresh `crypto.randomUUID()` per user action and reuses it only to retry that action.

### 4.2 REST cart mutations (K-03)

Covered: `POST /api/cart/items`, `PATCH` and `DELETE /api/cart/items/:dish`, `DELETE /api/cart`.

1. `INSERT … ON CONFLICT DO UPDATE … WHERE expired` claims the key in the same transaction as the cart change.
2. A **concurrent duplicate** blocks on the primary-key index until the first transaction ends, then sees the committed row and replays it. Only one delivery ever runs the change.
3. If the change fails (a validation error, a cart limit, a lock timeout), the whole transaction rolls back, so **no key is recorded** and a corrected request with the same key is applied normally.
4. If the commit's outcome is unknown (§7.2), the reply is `503 OUTCOME_UNKNOWN, retryable: true`: with a key, the retry is safe because it either replays the committed change or applies it for the first time.

Order placement is unchanged. It was already idempotent per confirmation id, with a unique constraint and row locks (FI-06), and V2.3 does not alter that path.

The MCP tool contracts are unchanged: `add_to_cart` takes no key. Its `set` mode is idempotent by nature, `add` is not, as in V1.

### 4.3 Genie messages, approvals and previews (K-02)

Covered: `POST /api/genie/conversations/:id/messages` (`genie.message`), `/actions/:action` (`genie.action`) and `/preview` (`genie.preview`).

1. **Pre-check (route).** An existing completed or interrupted record is replayed at once, without a model call and without counting against the turn limit. A different request under the key is 422. A record whose turn is still alive (its lease epoch still holds an unexpired lease) is `409 IDEMPOTENCY_IN_PROGRESS` with `Retry-After: 2`.
2. **Authoritative check (agent, under the lease).** The agent re-reads the key after acquiring the lease. Two concurrent deliveries cannot both pass, because only one can hold the lease.
3. **Claim.** `startTurn` writes the `in_progress` claim and the user message in one fenced transaction. A crash before this point leaves nothing behind.
4. **Finish.** `finishTurn` writes the assistant message, the conversation state and the completed outcome (the turn's events, bounded to 60 events and 48 KB) in one fenced transaction.
5. **Errors after the claim.** `interruptTurn` records the events so far plus the error, as a completed outcome, so a retry replays the same answer.
6. **Abandoned turns.** If the claim is `in_progress` but its lease is gone (a crash, or the heartbeat cancelled the turn), the next delivery under the lease settles it as `interrupted` and answers `REQUEST_INTERRUPTED`: "not run again; some steps may already have been done; check your cart and orders". **A partially executed turn is never replayed blindly.** Whatever it did is visible in the cart, the orders and the conversation.

**Recorded outcomes never contain a confirmation id.** They are the same events the browser receives, which never carry one (V2.2 rule); a test asserts that no `cnf_` value appears in any stored response.

### 4.4 Retention and cleanup

- Records live 24 h (`IDEMPOTENCY_TTL_MS`). An expired key can be reused for a new request.
- `purgeExpired` runs hourly, in batches of 5 000, using the `expires_at` index. It **keeps** `in_progress` rows whose turn still holds a live lease, so an active operation is never removed.
- Measured cost: §11.5.

## 5. Leases and fencing (K-04)

### 5.1 Lease

| Operation | Statement | Guarantee |
|---|---|---|
| Acquire | `UPDATE … SET busy_until = now + lease, lease_token = <random uuid>, lease_epoch = lease_epoch + 1 WHERE id = … AND (busy_until IS NULL OR busy_until < now) RETURNING …` | Unique ownership: one statement, one winner. The epoch is monotonic. |
| Renew | `UPDATE … SET busy_until = now + lease WHERE id = … AND lease_token = <mine>` | Only the holder can extend; returns false once taken over |
| Release | `UPDATE … SET busy_until = NULL, lease_token = NULL WHERE … AND lease_token = <mine>` | A late worker can never release a newer holder's lease |

### 5.2 Heartbeat and bounded duration

- The agent renews every `GENIE_LEASE_MS / 3` (default lease 30 s, so every 10 s).
- **Lease lost** (renew returns false): the turn is aborted at once.
- **Renew failing** (database unreachable): the turn keeps trying while the lease is still valid, and aborts before it could expire.
- **Maximum duration:** a turn is cancelled after `maxTurnMs` (the model timeout plus 75 s), so a hung turn cannot renew forever.
- An aborted turn emits no `done` event and saves no reply. Its claim is settled as interrupted by the next delivery (§4.3).

### 5.3 Fencing at every side-effect boundary

Checking the lease only at the final save would let a stale worker change the cart, the vault or an order in between. V2.3 checks it **inside every write transaction of a turn**:

- `withTx` takes the current fence from an `AsyncLocalStorage` context. When one is set, the first statement of the transaction is `SELECT 1 FROM genie_conversations WHERE id = $conv AND lease_token = $token FOR SHARE`. No row means `409 CONVERSATION_LEASE_LOST`, and the transaction rolls back before any change.
- The `FOR SHARE` lock holds until commit, so a takeover (an `UPDATE` of the row) waits for in-flight fenced writes to finish, and every later fenced write by the old worker fails. **There is no window between the check and the write.**
- **MCP tool calls.** Genie calls the MCP tools over HTTP with a short-lived token issued for the turn. V2.3 binds that token to the lease (`auth_tokens.lease_conversation_id`, `lease_token`). The MCP endpoint runs the tool inside the same fence, so `add_to_cart`, `place_order` and the other tools refuse a stale worker even though they run in another request.
- **In-process writes** (the durable confirmation vault, the conversation store) run inside the turn's fence too.
- Lock order is unchanged apart from the fence, which always comes first: `idempotency_keys → genie_conversations (FOR SHARE) → profiles → carts → …`.

### 5.4 Takeover after a crash

1. The crashed worker stops renewing, so its lease expires after at most `GENIE_LEASE_MS`.
2. The next request acquires the lease with a new token and a higher epoch.
3. If the old worker was not dead but stalled (a long GC pause, a network partition), every write it attempts afterwards is refused by the fence, and its heartbeat aborts it at the next renewal.

## 6. Crash recovery

| Failure point | What remains | What the next request sees |
|---|---|---|
| Before the claim | Nothing | The request runs normally |
| After the claim, before any tool call | Claim + user message | Retry with the same key: `REQUEST_INTERRUPTED`, not re-run |
| After a cart change, before the reply | Claim, the change, the user message | Same, and the cart shows the change |
| After `place_order` committed, reply lost | The order | V2.2 outcome check reports the order (never "nothing was ordered"); a retried approval is idempotent per confirmation |
| During `finishTurn` | Either everything or nothing (one transaction) | Replay of the completed outcome, or `REQUEST_INTERRUPTED` |
| REST mutation, connection lost before commit | Nothing (rolled back) | `503 SERVICE_UNAVAILABLE, retryable`; retry applies it |
| REST mutation, connection lost during commit | Unknown | `503 OUTCOME_UNKNOWN`; with a key the retry is safe |
| Database down | Nothing new | `503` on every request (§7.4); the pools reconnect on their own when it returns |

## 7. Connection and transaction safety

### 7.1 Timeouts (every pooled connection)

| Setting | Default | Effect |
|---|---|---|
| `DB_STATEMENT_TIMEOUT_MS` | 15 000 | A statement running longer is cancelled (SQLSTATE 57014) |
| `DB_LOCK_TIMEOUT_MS` | 5 000 | A row-lock wait longer is cancelled (55P03) |
| `DB_IDLE_TX_TIMEOUT_MS` | 30 000 | A transaction left idle is ended by the server (25P03), releasing its locks and connection |
| `DB_ACQUIRE_TIMEOUT_MS` | 10 000 | A transaction that cannot get a pooled connection in time gives up (503). It is marked abandoned and never runs later, even if a connection frees up |
| `DB_POOL_MAX` | 10 | Pool size per process |

They are sent as connection parameters, so they apply to every connection, including reconnects. **No request waits indefinitely on the database.**

### 7.2 A known rollback versus an unknown outcome

`withTx` records the phase a failure happened in, and `classifyDbError` maps it:

| Failure | Classification | Response |
|---|---|---|
| Cancellation, lock timeout, deadlock, serialization failure, idle-transaction kill | Known rollback | `503 SERVICE_UNAVAILABLE, retryable: true, rolled_back: true` |
| Connection lost before `COMMIT` was sent | Known rollback | Same |
| Connection lost **while `COMMIT` was in flight** | **Unknown outcome** | `503 OUTCOME_UNKNOWN, retryable: false` (with an `Idempotency-Key`, REST marks it retryable because the retry is deduplicated) |
| Anything else | Unchanged | As before |

**An unsafe write whose outcome is unknown is never retried automatically.** Genie treats `OUTCOME_UNKNOWN` like a lost reply: it states the real cart or asks the database (V2.2), and never repeats the change.

### 7.3 Reads

- **Authentication** retries its single read once on a connection error (O-01: the first query of a request is the one most likely to meet a connection the server has just closed). If it still fails, the answer is `503 SERVICE_UNAVAILABLE, retryable: true`: authentication only reads (its last-used timestamp is advisory), so nothing was changed.
- **Other errors outside a transaction** that are connection or cancellation errors become `503`: `SERVICE_UNAVAILABLE` (retryable) for `GET`/`HEAD`, and `OUTCOME_UNKNOWN` (not retryable) for other methods, because this layer cannot know whether an earlier statement of the request was applied.

### 7.4 Database outage

Verified with two server processes and the local PostgreSQL server **stopped** (§10):
- every probed request on both processes (`GET /api/cart`, login, a keyed cart add, `/readyz`) answered `503`, none `500`;
- after PostgreSQL was started again, both processes served requests within 117 ms (94 ms in an earlier run), without a restart, and the cart was intact.

**Logging:** a failed query's bound parameters (token hashes, e-mail addresses) are now removed from logged error messages; the SQLSTATE or driver code is kept. This was found while testing the outage path and applies to every logged error.

### 7.5 Database access audit

Every transaction body in the REST, MCP and Genie paths was reviewed for connection use and for unbounded waits. V2.3 adds the timeouts above, the abandoned-transaction rule and the fence. Findings that concern the withheld K-06 are recorded privately with it; this document does not describe them, and the code path concerned is unchanged on `v2/develop`.

## 8. Distributed rate limiting

### 8.1 Tiers

| Limiter | Limit | Store (default) |
|---|---|---|
| Evaluation tokens per client IP | 60 / min | PostgreSQL |
| Evaluation tokens, all clients | 600 / min | PostgreSQL |
| Accounts created, all clients | 5 000 / day | PostgreSQL |
| Login attempts per client IP | 30 / min | PostgreSQL |
| Login attempts per e-mail address | 10 / 15 min | PostgreSQL |
| Registrations per client IP | 20 / h | PostgreSQL |
| Token creation per user | 10 / h | PostgreSQL |
| MCP calls per token | 300 / min | PostgreSQL |
| Genie turns per user | `GENIE_TURNS_PER_HOUR` (60) / h | PostgreSQL |
| REST requests per user | 300 / min ÷ `RATE_LIMIT_INSTANCES` | In memory |

The limits themselves are V1's. Only where they are counted changes.

**The per-request REST budget stays in memory** on purpose: it is checked on every API call, it guards a single process's capacity rather than a credential, and a database round trip per request would cost more than it protects. With `RATE_LIMIT_INSTANCES` set to the number of instances, the combined budget stays at 300/min.

### 8.2 Algorithm

- **Fixed windows aligned to the epoch.** One statement per hit: `INSERT … ON CONFLICT (name, key_hash, window_start) DO UPDATE SET hits = hits + 1 RETURNING hits`. The row lock makes the count exact under concurrency (a test hits one limit 200 times from two pools: exactly the limit passes).
- **Keys are stored as keyed digests:** HMAC-SHA-256 of the limiter's name and the key, under a secret derived (HKDF-SHA-256, its own label) from the active vault key that every instance already shares. No e-mail address, IP address or token id is stored, and a digest cannot be reversed by trying every IPv4 address without the secret. Rotating the vault key only starts the current windows afresh. During a rolling rotation, instances with different active keys count separately until all have the new key, so for that time a limit can admit up to one extra allowance per key generation. Rotate between windows where possible. In the `GENIE_VAULT=memory` rollback there is no shared secret, and the digest is a plain SHA-256 (§14).
- **Bounded storage:** one row per active key per window; `purgeRateLimitBuckets` deletes expired windows every 5 minutes in batches of 10 000.
- **Trusted proxy handling is unchanged:** the client IP comes from `CLIENT_IP_HEADER` only when configured (production uses `cf-connecting-ip`), otherwise from the socket.
- **Isolation:** every key is per user, per token, per e-mail address or per IP, except the two deliberate global limits.

### 8.3 Behaviour during a database outage: fail closed

If a shared limiter cannot reach the database, the request is refused with `503 SERVICE_UNAVAILABLE` (REST) or a JSON-RPC 503 (MCP), with `Retry-After`. **No expensive or sensitive operation becomes unlimited.** The operations behind these limiters need the database anyway, so failing closed loses no availability that the operation itself would have had.

### 8.4 Evaluator usability

An evaluator's traffic stays well within the limits:
- one evaluation token per run;
- at most a few MCP calls per second against 300/min per token.

The limits are the ones the competition deployment already enforces. They now hold across instances instead of being multiplied by them.

## 9. Tests

### 9.1 Before and after

`tests/integration/v23-black-box.db.test.ts` uses only the HTTP API, the database and harness features that existed in V2.2, so the same file runs unchanged on both versions. It was run against V2.2 (`3875865`) in a temporary worktree, with the V2.3 test helper's `gate` step copied in, on a separate scratch database:

| Test | V2.2 (`3875865`) | V2.3 |
|---|---|---|
| K-03: a retry of the same keyed add (first response lost) is applied once | **fails**: cart `[2]` | passes: `[1]` |
| K-03: 20 concurrent deliveries of one keyed add increment once | **fails**: cart `[20]` | passes: `[1]` |
| K-03: reusing a key for a different change is refused | **fails**: `200` | passes: `422` |
| K-02: a retry of a completed keyed message runs no second model turn | **fails**: model calls 2 → 4 | passes: unchanged |
| K-04: a turn whose conversation was taken over cannot change the cart or save its reply | **fails**: the stale add landed, cart `[5]` | passes: cart `[]`, only the new holder's reply saved |
| V2.2 regression: approving the same preview twice places one order | passes | passes |

Raw output: `bench/results/v2_3/before-after-v2_2.txt` and `before-after-v2_3.txt`.

The test keys are generated per test with `crypto.randomUUID()` and reused for every delivery of the same request. Hand-written UUIDs used before were flagged by a secret scanner; they were never credentials. Both runs were repeated with the generated keys and gave the same results.

The other new tests (below) use APIs that do not exist in V2.2 (the agent's `idem` parameter, lease tokens, `runFenced`, the shared limiter), so they cannot compile there. Their V2.2 counterparts are the K-02, K-03 and K-04 **pins** in the V2.2 suite, which asserted the defective behaviour and have been replaced by these positive tests.

### 9.2 New and changed tests

| File | Covers |
|---|---|
| `fault-injection.db.test.ts` › FI-04 (5 tests, replacing pin K-02) | Sequential replay with no model call; concurrent duplicate → 409 via a gated model; same key with a different message → 422; a crash mid-turn → `REQUEST_INTERRUPTED`, not re-run, the stale save refused; no header = V1 |
| › FI-05 (8 tests, replacing pin K-03) | Replay; 50 concurrent → exactly one applied; payload conflict; per-user keys; a refused change records nothing and the corrected request applies; expiry purge keeps live rows and frees the key; malformed key → 400; a retried `set` is idempotent without a key |
| › FI-10 (5 tests, replacing pin K-04) | Stale commit, append and release refused; renew; epochs; concurrent commits; stale MCP `add_to_cart`, cart and vault writes refused; heartbeat cancels a turn after a takeover; crash takeover |
| `multi-instance.db.test.ts` (7 tests) | Two application instances (own pools, agents, MCP endpoints and HTTP servers) on one database: busy across instances; keyed retry replays on the other instance; crash takeover across instances; concurrent approvals → one order; keyed approval replays across instances, no confirmation id stored; 50 split deliveries → one increment; a shared Genie-turn limit holds across instances |
| `db-safety.db.test.ts` (12 tests) | Statement timeout; lock timeout (blocked by another transaction, then retry succeeds); idle-in-transaction kill (nothing persisted, the pool recovers); bounded pool wait and the abandoned transaction never runs; killed connections never give a non-retryable 500; authentication with the database unreachable → 503; limiter exact across two pools, isolation, window rollover, keys stored only as digests (an HMAC under a server secret), batched purge, fail closed (login and MCP 503) |
| `genie-agent.db.test.ts` (+1) | An `OUTCOME_UNKNOWN` add or placement is treated as uncertain: never re-run, the real outcome reported |
| `distributed-state.test.ts` (unit, 27 tests: 17 definitions, one table-driven over 11 error codes) | Error classification; known rollback versus unknown outcome in `withTx`; fence context; key parsing and canonical digests; limiter tiers; stored-event validation; outage mapping and log redaction in the global handler |
| `resilience.spec.ts` (Playwright, +1) | The browser loses the reply after Genie finished; the automatic retry carries the same key, shows the reply, and the cart has the item once |

**Totals (local):** unit 528 (V2.2 CI: 501), integration 338 + 1 skipped (V2.2 CI: 299 + 1), Playwright 34 + 3 skipped (V2.2 CI: 33 + 3).

## 10. Multi-instance verification (two processes)

`scripts/bench/multi-instance.sh` starts **two production server processes** (`dist/server/main.js`, no model keys, no `.env`) on ports 3991 and 3992 against one fresh local database. Every request alternates between them. Results: `bench/results/v2_3/multi-instance-{postgres,memory}.json`.

| Check | Limit | Attempts | Allowed, `RATE_LIMIT_STORE=postgres` | Allowed, `memory` (V1) |
|---|---|---|---|---|
| Login attempts for one e-mail address | 10 / 15 min | 25 | **10** | 20 |
| Evaluation tokens from one IP | 60 / min | 130 (concurrent) | **60** | 119 |
| MCP calls with one token | 300 / min | 400 | **300** | 400 (all) |
| One keyed cart add, 40 deliveries split across both | — | 40 | applied **once** | applied once |
| Database stopped, then restarted | — | 8 probes | **all 503**, none 500; recovered 117 ms after restart (94 ms in an earlier run) | — |

The shared limits hold **exactly** (the plan's target was within 5%). The per-process V1 behaviour lets up to twice the limit through. (The memory run's 119 rather than 120 is because its in-memory window had already counted the setup request.)

## 11. Performance

**Local measurements, one machine, no capacity claims.** The machine, database and load model are those of `V2_1_TEST_METHODOLOGY.md`: 5 stages (1–50 users), 3 runs of 30 s each after a 5 s warm-up, each user pacing one iteration every 2 s. Raw results are in `bench/results/v2_3/`, and every table can be regenerated with `scripts/bench/compare.ts <before.jsonl> <after.jsonl>`.

### 11.1 What was compared

| Label | Code | Notes |
|---|---|---|
| `v21code` | `60a3c0a` (`src/` identical to `v1.0.0`) | The V2.1 baseline code, rebuilt and **re-measured in the same session**, immediately before V2.3 |
| `v23` | `721232d` | Shared limits in PostgreSQL (the default) |
| `v23-memlimits` | `721232d`, `RATE_LIMIT_STORE=memory` | Isolates the cost of the shared limiter on MCP |
| `v23-keyed` | `721232d`, every cart change with a fresh `Idempotency-Key` | Isolates the cost of REST idempotency |

How to read these results:
- **Same session.** The V2.1 baseline of 2026-12-28 was not reused, because the same code measured on another day differs by more than the effects measured here (for example, REST at 50 users gave 81 requests/s then and 120 now). Only same-session runs are compared.
- **What was built.** The V2.3 server was built from `721232d` plus the change that keys limiter digests with an HMAC (§8.2). That is exactly the source committed with this document. The result files therefore record `git_dirty: true`: the uncommitted files were that change, the documents and the results. The V2.1-code tree records `git_dirty: true` only because of its untracked `data` and `node_modules` links.
- **Which commit a record names.** `git_sha` is the commit of the load generator's tree. In the interleaved and profile runs (`mcp20-abab-*`, `*-mcp20-prof*`), the V2.1 servers were started from `60a3c0a` while the load generator ran from `721232d`, so those records name `721232d`; the label says which server ran.
- **Run quality.** All 60 load runs had a 100% success rate, 0 duplicate orders and 0 cross-user leaks.

### 11.2 REST: V2.1 code against V2.3 (no key sent)

A REST request without a key is not fenced and does not touch the shared limiter (its per-request budget stays in memory, §8.1). The only new work on this path is the timeouts sent as connection parameters.

| Users | Requests/s | CPU (% of one core) | Peak RSS (MB) | Statements/request | p50 cart set (ms) | p95 cart set (ms) | p95 place (ms) |
|---|---|---|---|---|---|---|---|
| 1 | 3.0 → 3.0 | 8 → 9 | 175 → 178 | 20.8 → 20.8 | 38 → 39 | 60 → 50 | 65 → 73 |
| 5 | 17.2 → 17.2 | 30 → 32 | 294 → 298 | 20.0 → 19.0 | 33 → 33 | 43 → 45 | 49 → 64 |
| 10 | 34.3 → 34.4 | 58 → 49 | 349 → 348 | 16.1 → 16.2 | 37 → 32 | 68 → 52 | 94 → 60 |
| 20 | 68.1 → 69.1 | 83 → 75 | 350 → 359 | 14.1 → 14.1 | 40 → 38 | 114 → 73 | 149 → 91 |
| 50 | 120 → 125 | 106 → 107 | 371 → 372 | 12.5 → 12.5 | 360 → 359 | 470 → 465 | 660 → 656 |

Values are medians of 3 runs (V2.1 code → V2.3). **There is no measurable regression on REST:**
- Throughput is equal within run-to-run variation, and statements per request are unchanged.
- p50 is equal or lower.
- p95 moves both ways within the spread between runs. For example, place at 5 users went from 49 to 64 ms (V2.1 runs 49–72), and at 20 users from 149 to 91 ms (V2.1 runs 89–499).

The lower values are not claimed as an improvement.

### 11.3 MCP: V2.1 code against V2.3

Every MCP call now makes one rate-limit upsert in PostgreSQL (`mcp_per_token`, its own short transaction).

| Users | Requests/s | CPU | Peak RSS (MB) | DB transactions/s | Statements/request | p50 search (ms) | p50 cart set (ms) | p95 place (ms) |
|---|---|---|---|---|---|---|---|---|
| 1 | 3.0 → 3.0 | 10 → 10 | 184 → 186 | 20.8 → 24.0 | 22.5 → 23.5 | 24 → 29 | 40 → 43 | 69 → 59 |
| 5 | 17.3 → 17.3 | 36 → 35 | 347 → 347 | 104 → 122 | 20.9 → 22.3 | 19 → 23 | 36 → 40 | 64 → 58 |
| 10 | 34.2 → 34.4 | 58 → 61 | 374 → 376 | 175 → 210 | 18.0 → 18.8 | 19 → 24 | 36 → 39 | 81 → 66 |
| 20 | 68.5 → 68.6 | 89 → 95 | 385 → 378 | 308 → 376 | 16.0 → 17.0 | 22 → 33 | 43 → 76 | 120 → 205 |
| 50 | 96.1 → 92.9 | 109 → 109 | 394 → 397 | 365 → 445 | 14.2 → 15.4 | 866 → 805 | 479 → 527 | 658 → 656 |

**What the shared limiter costs on MCP:**
- **Database work.** There are **15–22% more database transactions per second** and about **one more statement per request**. Against `v23-memlimits` the difference is the same (+13–29% transactions/s, +0.9–1.1 statements per request at 5–50 users), so it is the limiter's upsert (`bench/results/v2_3/v23-memlimits-mcp.jsonl`).
- **Latency at 1–10 users.** p50 is **3–5 ms higher** on every tool, consistent with one local upsert (3.5 ms sequential p50, §11.5). The p95 values are within the run spread.
- **Throughput.** It is unchanged up to 20 users. At 50 users, where every version is saturated at about 1.1 cores, it was 3% lower (ranges 92.8–97.6 against 88.6–95.2, overlapping).

**20 users is the one stage where the campaign shows a large difference:** p50 +36–75% and p95 +67–120% on every tool. That stage sits at the CPU knee (90–100% of one core), where results are unstable. Three further checks were made:
- **`v23-memlimits` was just as slow at 20 users** (cart set p50 84 ms, against 76 ms with the shared limiter). The difference from V2.1 is therefore not the limiter.
- **An interleaved repeat** (`mcp20-abab-*.jsonl`: V2.1, V2.3, V2.1, V2.3, each on a fresh database, 3 runs each) gave overlapping ranges:
  - requests/s: V2.1 62–69, V2.3 58–69;
  - cart set p50: V2.1 140–310 ms, V2.3 212–376 ms (medians 263 and 290 ms).
- **Paired 60-second V8 CPU profiles at 20 users** (`*-mcp20-prof-cpu-profile.jsonl`) show the same distribution: every package or file group is within 0.7 percentage points, with no new hot spot. Throughput was 62.7 and 63.6 requests/s.

**Conclusion, stated as measured:** on MCP at 20 users, V2.3 may be up to about 10% slower at p50 than V2.1. Run-to-run variation at that load is larger than the effect, so these measurements cannot pin it down further. Genie's tool calls use this path, and the model's own latency (seconds per turn) dominates a turn.

### 11.4 REST with an `Idempotency-Key` on every cart change

A keyed change adds a claim (one insert, or a wait on the primary key) and a result write, inside the change's own transaction.

The first measurement was `v23-keyed` against `v23`. Phase D ran last, after the host had been suspended during phase B (§11.6), and **every** step was slower in it, including steps that never carry a key (search p50 +2–6 ms). That comparison therefore overstates the cost, so it was repeated as an interleaved A/B at 10 users (`rest10-ab-*.jsonl`: plain, keyed, plain, keyed, 3 runs each):

| 10 users, median of 6 runs | Without key | With key |
|---|---|---|
| Requests/s | 34.8 | 34.8 |
| Statements/request (all steps) | 15.8 | 16.4 |
| cart set p50 / p95 / p99 (ms) | 41.0 / 72.0 / 110 | 43.0 / 63.6 / 82.4 |
| search p50 (ms, never keyed) | 20.0 | 18.4 |
| place p50 (ms, never keyed) | 52.1 | 47.7 |

**The cost of a key is about 2 ms at p50 per keyed change and about 3–4 extra statements per keyed change** (0.6 per request across the mix), with no change in throughput. The p95 and p99 differences are within the run spread.

### 11.5 Micro-benchmarks (`scripts/bench/v23-micro.ts`, 3 runs of 2,000 operations each)

| Operation | p50 (ms) | p95 (ms) | p99 (ms) | Operations/s |
|---|---|---|---|---|
| Limiter hit, in memory (V1) | 0.001 | 0.002 | 0.006 | ~477,000 |
| Limiter hit, PostgreSQL, sequential | 3.5 [3.4–3.6] | 5.6 | 7.3 | 265 |
| Limiter hit, PostgreSQL, 20 concurrent, **one hot key** | 45.6 [41.0–47.7] | 190 | 247 | 322 |
| Limiter hit, PostgreSQL, 20 concurrent, distinct keys | 10.1 [9.9–10.4] | 16.2 | 34.7 | 1,770 |
| Small write transaction, unfenced | 5.1 [5.1–5.2] | 8.5 | 10.3 | 180 |
| Same transaction, fenced | 6.7 [6.6–7.0] | 10.9 | 13.2 | 137 |
| Lease renewal (heartbeat), sequential | 4.5 [4.4–4.5] | 7.3 | 8.9 | 207 |
| Lease renewal, 20 conversations at once | 18.2 [17.9–18.9] | 25.0 | 32.2 | 1,073 |
| Purge of 50,000 expired limiter rows (batched) | 331 ms in total [329–445] | | | |
| Purge of 50,000 expired idempotency rows (batched) | 434 ms in total [399–594] | | | |

What these figures mean:
- **Fencing** adds one `SELECT … FOR SHARE` per Genie transaction: about **1.6 ms** at p50, or 24% on a transaction that does almost nothing. Only transactions inside a Genie turn are fenced, and a turn lasts seconds because of the model.
- **Heartbeats** cost one 4.5 ms update every 10 s per running turn.
- **A hot key serializes.** Its upserts queue on one row: 322 per second locally, against 1,770 per second spread over distinct keys. The hottest real keys are per-IP and global evaluation-token counters, limited to 60 a minute, which is five orders of magnitude below that rate.
- **Purges** run every 5 minutes in batches, so a 50,000-row backlog clears in under 0.6 s, without long locks.

### 11.6 Order-status sweep at idle

| Database state | Active orders | DB transactions/s | Statements/s | Order-row locks/s |
|---|---|---|---|---|
| Empty, V2.1 code → V2.3 | 0 | 0.6–0.7 → 0.6–0.7 | 0.3–0.4 → 0.4 | 0 → 0 |
| After the REST phase, V2.1 code → V2.3 | 3,250–3,499 → 3,360–3,604 | 42.4–42.9 → 42.3–43.4 | 163–175 → 161–176 | 41.8–42.0 → 42.0–42.2 |

The sweep is unchanged. **The sweeps after the V2.3 MCP phase are excluded:** the host machine was suspended during the first window, which lasted 3,957 s instead of 30 s, and the next two windows measured the catch-up. No load stage was affected (every stage lasted 30–33 s).

### 11.7 Summary

| Mechanism | Cost measured locally | Where it applies |
|---|---|---|
| Shared rate limits (PostgreSQL) | One upsert, 3.5 ms p50; +15–22% DB transactions/s on MCP; +3–5 ms MCP p50 at 1–10 users | Each MCP call; auth, registration, eval tokens and Genie turns (rare) |
| REST idempotency key | ~2 ms p50 and 3–4 statements per keyed change | Only requests that send the header |
| Fencing | ~1.6 ms per transaction | Only transactions inside a Genie turn |
| Lease heartbeat | One 4.5 ms update every 10 s | Per running Genie turn |
| Timeouts | Not measurable | Every connection |
| Regression not resolved | MCP at 20 users (the CPU knee): p50 possibly up to ~10% higher; variance is larger than the effect | MCP path |

## 12. Migration and rollback

- **Forward:** migration `0008` is additive (new tables; nullable or defaulted columns). V2.2 code runs against a migrated database unchanged: it ignores the new tables and columns.
- **Privileges:** the runtime role reaches the new tables through the default privileges of `scripts/db/app-role.sql`, provided the migration runs as the owner role. This was verified from the V1 schema with the server connected as `twiggy_app` (`V2_DEPLOYMENT_PLAN.md` §3).
- **Rollback of the code:** deploy V2.2; the new tables stay unused.
- **Settings:**
  - `RATE_LIMIT_STORE=memory` restores per-process limits (V1).
  - Idempotency needs no switch: it applies only to requests that send `Idempotency-Key`, so not sending the header is V1 behaviour.
  - **Fencing has no switch.** Turning it off would reopen K-04 (a stale worker writing), and the V2.1 rule is that a switch never reopens a known defect. The lease length is configurable (`GENIE_LEASE_MS`).
  - Every database timeout can be set, and `0` disables a server-side one.
- **Deviation from the plan:** the plan proposed `IDEMPOTENCY=off`, `SHARED_LIMITS=off` and `LEASE_RENEWAL=off`. As built, idempotency is opt-in per request, the shared limits switch is `RATE_LIMIT_STORE`, and lease renewal has no switch, because the lease is now short and must be renewed to be correct.

## 13. Configuration

```bash
# GENIE_LEASE_MS=30000              # renewed every third of it
# DB_POOL_MAX=10
# DB_STATEMENT_TIMEOUT_MS=15000
# DB_LOCK_TIMEOUT_MS=5000
# DB_IDLE_TX_TIMEOUT_MS=30000
# DB_ACQUIRE_TIMEOUT_MS=10000
# RATE_LIMIT_STORE=postgres         # memory = V1 rollback
# RATE_LIMIT_INSTANCES=1            # divides the in-memory REST budget
```

## 14. Limitations

- **Concurrent Genie turns are still capped per process** (`GENIE_MAX_CONCURRENT_TURNS`, 8). The plan's global cap counting live leases is deferred to V2.5 (orchestration):
  - a count-then-acquire cap is not exact;
  - the per-user turn limit is now shared;
  - the provider quota, which is the real global constraint, is handled by quota-aware fallback.
- **The REST per-request budget is per process** (§8.1). Set `RATE_LIMIT_INSTANCES` when scaling out.
- **Fixed windows** allow up to twice a limit across a window boundary (for example, 60 just before and 60 just after a minute boundary). This is acceptable for abuse prevention; a sliding window would cost a second row per hit.
- **Hot keys serialize.** The global evaluation-token and account counters are single rows, so their upserts queue behind each other (§11.5). At the configured limits this is far from a bottleneck.
- **Without a vault key** (`GENIE_VAULT=memory` rollback), limiter digests are plain SHA-256, which can be reversed for IPv4 addresses by brute force (2³² candidates). They live at most one window (≤ 1 day) and are never exported.
- **The rollback vault (`GENIE_VAULT=memory`) is not fenced:** it is process memory, with no shared state to protect.
- **MCP tools take no idempotency key** (the eight contracts are unchanged). `add_to_cart` with `add` is not idempotent through MCP, as in V1; `place_order` is idempotent per confirmation.
- **K-06 is not fixed on `v2/develop`.** It is withheld and awaits the owner's decision. V2.3 does not change the code path concerned.
- **Local measurements only.** Latency on Neon, with network round trips and different commit costs, will differ. §11 makes no capacity claims.
