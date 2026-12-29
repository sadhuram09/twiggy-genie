# V2 target architecture (proposed)

- **Status:** design, partly implemented: §2.1 in V2.2, §2.2–2.4 in V2.3 (each section says so). Components not marked as implemented are **proposed**. V1 behaviour is the baseline, and anything not mentioned stays as it is in `ARCHITECTURE.md`.
- **Design principle:** add depth where V1 has a verified gap (`V2_CURRENT_STATE_AUDIT.md`), and keep PostgreSQL as the only stateful dependency unless a measurement shows it is insufficient. A new technology has to remove a limitation that can be named.

## 1. Overview

```
Browser (React)        External MCP clients            
   │ cookie session        │ V1 bearer tg_…  |  OAuth access token (proposed)
   ▼                       ▼
┌──────────────────────── Node process (one or more, stateless) ────────────────────────┐
│ HTTP (Hono): CSP, CSRF, auth ── Idempotency layer (V2.3) ── shared limiters (V2.3)     │
│   ├─ REST API ─┐                                                                       │
│   ├─ /mcp ─────┼─► Commerce services (cart, checkout, orders, profile, restrictions*)  │
│   └─ /genie ───┘        ▲ row locks + versions + idempotent place                      │
│        │                 │ (MCP over HTTP, unchanged)                                   │
│        ▼                 │                                                              │
│   Genie agent ── Orchestrator* (breakers, budgets, fallback) ── providers (Gemini/Groq) │
│        │   Durable held confirmations (V2.2)  Fenced leases with epoch (V2.3)           │
│   Telemetry* (OTel spans + metrics, privacy filter)                                     │
└─────────────────────────────────────────────────────────────────────────────────────────┘
                       │
                 PostgreSQL (Neon / local): the only shared state
   carts, confirmations, orders, genie_conversations, genie_held_confirmations (V2.2),
   idempotency_keys (V2.3), rate_limit_buckets (V2.3), order_restrictions*, ai_usage_daily*, consent_requests*
```

An asterisk (*) marks a proposed new component or table; a version marks one that is implemented.

## 2. Components

### 2.1 Durable held confirmations (WS1; fixes L-01, L-01a) — implemented in V2.2

The design as built is in `V2_2_DURABLE_CONFIRMATIONS.md`. In brief:

**Table:** `genie_held_confirmations`, with one row per conversation.
- **Keys:** `conversation_id` is the PK, with an FK to conversations. `user_id`, `action_id` and `confirmation_row_id` complete the binding (FKs to users and confirmations).
- **Columns:** `key_id`, a 12-byte `iv`, `sealed` (ciphertext and tag), and `expires_at`.
- **Encrypted:** the held preview and the preview card. The plaintext columns are identifiers and times only.

**Behaviour:**
- **AAD:** `tg-genie-vault-v1|user|conversation|action|confirmation_row|key_id|expires_at`.
- **`put`** upserts, so at most one row is held. **`take`** is a single `DELETE … RETURNING`. **Re-holding** after an uncertain outcome writes the row again. Rows are deleted on use, decline and supersede, purged hourly once expired, and cascaded with the conversation.
- **Configuration fails closed:**
  - Production needs `GENIE_VAULT_KEYS` and `GENIE_VAULT_ACTIVE_KEY_ID`, unless `GENIE_VAULT=memory` is set explicitly. That switch is a rollback that only brings back K-05.
  - Malformed keys always stop startup.
  - This replaces the earlier plan of a silent fallback to memory.

**Reconciliation** (independent of the vault, with no switch):
- The pending final order records `confirmation_ref`, the confirmation's row id. It is optional, so V1 state still parses.
- `checkout.confirmationOutcome(userId, ref, { settle })` locks the owner's confirmation, reads its order, and returns `placed(order)`, `pending(expires_at)` or `none(expired|superseded|withdrawn|missing)`.
- An expired confirmation is always withdrawn, and with `settle` any unplaced one is too. Every `none` is therefore final.
- Genie says "nothing was ordered" only after `none`. If the check fails, it says the outcome is unknown.

### 2.2 Leases with renewal and an epoch (WS2; fixes L-04) — implemented in V2.3

The design as built is in `V2_3_DISTRIBUTED_STATE.md` §5. In brief:
- **Columns:** `genie_conversations.lease_token` (uuid) and `lease_epoch` (bigint).
- **Acquire:** one conditional `UPDATE` (expired leases only) sets `busy_until`, a random token and `epoch + 1`.
- **Renew:** every lease/3 (default lease 30 s), only `WHERE lease_token = $token`.
- **Release:** clears the lease only `WHERE lease_token = $token`, so a late worker never releases a newer holder's lease.
- **Fencing:** every write transaction of a turn starts with `SELECT … WHERE id = $conv AND lease_token = $token FOR SHARE`. That covers the state save, messages, the vault, and MCP tool calls made with the turn's lease-bound token.
- **Heartbeat:**
  - On a lost lease, the turn aborts.
  - On a renewal that keeps failing, it aborts before the lease could expire.
  - There is a maximum turn duration.
