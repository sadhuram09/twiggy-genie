# Twiggy Genie: Architecture

**Status:** implemented through M7B. This document keeps the R02 design tables and per-milestone notes. For the system as built, start with the root [ARCHITECTURE.md](../ARCHITECTURE.md). Where a table below differs from the code, the milestone documents (`docs/M1_…` to `docs/M7_BONUS.md`) and `src/server/db/schema.ts` are authoritative.

**Implemented so far:**
- **M0:** Hono service skeleton (`/healthz`, truthful `/readyz`), static SPA serving, structured logging with redaction, graceful shutdown, hash-verified dataset fetch, and CI.
- **M1:** PostgreSQL schema and migrations, idempotent catalogue ingestion, the in-memory catalogue, and the deterministic diet, allergen, money and safety rules, ETA and search. Details and deviations from the design tables below are in **[M1_DATA_AND_SAFETY.md](M1_DATA_AND_SAFETY.md)**.

- **M2:** authentication (scrypt, hashed bearer tokens, session cookie with CSRF checks), `POST /api/eval/token`, profile and addresses, the cart service, preview with persisted approval challenges, single-use confirmations, the 18-step placement transaction, the persisted lifecycle and cancellation, and the REST API. Details, diagrams and deviations are in **[M2_COMMERCE_AND_CHECKOUT.md](M2_COMMERCE_AND_CHECKOUT.md)**.

- **M3:** the authenticated MCP server (8 tools): `docs/M3_MCP_SERVER.md`.
- **M4:** the Genie agent: `docs/M4_GENIE_AGENT.md`.
- **M5:** the web app: `docs/M5_FRONTEND.md`.
- **M6:** evaluation: `docs/M6_EVALUATION.md`.
- **M7A/M7B:** model fallback chain (Gemini → Groq), manual browsing, voice, Hinglish, suggestions, and release hardening: `docs/M7_BONUS.md`.

The sections below are the R02 design, kept for reference. Production uses Neon PostgreSQL rather than Render Postgres, and Gemini with a Groq fallback rather than the Anthropic API. Version corrections are in `docs/DECISION_LOG.md` D30–D37; M1 decisions are D38–D47; M2 decisions are D48–D63.

> **Schema note (M1):** the ER table in §3 is the R02 design. The implemented schema (`src/server/db/schema.ts`) differs in documented ways:
> - Confirmation and token hashes are `token_hash`.
> - Orders hold the confirmation reference (`orders.confirmation_id`, unique) instead of `confirmations.order_id`.
> - `catalog_imports` was added.
> - The `preview_challenges`, `genie_*` and `tool_audit` tables are deferred to the milestones that write them.
>
> See M1_DATA_AND_SAFETY.md §2.
>
> **Schema note (M2):** the R02 `preview_challenges` table is implemented as `approval_challenges` (bound to cart and profile versions, lines hash, address hash and total). `carts` gained `explicit_limit_paise` and `limit_set_at`. `users` gained `email` and `password_hash` (web users only). `orders` gained `status`, `eta_minutes`, `estimated_delivery_at` and `cancel_reason`. Lifecycle offsets differ from §4 below: see M2_COMMERCE_AND_CHECKOUT.md §10. Advancement happens on read and also in a 5-second sweeper, and both are idempotent.

**Details live in the research files**
- Contracts: `research/R02_MCP_AND_TOOL_CONTRACTS.md` and `research/R02_TOOL_SCHEMAS.json`
- Security: `research/R02_SECURITY_AND_CONFIRMATION.md`
- Agent: `research/R02_AGENT_AND_RECOMMENDATION.md`
- Evaluation: `research/R02_EVALUATION_STRATEGY.md`
- Product and deployment: `research/R02_PRODUCT_AND_DEPLOYMENT.md`
- Stack: `research/R02_STACK_AND_PROVIDER_RESEARCH.md`

## 1. Stack

| Layer | Choice (pinned versions verified on 2026-12-23) |
|---|---|
| Runtime | Node 24.24.0 LTS (D30), TypeScript 6.0.3 (D31), pnpm 10.34.10 (D31a) |
| HTTP | Hono 4.13.28 + @hono/node-server 2.1.13 |
| MCP | @modelcontextprotocol/server 2.6.0 + @modelcontextprotocol/hono 2.0.2. Streamable HTTP, dual-era, stateless, JSON responses. |
| Data | PostgreSQL 16 + drizzle-orm 0.45.4 / drizzle-kit 0.31.11 (M1) + postgres.js 3.4.11 (D31b) |
| Validation | zod 4.6.7 (one schema source for MCP, REST and UI) |
| Agent | ai 7.x + @ai-sdk/mcp + a provider package behind a replaceable interface (D35). Candidates `claude-sonnet-5-6` and `claude-haiku-5-5`; selection only after verification with the app's own key. |
| UI | React 19.3.1 + Vite 8.4.5 (Tailwind 4.3.5 and @ai-sdk/react planned for M5) |
| Tests | vitest 5.1.2 (now); Playwright 1.66.1, @modelcontextprotocol/client 2.6.0, Inspector 2.20.0 (planned) |
| Hosting | Render web service Starter + Render Postgres Basic (fallbacks: Railway Hobby, Neon Free) |

