# V2 target architecture (proposed)

- **Status:** design only. Nothing here is implemented. Every component below is marked **proposed**. V1 behaviour is the baseline, and anything not mentioned stays as it is in `ARCHITECTURE.md`.
- **Design principle:** add depth where V1 has a verified gap (`V2_CURRENT_STATE_AUDIT.md`), and keep PostgreSQL as the only stateful dependency unless a measurement shows it is insufficient. A new technology has to remove a limitation that can be named.

## 1. Overview

```
Browser (React)        External MCP clients            
   │ cookie session        │ V1 bearer tg_…  |  OAuth access token (proposed)
   ▼                       ▼
┌──────────────────────── Node process (one or more, stateless) ────────────────────────┐
│ HTTP (Hono): CSP, CSRF, auth ── Idempotency layer (proposed)                           │
│   ├─ REST API ─┐                                                                       │
│   ├─ /mcp ─────┼─► Commerce services (cart, checkout, orders, profile, restrictions*)  │
│   └─ /genie ───┘        ▲ row locks + versions + idempotent place                      │
│        │                 │ (MCP over HTTP, unchanged)                                   │
│        ▼                 │                                                              │
│   Genie agent ── Orchestrator* (breakers, budgets, fallback) ── providers (Gemini/Groq) │
│        │   Durable held confirmations* (AES-GCM)  Leases with epoch*                    │
│   Telemetry* (OTel spans + metrics, privacy filter)                                     │
└─────────────────────────────────────────────────────────────────────────────────────────┘
                       │
                 PostgreSQL (Neon / local): the only shared state
   carts, confirmations, orders, genie_conversations, genie_held_confirmations*,
   idempotency_keys*, rate_limit_buckets*, order_restrictions*, ai_usage_daily*, consent_requests*
```

An asterisk (*) marks a proposed new component or table.

## 2. Components

### 2.1 Durable held confirmations (WS1; fixes L-01, L-01a)

**Table:** `genie_held_confirmations`

| Column | Purpose |
|---|---|
| `user_id`, `conversation_id`, `action_id` | the primary key, with an FK to users |
| `confirmation_row_id` | FK to `confirmations.id` |
| `kid` | the key id |
| `iv` | 12 bytes |
| `ciphertext`, `tag` | the encrypted confirmation |
| `view` | jsonb: the preview view shown to the user, which holds no secret |
| `expires_at` | expiry, copied from the confirmation |

**Behaviour:**
- **AAD** = `v2|user_id|conversation_id|action_id|confirmation_row_id`. A row copied to another user, conversation or action fails authentication.
- **`put`** replaces any held row for the conversation, so at most one is held, as in V1. **`take`** deletes the row and returns the plaintext in the same transaction. **Re-holding** after an uncertain outcome re-inserts it.
- **Cleanup:** the existing hourly purge deletes rows past `expires_at`. Rows are also deleted on use and on supersede.
- **Fallback:** if no key is configured, the vault stays in memory (V1 behaviour) and logs a warning once. A misconfiguration can never send raw ids to storage unencrypted.

**Reconciliation** (new, independent of the vault):
- When the confirmation is missing, or a placement outcome was uncertain, the agent calls the in-process read-only `checkout.confirmationOutcome(userId, confirmationRowId)`.
- The possible results are `placed(orderId)`, `pending(expiresAt)` and `void(expired|superseded)`.
- Genie never says "nothing was ordered" unless the result is `void`.
- The pending action already records the confirmation row id (an addition to the state schema; the old state still parses, because the field is optional).

### 2.2 Leases with renewal and an epoch (WS2; fixes L-04)

`genie_conversations` gains `lease_token uuid` and `lease_epoch bigint`.
- **Acquire:** set `busy_until = now()+short_lease`, `lease_token = gen_random_uuid()` and `lease_epoch = lease_epoch+1`, only where the lease has expired. `RETURNING` gives the token and the epoch.
- **Renew:** every lease/3, extend `busy_until` only `WHERE lease_token = $token`.
- **Commit and release:** the state write requires `lease_token = $token AND state_version = $v`.
- **Stale turn:** if renewal fails, the turn aborts before it emits a confirmation card or makes any write. A stale turn's state commit matches no row, so it changes nothing.
- **Effect:** the lease can drop from the turn timeout plus 75 s to about 30 s, renewed while the turn runs, which recovers faster after a crash.

### 2.3 Idempotency layer (WS2; fixes L-05)

- **Table:** `idempotency_keys(user_id, scope, key, request_hash, state, response jsonb, created_at)`, with PK `(user_id, scope, key)` and a 24 h TTL.
- **Scopes:** `genie.message`, `cart.mutation`, `checkout.place`. The last needs no key, because a confirmation already makes placement idempotent.
- **Genie protocol:** the browser sends an `Idempotency-Key` with each message.
  - **Repeat of a completed message:** replay the stored final message and events summary, with `replayed: true`.
  - **Repeat while in progress:** 409 `IN_PROGRESS`.
  - **Same key, different body:** 422.
- **Compatibility:** the header is optional. Without it, V1 behaviour is unchanged.

### 2.4 Shared limits (WS2; fixes L-02, L-03)

- **`rate_limit_buckets`** holds sliding-window counters, updated atomically with an upsert. Limiters are tiered:
  - **shared (database):** login, register, eval-token, Genie turns, MCP writes, accounts per day
  - **local (memory):** per-request API and MCP reads, at their limit divided by the configured `INSTANCE_COUNT`
- **Concurrency cap:** a global cap on active turns is enforced by counting live leases (`busy_until > now()`) in the acquire statement. No extra table is needed.
- **Failure mode:** if the database is unavailable, requests already fail. A limiter error **fails closed** for auth routes and **open to the local limiter** for reads.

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
