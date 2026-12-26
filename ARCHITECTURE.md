# Architecture

This document describes the system **as built and deployed**, at release M7B. The longer design document, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), keeps the R02 design tables and per-milestone notes. Each `docs/M*.md` covers one milestone in detail.

## In one paragraph

Twiggy Genie is **one TypeScript (Node 24) process** that serves:
- the React web app
- the commerce REST API (`/api/*`)
- an authenticated Streamable HTTP **MCP server** (`/mcp`, 8 tools)
- **Genie**, a streaming chat agent

State lives in **PostgreSQL**: Neon Free in production, accessed through Drizzle.

Every state change goes through one **commerce core**, which re-checks the deterministic rules on each call: diet, allergens, open restaurant, delivery city, quantity, spending limit and approvals. REST and MCP are thin adapters over that core.

Genie is just another **MCP client**. It calls the real `/mcp` endpoint over HTTP with a short-lived token scoped to the user. The language model never sees a confirmation id, and it cannot place or cancel an order. Those steps run in trusted code, only after the user's explicit approval.

## Deployed system

```mermaid
flowchart LR
  U[Browser<br/>session cookie] -->|HTTPS via Cloudflare| APP
  X[External MCP clients<br/>graders · Inspector · Claude] -->|HTTPS Bearer tg_…| APP
  subgraph APP[Render Free web service · one Node process]
    WEB[React SPA]
    REST[REST /api/*]
    GEN[Genie /api/genie/* · SSE]
    MCP[/mcp Streamable HTTP · 8 tools/]
    CORE[Commerce core<br/>rules · cart · checkout · lifecycle · search · suggestions]
    CAT[(In-memory catalogue<br/>120 restaurants · 3,000 dishes)]
    VAULT[(Confirmation vault<br/>in memory)]
    REST --> CORE
    MCP --> CORE
    GEN -->|HTTP loopback, Bearer genie token| MCP
    GEN --- VAULT
    CORE --> CAT
  end
  CORE --> DB[(Neon PostgreSQL 18)]
  GEN -->|model chain| LLM[Gemini 3.5 Flash-Lite → Gemini 3.1 Flash-Lite → Groq gpt-oss-120b]
```

## Main flows

| Flow | Path | Where the rules apply |
|---|---|---|
| Manual browsing (no AI) | `POST /api/search` → `MenuService.search` | Profile diet, allergens and city; `is_open`; spending limit. Filters can only tighten them. |
| Cart | `/api/cart/*` or MCP `add_to_cart` / `view_cart` → `CartService` | Every add is re-checked. One restaurant per cart. Row-locked versioned changes. |
| Checkout | `preview_order` issues a single-use confirmation, bound to the cart version, profile, lines, address and total. `place_order` consumes it in one transaction. | Diet and allergen violations block checkout and are never turned into approvals. An order over the default budget needs a separate approval, as does an order above ₹2,000. |
| Genie turn | `POST /api/genie/conversations/:id/messages` (SSE) → model with 7 tools (no `place_order`) → `/mcp` | See *Genie safety semantics* below. A pending action is resolved only by the deterministic approval classifier or the on-screen buttons, never by the model. |
| Tracking | `GET /api/orders/:id/events` (SSE) or MCP `track_order` | Owner only. The lifecycle is simulated and labelled as simulated. |
| Suggestions | `GET /api/suggestions` | Uses only the user's own delivered orders, rechecked each time; the user can opt out. Time-of-day picks use the city's local time. |