## 2. System context (R02 design; the deployed system is drawn in the root ARCHITECTURE.md)

```mermaid
flowchart LR
  U[User browser] -- HTTPS cookie --> APP
  EXT[External MCP client<br/>graders, Inspector, Claude] -- HTTPS Bearer tg_ --> APP
  subgraph APP[Render web service: one Node process]
    WEB[Static SPA]
    REST[REST API /api/*]
    CHAT[Genie /api/chat]
    MCP[/mcp Streamable HTTP/]
    CORE[Commerce core<br/>policy · cart · checkout · lifecycle · search]
    CAT[(In-memory catalog<br/>120 R / 3000 D)]
    CHAT -- HTTP loopback Bearer genie token --> MCP
    REST --> CORE
    MCP --> CORE
    CORE --> CAT
  end
  CORE --> DB[(Render Postgres)]
  CHAT -- HTTPS --> LLM[Anthropic API]
```

**The single rule:** every state change goes through the commerce core, which re-checks policy. MCP and REST are thin adapters, and Genie is just another MCP client.

## 3. Data model

```mermaid
erDiagram
  users ||--o{ auth_tokens : has
  users ||--|| profiles : has
  users ||--o{ user_allergens : has
  users ||--o{ addresses : has
  users ||--|| carts : owns
  carts ||--o{ cart_items : contains
  carts }o--o| restaurants : "for"
  cart_items }o--|| dishes : references
  restaurants ||--o{ dishes : serves
  users ||--o{ confirmations : issued
  users ||--o{ preview_challenges : issued
  confirmations |o--o| orders : "consumed by"
  users ||--o{ orders : places
  orders ||--o{ order_items : contains
  orders ||--o{ order_status_events : timeline
  users ||--o{ genie_threads : has
  genie_threads ||--o{ genie_messages : contains
  users ||--o{ tool_audit : logs
```

| Table | Key columns and constraints |
|---|---|
| `users` | `id uuid pk`, `email citext unique null` (eval users have none), `password_hash null`, `is_eval bool`, `created_at` |
| `auth_tokens` | `id pk`, `user_id fk`, `kind enum(session, mcp, genie)`, `token_hash bytea unique`, `expires_at`, `revoked_at`, `last_used_at`; index on `(user_id, kind)` |
| `profiles` | `user_id pk/fk`, `diet enum(veg, jain, eggetarian, nonveg)`, `city enum(6)`, `default_budget_paise int null check > 0`, `version int` (bumped on every change, including allergens and address) |
| `user_allergens` | pk `(user_id, allergen)`, `tracked bool` |
| `addresses` | `id`, `user_id fk`, `label`, `line1`, `area`, `city`, `lat`, `lng` (nullable), `is_default`. Partial unique `(user_id) where is_default`. |
| `restaurants` | `id text pk ('R001')`, `name`, `city`, `cuisine`, `rating numeric(2,1)`, `price_band smallint`, `is_open bool`, `open_hours text`, `lat`, `lng`, `description_raw text` (never serialised), `injection_flag bool` |
| `dishes` | `id text pk ('D0001')`, `restaurant_id fk`, `name`, `price_paise int check > 0`, `veg_type enum`, `jain_friendly bool`, `spice_level smallint check 0–5`, `allergens text[]`, `prep_minutes smallint`, `rating numeric(2,1)`; index on `restaurant_id` |
| `carts` | `id pk`, `user_id unique fk`, `restaurant_id fk null`, `version int`, `updated_at` |
| `cart_items` | pk `(cart_id, dish_id)`, `quantity smallint check 1–20` |
| `preview_challenges` | `id`, `user_id`, `cart_id`, `cart_version`, `code`, `created_at`; unique `(user_id, cart_version, code)` |
| `confirmations` | `id pk`, `id_hash bytea unique`, `user_id fk`, `cart_id`, `cart_version`, `lines_hash`, `profile_version`, `address_snapshot jsonb`, `total_paise`, `approvals text[]`, `status enum(issued, used, superseded)`, `expires_at`, `used_at`, `order_id unique null`. Partial unique `(user_id) where status = 'issued'`. |
| `orders` | `id text pk ('ord_…')`, `user_id fk`, `restaurant_id fk`, `confirmation_id unique fk`, `total_paise`, `address_snapshot jsonb`, `eta_minutes`, `schedule jsonb` (planned status timestamps), `status enum`, `placed_at`, `cancelled_at`; index on `(user_id, placed_at desc)` |
| `order_items` | pk `(order_id, dish_id)`, `name_snapshot`, `unit_price_paise`, `quantity` |
| `order_status_events` | `id`, `order_id fk`, `status`, `at`; unique `(order_id, status)` |
| `genie_threads` / `genie_messages` | Thread per user. Messages hold `role`, `parts jsonb`, `created_at`, plus `pending_approval jsonb` (server-only confirmation reference). |
| `tool_audit` | `user_id`, `tool`, `args_shape jsonb`, `outcome`, `error_code`, `latency_ms`, `client` (mcp or genie), `at` |

