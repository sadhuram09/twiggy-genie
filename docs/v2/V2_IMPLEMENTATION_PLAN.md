# V2 implementation plan

- **Status:** a plan. Nothing in it has been implemented.
- **Effort** is given in focused engineering days (d) and is an estimate.
- **Gating:** each phase ends with its gates passing and a report to the owner. The next phase starts only on approval, the same milestone gating as V1.

## Recommended order (and why)

| Phase | Workstream | Fixes | Effort | Why this position |
|---|---|---|---|---|
| **V2.1** | Measurement foundations: a committed load harness, fault-injection harness and tests that reproduce L-01a and L-05 | enables everything | 2–3 d | Every later claim needs a reproducible baseline and a test that fails before the fix. |
| **V2.2** | WS1: durable confirmations and outcome reconciliation | L-01, L-01a | 3–4 d | The only finding where Genie can state a wrong order outcome. |
| **V2.3** | WS2: idempotency keys, renewable fenced leases, shared limits and a global turn cap | L-02–L-05 | 5–7 d | Makes the process stateless and deduplicates duplicate messages. Required before more than one instance. |
| **V2.4** | WS6: OpenTelemetry tracing and metrics, plus the privacy filter | L-10 | 3–4 d | Gives visibility before the orchestration changes, so their effect can be measured. |
| **V2.5** | WS3: breakers, budgets, fallback that resumes after reads, and context compaction | L-06, L-13 | 5–7 d | Measured with V2.4 telemetry and the V2.8 evaluation runner. |
| **V2.6** | WS7: a lifecycle sweep that selects only due orders, hot-path query work, a two-process local scaling test | L-11, L-12, L-17 | 3–5 d | Cheap once the harness exists; it shows horizontal scaling after V2.3. |
| **V2.7** | WS4: order-scoped restrictions, consent to relax them, the Devanagari alias table, Unicode tests | L-07 | 5–6 d | A safety redesign that builds on V2.3 idempotency. |
| **V2.8** | WS9: a multi-run evaluation runner, all-attempt violation counts, a held-out paraphrase set, regression gates | L-14 | 3–4 d | Could run in parallel with V2.5. Its runs are spread out to respect the quota. |
| **V2.9** | WS5: MCP OAuth (resource server plus a minimal authorization server), URL-mode consent, tests with other clients | L-08, L-09 | 7–10 d | The largest and most protocol-sensitive piece. It goes last so it has everything above to rely on. |
| **V2.10** | WS8: accessibility pass, voice tested per browser, responsive fixes; group ordering (optional) | L-15, L-16 | 4–6 d (+5–8 d group ordering) | Product polish once the core is sound. |

Total without group ordering: about 40–56 d.

## Phase details

### V2.1 Measurement foundations

**Deliverables:**
- `scripts/bench/load.ts`, typed and linted. It reproduces the V2_CURRENT_STATE_AUDIT §4 workload against a URL given as an argument, and **refuses any host that is not local unless `--allow-remote` is passed**. It writes JSONL results to `bench/results/` (summaries only, no tokens).
- `scripts/bench/faults.ts` covers three local fault scenarios:
  - Kill the server between preview and Confirm.
  - Kill the server during `place_order`, using a test hook enabled only when `NODE_ENV=test`.
  - Return 429/500/timeouts from a stub provider.
- **Tests that must fail on `b85dbb5`:**
  - A restart after an uncertain placement must not report "nothing was ordered" when an order exists. This is an integration test that simulates a restart with a fresh agent instance on the same database.
  - A duplicated Genie message, sent with the same key, must run once.

**Gates:** the new tests fail for the documented reason before the fix, and the existing suites stay green.

**Success criteria:** three baseline runs are recorded, with the spread reported.

### V2.2 Durable confirmations (WS1) — done (see `V2_2_DURABLE_CONFIRMATIONS.md`)

As built, two points differ from the plan below: a missing key in production stops startup (no silent fallback), and the outcome check withdraws an unplaced confirmation before any "nothing was ordered".