**MCP tools.** The 8 tools are: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`. Contracts: `docs/M3_MCP_SERVER.md` and `research/R02_TOOL_SCHEMAS.json`.

## Genie safety semantics (final release)

Each rule lives in trusted code. The audit records are in `docs/audits/`.

- **One spending limit.**
  - The cart's order limit (`carts.explicit_limit_paise`) is the only limit, and checkout enforces it for the web app, Genie and MCP alike.
  - A limit in the user's own words (English, Hinglish, Hindi, spoken numbers) sets or lowers it. If the amount is ambiguous, Genie asks.
  - Neither chat nor an MCP tool can raise it (`SPENDING_LIMIT_LOCKED`). Only the user's cart-panel control, with a session token, can.
- **Restrictions stated in chat.**
  - Allergens and stricter diets said in chat are enforced in that conversation, through the profile's rule engine: search, menus, add, preview and placement.
  - Genie then offers a **Save to your profile** card. Only an explicit approval (the button, or a typed reply) writes them, and only by adding allergens or tightening the diet.
  - Once saved, REST, the cart panel, other conversations and MCP clients enforce them too.
- **Approvals are bound to what the user saw.**
  - Approval words are specific to the pending action. Questions, conditions, emoji and text in unread scripts never approve.
  - A dictated "yes" never acts.
  - Budget and ₹2,000 approvals are bound to the cart version they were asked for. A cart replacement is checked against the cart version under the row lock.
- **Unknown outcomes.** If a placement whose replies were lost cannot be confirmed, Genie says the outcome is unknown and re-offers the same idempotent confirmation, so the order can never be placed twice. The browser checks delivery before offering a resend.
- **Allergen claims.** Replies are held back one sentence. A sentence claiming an allergen is absent is replaced unless the catalogue backs it; facts are keyed by dish id.
- **Capacity.** `GENIE_MAX_CONCURRENT_TURNS` (default 8) caps the model turns running at once. The turn lock is released only by the lease that took it.

## Model chain (Genie)

- **Order:** `GENIE_MODEL` → `GENIE_FALLBACK_MODEL` → `GENIE_FALLBACKS` (for example `groq:openai/gpt-oss-120b`). `GET /api/genie/status` reports the chain (model ids only).
- **Switching:** Genie moves to the next model only when a turn has produced **no text and no tool call**. A failure after a tool call is reported and not retried elsewhere, so no change happens twice.
- **Quota:** a model whose daily quota is used up is skipped until it resets. When every model is used up, Genie answers at once and points to manual browsing; MCP and REST do not depend on any model.
- **Groq:** limited to 8K tokens/min on the free plan. Its requests also accept `null` for unused optional arguments, which are removed before MCP. Details: `docs/M7_BONUS.md`.

## State

| Where | What | Survives a restart? |
|---|---|---|
| PostgreSQL | catalogue, users, hashed tokens, profiles, carts, approval challenges, hashed confirmations, orders and status events, tool audit, Genie conversations | Yes |
| Process memory | catalogue snapshot (reloaded from the DB), rate-limit windows, Genie's confirmation vault | No. After a restart, a preview shown before it must be requested again, and nothing is placed by mistake. |

Database tables: `restaurants`, `dishes`, `catalog_imports`, `users`, `auth_tokens`, `profiles`, `user_allergens`, `addresses`, `carts`, `cart_items`, `approval_challenges`, `confirmations`, `orders`, `order_items`, `order_status_events`, `tool_audit`, `genie_conversations`, `genie_messages`. Migrations: `drizzle/0000`–`0006`, forward only.

**Database roles.** Migrations and the seed use `MIGRATION_DATABASE_URL` when set, otherwise `DATABASE_URL`. The runtime can use the least-privilege role from `scripts/db/app-role.sql`, which can only read and write rows. Production has done so since 2026-12-26: the server connects as `twiggy_app`, and the build migrates and seeds as `neondb_owner` (see docs/DEPLOYMENT.md).

## Trust boundaries

- **Untrusted:** browser input, chat text, external MCP clients, model output and tool arguments, and dataset text. Dish descriptions never leave the server.
- **Identity:** always comes from the bearer token or session cookie, never from a request body.
- **Trusted:** zod validation → deterministic rules (`src/server/domain/safety.ts`) → confirmation protocol and Genie's consent gate → PostgreSQL constraints and row locks.

## Code layout

```
src/server/
  main.ts · start.ts      config, database pool, catalogue load, timers, graceful shutdown
  app.ts                  Hono app: request ids, access log (paths only), /healthz, /readyz, SPA
  config.ts · logger.ts   validated env; structured JSON logs with redaction
  http/                   api.ts (REST + Genie routes, rate limits), client-ip.ts, errors.ts
  auth/                   scrypt passwords (bounded), hashed tokens, sessions, in-memory rate limits
  catalog/                dataset validation, transactional ingest, in-memory catalogue, injection audit
  domain/                 pure rules: diet, allergens, money, ETA, safety, search (no HTTP/LLM/DB)
  commerce/               profile, menu/search, cart, checkout, orders + lifecycle, suggestions
  mcp/                    MCP server: 8 tools, schemas, Streamable HTTP transport
  genie/                  agent loop, model chain, prompt, deterministic approval and policy,
                          MCP client, conversation store, confirmation vault
  db/                     Drizzle schema, client, migration runner
src/web/                  React 19 SPA: chat, manual browse, cart, orders/tracking, settings, voice
scripts/                  dataset fetch/verify, db migrate/seed/app-role.sql, smoke tests, eval runner
tests/                    unit/, integration/ (real PostgreSQL), e2e/ (Playwright), e2e-live/
eval/                     own-wording paraphrases, Hinglish suite, follow-up scripts, sanitised results
drizzle/                  SQL migrations
```

## Supporting documents

- Design and per-milestone notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), `docs/M1_…` to `docs/M7_BONUS.md`
- Decisions: [docs/DECISION_LOG.md](docs/DECISION_LOG.md)
- Deployment and operations: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- Evaluation: [docs/M6_EVALUATION.md](docs/M6_EVALUATION.md) (historical M6 results) and [docs/M7_BONUS.md](docs/M7_BONUS.md) (newer samples)
- Contracts and security design: `research/R02_*`