**Money** is stored as integer paise everywhere. **Ids** are the dataset ids, unchanged.

## 4. Order lifecycle simulator

**At placement**, `schedule` is stored, using `s = SIM_TIME_SCALE`:

| Status | Time after placement |
|---|---|
| ACCEPTED | +20 s |
| PREPARING | +60 s |
| OUT_FOR_DELIVERY | +prep × 60 × s |
| DELIVERED | +eta × 60 × s |

**On every read** (`track_order`, REST, SSE poll):
1. Lock the order row.
2. Insert any due events (`ON CONFLICT DO NOTHING`).
3. Update `status`.

There are no background timers, so it **survives restarts** and stays idempotent.

**Cancel** first materialises due events. It is allowed only while the status is `PLACED` or `ACCEPTED`. Then it writes `CANCELLED`, which stops the schedule.

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED
  ACCEPTED --> PREPARING
  PREPARING --> OUT_FOR_DELIVERY
  OUT_FOR_DELIVERY --> DELIVERED
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
```

## 5. Auth flows

```mermaid
sequenceDiagram
  participant G as Grader / dev
  participant A as API
  participant D as DB
  G->>A: POST /api/eval/token {diet, allergens, city, budget}
  A->>D: INSERT user (is_eval), profile, allergens, cart, auth_token(kind=mcp, sha256)
  A-->>G: 201 {"token":"tg_…"}
  G->>A: POST /mcp Authorization: Bearer tg_…
  A->>D: lookup sha256(token), not expired or revoked → authInfo{userId}
  A-->>G: tool result scoped to userId