- **Effect:** the lease dropped from the turn timeout plus 75 s to 30 s, renewed while the turn runs.

```
turn A: acquire(token a, epoch n) ─ renew ─ renew ─ ✗ stalls …………… write → FOR SHARE finds no row → LEASE_LOST (rolled back)
turn B:                       (lease expired) acquire(token b, epoch n+1) ─ writes succeed ─ release(b)
```

### 2.3 Idempotency layer (WS2; fixes L-05) — implemented in V2.3

The design as built is in `V2_3_DISTRIBUTED_STATE.md` §4:
- **Table:** `idempotency_keys(user_id, scope, key_hash, request_hash, status, conversation_id, lease_epoch, response_status, response, …, expires_at)`, with PK `(user_id, scope, key_hash)` and a 24 h retention.
- **Scopes:** `cart.mutation`, `genie.message`, `genie.action` and `genie.preview`. Placement needs no key: a confirmation already makes it idempotent.
- **REST:** the claim and the mutation happen in one transaction; a concurrent duplicate waits, then replays.
- **Genie:** the claim and the user message are written together under the lease; the reply, the state and the outcome are written together.
  - A completed request replays (`replayed: true`, `Idempotent-Replayed: true`).
  - A running one gets 409 `IDEMPOTENCY_IN_PROGRESS`.
  - An interrupted one is reported, never re-run.
  - The same key with a different request gets 422.
- **Compatibility:** the header is optional. Without it, V1 behaviour is unchanged.

### 2.4 Shared limits (WS2; fixes L-02, L-03) — implemented in V2.3

The design as built is in `V2_3_DISTRIBUTED_STATE.md` §8:
- **`rate_limit_buckets`:**
  - fixed, epoch-aligned windows, one atomic upsert per hit;
  - keys stored as HMAC digests;
  - batched purge every 5 minutes.
- **Shared tier (database):** login (per IP and per e-mail address), registration, evaluation tokens (per IP and global), accounts per day, token creation, MCP calls per token, and Genie turns per user.
- **Local tier (memory):** the per-request REST budget, divided by `RATE_LIMIT_INSTANCES`.
- **Failure mode:** every shared limiter **fails closed** (503 with `Retry-After`).
- **Concurrency cap:** still per process in V2.3; the global cap counting live leases is deferred to V2.5 (V2-D29).
- **Database safety (added in V2.3):** statement, lock and idle-transaction timeouts; a bounded pool wait; a known rollback distinguished from an unknown commit outcome.

### 2.5 Orchestrator (WS3; fixes L-06, L-13)

Its interface stays the existing `ModelChain`; the new parts sit inside it:
- **Per-model breaker:** in memory, closed, open or half-open, opening on 3 failures in 60 s, with one probe after 120 s. Its states are exported as a metric.
- **Budgets:**
  - **Per user:** daily input and output tokens.
  - **Global:** daily requests per model.
  - **Storage:** both live in `ai_usage_daily(day, scope, model, requests, input_tokens, output_tokens)`, updated after each model call with the **reported** usage.
  - **Missing counts:** when the provider reports no counts, the row records `null`. Nothing is estimated.
- **Fallback that resumes after reads:**
  - The read-only tool results already gathered are passed to the next model as a compact summary, so the reads are not repeated.
  - **Never** after a write, a pending action or streamed text (the V1 invariant stays).
- **Structured context:**
  - **Fixed system prefix:** the system prompt and tool definitions, kept byte-stable.
  - **Compact state block:** cart lines, restrictions, the spending limit and the pending action, replacing old turns beyond the last K.
  - **Trimmed tool results:** only the fields the policy needs.

### 2.6 Order-scoped restrictions and consent (WS4; fixes L-07)

- **`order_restrictions(cart_id, allergens text[], diet, source, created_at)`** is enforced by `CartService` and `CheckoutService`, which already enforce the profile restrictions. It is therefore enforced by REST, MCP and Genie alike.
- **Effective restrictions** are the union of the profile restrictions and the order restrictions. The stricter diet wins.
- **Tightening:**
  - Genie may record an order restriction from chat (as V1 does now within the conversation), and from then on every channel enforces it.
  - It is shown as a removable chip in the cart panel.
- **Relaxing:**
  - Removing an order restriction, or any profile restriction, is a session-authenticated REST call (`DELETE /api/cart/restrictions/:term`), never an MCP or model action.
  - This is the same rule as raising the spending limit.