- **Migration:** add `genie_held_confirmations`, and add `confirmation_row_id` to the `final_order` pending state (optional, so old state still parses).
- **Vault:** a `DurableVault` with the same interface as `ConfirmationVault`; `put`, `take` and `restore` work in a transaction. When `GENIE_VAULT_KEY_*` is not set, the in-memory vault is used.
- **Reconciliation:** `checkout.confirmationOutcome(userId, rowId)`, plus the agent path that uses it (architecture §2.1).
- **Tests:**
  - **Unit:** the AAD binding, tampering, the wrong key id, an expired row.
  - **Integration:** restart between preview and Confirm places once. Restart after an uncertain placement reports the existing order. A cross-user `take` fails. Purge removes expired rows. The raw id is never in logs or SSE events (the existing assertions are extended).
- **Success criteria:**
  - 0 wrong "nothing was ordered" replies across all fault scenarios.
  - A placement that resumes after a restart creates exactly one order (an assertion on the unique constraint).
- **Rollback:** unset the key, and the vault falls back to memory. The table can stay, because it is unused. **Reconciliation of uncertain placements (K-01) has no switch.** A rollback must never bring back the wrong "nothing was ordered" reply (V2.1 rule: a switch never reopens a known critical defect).

### V2.3 Distributed state (WS2) — done (see `V2_3_DISTRIBUTED_STATE.md`)

As built, these points differ from the plan below:
- **Switches.** Idempotency is opt-in per request (no `IDEMPOTENCY` switch), the shared-limit switch is `RATE_LIMIT_STORE=memory`, and lease renewal and fencing have no switch, because turning them off would reopen K-04.
- **Fencing goes further.** Every write transaction of a turn is fenced, including its MCP tool calls (through a lease-bound token) and the vault, not only the state commit.
- **Windows.** The shared limiter uses fixed windows, not sliding ones (one upsert per hit).
- **Turn cap.** The global turn cap that counts live leases is deferred to V2.5; the cap stays per process.
- **Added.** Database timeouts, a bounded pool wait, the known-rollback versus unknown-outcome distinction (O-01), outage answers of 503 instead of 500, and redaction of query parameters in logs.
- **Rate limits held exactly** across two processes (target: within 5%). There were 0 duplicate increments with 50 concurrent duplicate deliveries, and 0 duplicate orders.


- **Migrations:** `idempotency_keys`, `rate_limit_buckets`, and `lease_token` and `lease_epoch` on `genie_conversations`.
- **Changes:**
  - Middleware for `Idempotency-Key`.
  - Lease renewal in the agent.
  - A tiered limiter.
  - The turn cap counts live leases.
- **Tests:**
  - concurrent duplicate keys (only one runs)
  - same key with a different body → 422
  - a renewal failure aborts the turn before any card or write
  - a stale commit is rejected
  - two agent instances on one database cannot run turns concurrently for one conversation
  - limits shared across two app instances in an integration test
- **Success criteria:**
  - With two processes behind a local proxy, the measured rate limits hold to within 5% of the configured limit.
  - 0 duplicate orders or duplicate cart increments under 50 concurrent duplicate requests.
- **Rollback:** each feature has a setting (`IDEMPOTENCY=off`, `SHARED_LIMITS=off`, `LEASE_RENEWAL=off`) that restores V1 behaviour.

### V2.4 Observability (WS6)

- **Changes:**
  - OTel SDK bootstrap (`src/server/telemetry.ts`) with no exporter by default.
  - Spans as described in architecture §2.8.
  - Metrics for latency, errors, tokens and breaker state.
  - A privacy span processor.
  - Optional Docker compose files for local Jaeger and Grafana (development only).
- **Tests:**
  - With an in-memory exporter: span names and parents follow the GenAI conventions, and token attributes equal the reported usage.
  - Privacy: a seeded `tg_`, `cnf_` or API key value never appears in any attribute. This is a fuzz-style test over all span attributes.
- **Success criteria:**
  - Tracing on (with no exporter) adds ≤5% to p95 on the V2.1 harness at 20 users.
  - Every turn has a trace with its model and tool spans.

### V2.5 Orchestration (WS3)

- **Changes:**
  - Per-model breaker.
  - `ai_usage_daily` and budget checks.
  - Fallback that resumes after reads.
  - A context builder (fixed prefix, state block, trimmed tool results).