```

**Web users (M2: the route is `/api/auth/register`, not `signup`):** `POST /api/auth/signup` or `/login` checks the scrypt hash, then sets a `session` cookie (httpOnly, Secure, SameSite=Lax). Each `/api/chat` request mints a 15-minute `genie` token for Genie's loopback MCP client. `/connect` lets a signed-in user mint their own `mcp` token.

## 6. MCP request lifecycle

Implemented in M3 (`src/server/mcp/`; see `docs/M3_MCP_SERVER.md`).

```mermaid
sequenceDiagram
  participant C as MCP client
  participant H as Hono /mcp route
  participant S as createMcpHandler (fresh McpServer per request)
  participant K as M2 commerce services
  participant A as tool_audit
  C->>H: POST /mcp (Authorization: Bearer, Accept, JSON-RPC body)
  H->>H: Origin (only if present) → 403 · size → 413 · bearer → 401 + WWW-Authenticate · session kind → 403 · rate → 429
  H->>S: handler.fetch(req, {authInfo: caller}) raced against a 30 s timeout (→ 504)
  alt modern 2026-07-28
    S->>S: server/discover, _meta envelope
  else legacy 2024-11-05 … 2025-11-25
    S->>S: stateless initialize / tools/* (GET, DELETE → 405)
  end
  S->>S: strict zod input validation (isError on failure)
  S->>K: service call with caller.userId (never an argument)
  K-->>S: DTO | DomainError
  S-->>C: {structuredContent + JSON text} | {isError, text-only error envelope}
  S--)A: async audit row (no payloads, no secrets)
```

## 7. Genie and checkout sequence

As implemented in M4 (details in `docs/M4_GENIE_AGENT.md`):

```mermaid
sequenceDiagram
  participant U as User (browser / CLI)
  participant G as GenieAgent (/api/genie/…)
  participant L as LLM (AI SDK, Gemini)
  participant M as /mcp (Genie token)
  participant K as Core / DB
  U->>G: POST …/messages "veg biryani under 300"
  G->>G: lock conversation; limit ₹300 from user words; prePolicy
  G->>M: view_cart (trusted, for context)
  G->>L: instructions + state + last 16 messages + 7 tools (no place_order, no ack flags)
  L->>G: search_restaurants / add_to_cart / preview_order
  G->>M: same calls (limit enforced, trusted-only args stripped)
  M->>K: policy-checked operations; preview issues cnf (hash stored)
  G->>G: hold cnf in vault (user+conversation+action); model sees "withheld"
  G-->>U: SSE: text, tool trace, cart-updated, preview {action_id}, done
  U->>G: later message "yes" (deterministic classifier) or POST …/actions/:id
  G->>M: place_order{cnf from vault} (trusted path, no LLM call)
  M->>K: tx: verify binding → order, consume cnf, clear cart
  G-->>U: order-placed (simulated)
```

### 7.1 Web app (M5)

The browser is one more client of the same API. It holds a session cookie only, renders typed Genie events (stream, trace, `dishes`, approval and preview cards), and reads the cart and orders from REST. Its own buttons are bound to server `action_id`s: *Review order* calls `POST /api/genie/conversations/:id/preview`, and each decision calls `POST …/actions/:actionId`. Confirmation ids stay in Genie's server-side vault. Tracking uses `GET /api/orders/:id/events` (SSE), with polling as the fallback. Details are in `docs/M5_FRONTEND.md`.

## 8. Trust boundaries

```mermaid
flowchart TB
  subgraph Untrusted
    B[Browser and chat text]
    X[External MCP clients and their LLMs]
    DS[Dataset text fields: names, descriptions]
    LLMOUT[LLM output / tool-call arguments]
  end
  subgraph Trusted[Server code]
    AUTHN[AuthN: token or session → userId]
    VAL[zod validation]
    POL[Policy module: diet, allergen, open, area, qty, budget]
    CONF[Confirmation protocol + Genie consent gate]
    DB[(Postgres: constraints, row locks)]
  end
  B --> AUTHN
  X --> AUTHN
  LLMOUT --> VAL
  AUTHN --> VAL --> POL --> CONF --> DB
  DS -. "structured fields only; descriptions never leave" .-> POL
```

**The LLM is untrusted.** It runs on our server, but its outputs are treated exactly like an external client's.

## 9. Repository layout (R02 plan; the actual layout is in the root ARCHITECTURE.md)

```
/                     package.json (single pnpm package), .node-version, .env.example, render.yaml
src/server/           main.ts, app.ts (Hono), config.ts, logger.ts
src/server/db/        schema.ts, migrate.ts, client.ts, repos/*.ts (user-scoped queries only)
src/server/catalog/   load.ts, search.ts, eta.ts, synonyms.ts
src/server/policy/    dish.ts, allergens.ts (alias table), budget.ts
src/server/commerce/  cart.ts, preview.ts, checkout.ts, lifecycle.ts
src/server/auth/      tokens.ts, password.ts, session.ts, middleware.ts
src/server/mcp/       server.ts (registerTool ×8), errors.ts, handler.ts
src/server/genie/     chat.ts, prompt.ts, consent.ts, tools.ts (wrapper), memory.ts
src/server/routes/    eval-token.ts, auth.ts, profile.ts, catalog.ts, cart.ts, orders.ts, sse.ts
src/shared/           schemas.ts (zod, shared with UI), money.ts, types.ts
src/web/              main.tsx, routes/*, components/*
scripts/dataset/      manifest.json, dataset.ts, fetch-dataset.ts (M0, implemented); seed.ts (M1)
eval/                 run.ts, suites/{a,b,c}.ts, checker.ts, report.ts, intent_followups.json, results/
tests/                unit/, integration/, e2e/
docs/                 ARCHITECTURE.md, DECISION_LOG.md, …
```

**Data:** `data/raw` is **git-ignored**. The seed script downloads it or reads a local path and verifies the hashes (licence open, decision D16).

## 10. Testing strategy

| Level | Scope | Runs |
|---|---|---|
| Unit | Policy (all 3,000 dishes × 4 diets × key allergens; trap fixtures), money, ETA, search ranking determinism, consent classifier, alias normalisation | Every push |
| Integration (real Postgres) | Repositories and isolation, cart concurrency, preview and place transaction, lifecycle with a fake clock, token endpoint, MCP via SDK client (both eras), REST | Every push |
| Protocol | Inspector CLI `tools/list` and `tools/call` on local and deployed servers | M3, then each deploy |
| E2E | Playwright: signup → onboarding → browse → add → preview → approve → track (LLM-free path) | Every push |
| Eval | Suites A, B and C (`research/R02_EVALUATION_STRATEGY.md`) | B and C in CI; A before submission |