- **When it ends:** the order restriction is cleared when the cart is placed or cleared. It never silently clears a cart.
- **Profile save:** the existing **Save to your profile?** flow still promotes an order restriction to the profile.
- **Devanagari:** a reviewed alias table (`src/server/domain/allergen-aliases.ts`, data plus tests). Unknown terms are still refused explicitly.

### 2.7 MCP authentication and consent (WS5; fixes L-08, L-09)

- **Resource server:** `/mcp` publishes `/.well-known/oauth-protected-resource`, and a 401 carries `WWW-Authenticate: Bearer resource_metadata="…"`.
- **Verifier:** in one function, the token is first looked up as a V1 `tg_…` (hash lookup, as today); otherwise it is validated as an OAuth access token issued by our authorization server, with audience equal to the canonical `/mcp` URL.
- **Authorization server:** a minimal one in the same app.
  - Authorization code with PKCE (S256 only), using the existing login session.
  - Client ID Metadata Documents, with DCR accepted for compatibility.
  - Short-lived access tokens (15 minutes) and rotating refresh tokens, stored as hashes in `auth_tokens` under a new kind, `oauth`.
  - Scopes: `catalog:read`, `cart:write`, `orders:write`.
- **Out-of-band consent:**
  - **`place_order` with a pending consent:** the server creates `consent_requests(id, user_id, confirmation_row_id, status, expires_at)` and returns a URL-mode elicitation pointing to `/consent/:id`.
  - **The consent page:** it needs the session cookie and CSRF protection, and it shows the exact total, items and restrictions.
  - **After approval:** `place_order` then succeeds for that confirmation.
  - **Clients without elicitation:** the tool result returns the same URL as text, which is the spec's manual-continue path.
  - **Rollout:** controlled by a per-token setting `consent_mode = client|server`, which defaults to `client` (the V1 behaviour), so existing clients are unchanged.
- **The eight tool contracts stay as they are:** names, input schemas and output schemas. New behaviour is additive, carried only by new optional output fields such as `consent_url`.

### 2.8 Telemetry (WS6; fixes L-10)

- **Spans:**
  - OpenTelemetry Node SDK, with `@ai-sdk/otel` registered at startup.
  - Spans: HTTP server → `invoke_agent` → `chat` / `execute_tool`, plus spans for each MCP tool and commerce service.
  - Request correlation: the existing request id becomes the trace id, and is returned in `x-request-id`.
- **Metrics (OTel):**
  - request rate, errors and latency per route
  - turn latency, time to first token and model calls per turn
  - input and output tokens per model (reported values only)
  - breaker state and budget remaining
  - database pool waits and event-loop lag
- **Privacy filter:**
  - A span processor drops any attribute matching the logger's redaction patterns.
  - User ids are HMAC-hashed.
  - Content capture is off (`gen_ai` content opt-in remains disabled).
- **Export:** no exporter unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Local development uses Docker Jaeger or Grafana. A hosted backend is an owner decision.
- **Cost estimation:** reported tokens multiplied by a price table in configuration, labelled *estimate*. On free tiers the billed cost is shown as 0, and the estimate as the list-price equivalent.

### 2.9 Performance work (WS7; fixes L-11, L-12)

- **Lifecycle sweep:** add `orders.next_event_at`, indexed where the status is non-terminal, and select only rows that are due. This drops idle database transactions from about 35/s to roughly 0. Lazy advancement on read stays as it is.
- **Hot-path query work:**
  - Measure first with the committed harness and profile.
  - Then use prepared or reused drizzle queries on the cart and checkout paths, collapse duplicate reads within a request, and avoid a second `view_cart` round trip in Genie.
- **Horizontal scaling:** once WS2 is done the process is stateless, so instances can be added. This is shown locally with two processes behind a local proxy, and is not deployed on paid infrastructure.

## 3. Unchanged by design

- The transactional checkout (row locks, version binding, unique `orders.confirmation_id`).
- The guardrail semantics: no approval of diet or allergen conflicts, and the spending limit is raised only with a session.
- The rules that no raw confirmation id reaches the model or the browser, and that no bearer token is kept in `localStorage`.
- Voice never confirms. The microphone never starts automatically.
- The MCP tool names and schemas. V1 bearer tokens.

## 4. Dependencies added (proposed)

| Dependency | Why | Cost |
|---|---|---|
| `@opentelemetry/sdk-node`, `@opentelemetry/exporter-trace-otlp-http`, `@ai-sdk/otel` | WS6 | free, open source |
| `axe-core` / `@axe-core/playwright` (dev) | accessibility checks | free, open source |
| Nothing else required | WS1–WS5 use Node `crypto`, PostgreSQL and the existing MCP SDK | none |

Redis or Valkey, Kafka, a separate queue and Kubernetes are **not** proposed. No verified limitation needs them at this scale (see `V2_DECISION_LOG.md`, V2-D02, V2-D03, V2-D12).