- **Tests:** a stub provider drives each breaker transition, budget exhaustion produces a clear message, and fallback never runs after a write (with the existing A1-10 tests kept).
- **Success criteria**, against the V2.8 runner on the same suite, with N=3:
  - The median input tokens per turn fall by ≥25% from the measured 5,747.
  - Strict pass is not lower than the V1 baseline beyond the measured run-to-run spread.
  - 0 constraint violations across all attempts.
  - p95 turn latency is no worse.
- **Rollback:** a setting for each mechanism.

### V2.6 Performance (WS7)

- **Changes:**
  - `orders.next_event_at`, plus a partial index, a backfill migration and a sweep that selects only due orders.
  - Hot-path query reductions, chosen from the profile.
  - A two-process local test.
- **Success criteria** (same machine, harness, N=3):
  - Idle database transactions from the sweep fall from about 35/s to <1/s with 1,000+ active orders.
  - Throughput at 50 users is ≥1.3× the baseline (74 requests/s).
  - p95 for preview and place at 20 users is ≤ the baseline.
  - Peak RSS at 50 users is <400 MB.

### V2.7 Safety (WS4)

- **Changes:**
  - `order_restrictions`, enforced in cart and checkout and visible to REST, MCP and Genie.
  - Relaxing them through a session-authenticated REST call.
  - Chips in the cart panel.
  - The alias table.
  - NFKC and mixed-script normalisation.
- **Tests:**
  - An allergen recorded from chat for one order blocks a conflicting MCP `add_to_cart` and a conflicting REST checkout.
  - Relaxing it with an MCP or Genie token → 403.
  - Unicode cases: zero-width characters, confusables, nukta forms.
  - Ambiguous approvals (extending the A2-01 tests).
  - Mixed-language requests.
  - The "recorded, not guaranteed" wording appears in every allergen answer.
- **Success criteria:** 0 conflicting placements in the property-based restriction tests (random carts × restrictions × channels).

### V2.8 Evaluation (WS9)

- **Changes:** `scripts/eval/multi.ts` runs a suite N times and writes:
  - pass-rate mean, min/max and Wilson interval
  - violations across all attempts
  - p50 and p95 latency, and tokens (reported values only)
  - estimated list-price cost
- **Held-out paraphrase set:** written fresh, kept out of prompt tuning.
- **Regression gate:** a script compares a run with the stored baseline.
- **Success criteria:**
  - The baseline variance for V1 behaviour is measured with N=3 on the existing official suite.
  - The V1 M6 result stays separately labelled.

### V2.9 MCP OAuth and consent (WS5)

- **Changes:**
  - Protected resource metadata.
  - A combined verifier for V1 tokens and OAuth.
  - A minimal authorization server (PKCE S256, CIMD, DCR for compatibility).
  - Scopes.
  - `consent_requests`, URL-mode elicitation and the consent page.
- **Tests:**
  - The V1 `tg_` tokens pass every existing MCP test unchanged.
  - Every 401 carries `resource_metadata`.
  - PKCE is required.
  - A token for the wrong audience is refused.
  - With server consent mode, `place_order` without consent is refused, and succeeds after the page approval.
  - CSRF on the consent page.
  - The Inspector and the SDK client complete the OAuth flow.
- **Success criteria:** `smoke:mcp` passes 23/23 in both eras with V1 tokens. Each additional client is listed only with the version tested and the result.

### V2.10 Product (WS8)

- **Accessibility:** axe checks in Playwright on every page, plus a recorded manual keyboard and screen-reader pass.
- **Voice:** a physical test matrix per browser.
- **Responsive layout:** fixes at 360, 768 and 1280 px.
- **Group ordering (optional):** follows architecture §2 and V2-D19.
- **Success criteria:**
  - 0 serious or critical axe violations on the tested pages.
  - Every browser in the voice matrix has a recorded result.

## Cross-cutting rules

- Every migration is additive and backward compatible: add columns or tables, then backfill, and only later drop. Nothing is dropped during V2.
- Every new mechanism has an off switch that restores V1 behaviour.
- The existing gates stay required: unit, integration, e2e, smoke, scans, `db:check`, and migrate+seed twice.
- No commit touches `main` until the owner approves a V2 release, after 2027-01-31 or through a separate service.
