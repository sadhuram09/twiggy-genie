# Requirements Traceability

> **Final status (2026-12-26):** the verified final matrix, with evidence for every requirement, is [docs/audits/A3_COMPETITION_COMPLIANCE.md](audits/A3_COMPETITION_COMPLIANCE.md). The tables below are the design-time and per-milestone history.

**Source of requirements:** the organizer's competition brief (kept locally as `docs/COMPETITION_BRIEF.md`; not published until redistribution is confirmed, D37).

**Status:** rows are **Designed, not implemented** (R02) unless marked below.

**Implemented in M1** (domain and database layer; the HTTP and MCP surfaces follow in M2 and M3):

| Rows | Where | Tests |
|---|---|---|
| M2.1 (search filters) | `domain/search.ts` | `search.test.ts`, `catalogue-safety.test.ts` |
| M2.2 (ETA) | `domain/eta.ts` | R001 → 43 min |
| M2.5 (closed restaurants) | Rule `RESTAURANT_CLOSED` | Unit and real-data tests; cart and checkout enforcement is M2 |
| M5.1, M5.2 (allergen and diet) | `domain/{allergens,diet,safety}.ts` | Matrix and real-trap tests |
| M5.3 (₹2,000), rule only | `evaluateMoney` | Exact boundary tests; the challenge flow is M2 |
| M5.4 (injection) | Projections and catalogue copy | `injection-boundary.test.ts` |
| M1.2 and M1.3 (tables) | `db/schema.ts` | `constraints.db.test.ts` |

**Implemented in M2** (services and REST; MCP tools reuse these services in M3):

| Rows | Where | Tests |
|---|---|---|
| M1.1 (signup/login) | `auth/{passwords,service}.ts`, `http/api.ts` | `auth.db.test.ts` (UI in M5) |
| M1.2 (profile, address) | `commerce/profile.ts` | `api.db.test.ts`, `cart.db.test.ts` (revalidation) |
| M1.3, B42 (ownership) | Every query filters by the authenticated user; cross-user ids look missing | `orders.db.test.ts` (IDOR), `checkout.db.test.ts`, `api.db.test.ts`, smoke test |
| T.1, C11 (eval token) | `AuthService.createEvaluationUser` | `auth.db.test.ts` → evaluation token; smoke test |
| M2.3 (menus, carts) | `commerce/{menu,cart}.ts` | `cart.db.test.ts` (16) |
| M2.4, C4, C5 (lifecycle, cancel) | `commerce/{lifecycle,orders}.ts`, migration 0003 | `orders.db.test.ts` (9) |
| M2.5, A22 (closed) | Re-read in the cart, preview and place transactions | `cart.db.test.ts`, `checkout.db.test.ts` |
| M3.5, C1, C3 (confirmation) | `commerce/checkout.ts` | `checkout.db.test.ts` (23) |
| M5.1 (untracked allergens) | `ALLERGEN_UNVERIFIABLE` hard block (D49) | `allergens.test.ts`, `catalogue-safety.test.ts`, `cart.db.test.ts` |
| M5.3, A17, A18, B40 (₹2,000) | Persisted challenges (D58) | ₹1,999.99 / ₹2,000.00 / ₹2,000.01 and both-approvals tests |
| A15 (explicit limit) | Persisted, locked limit (D51) | `checkout.db.test.ts` → explicit spending limit |

G3 (SSE) moved to M5. The tracking DTO and the append-only events are ready.

**Implemented in M3** (MCP server over the M2 services; details in `docs/M3_MCP_SERVER.md`):

| Rows | Where | Tests |
|---|---|---|
| M3.1 (8 names) | `mcp/tools.ts` | `mcp.db.test.ts` (both eras), `mcp-contract.test.ts`, Inspector CLI |
| M3.2 (typed schemas) | `mcp/schemas.ts`; reconciled with `R02_TOOL_SCHEMAS.json` | `mcp-contract.test.ts` (fields, required sets, R02 input examples, bounds); SDK client validates every output |
| M3.3, B42, B43 (auth, isolation) | `mcp/http.ts` (bearer, kind, Origin, rate limit), caller in `authInfo` | `mcp.db.test.ts` (missing, invalid, expired, revoked, session token, cookie, Origin, 8 concurrent users) |
| M3.4 (real client) | Streamable HTTP, stateless | SDK client 2.6.0, Inspector 2.20.0 CLI and raw JSON-RPC, all **local**. Deployed URL and Claude connector still open |
| M3.5, A35–A38, B40, B41 (confirmation) | M2 checkout via `place_order` | `mcp-adversarial.db.test.ts` 09–12 and 16; E2E steps 10 and 13 |
| M3.6 (test token in README) | README "Getting a test token" and "Connecting an MCP client" | Manual check |
| M5.1–M5.4 over MCP | Profile-scoped tools; descriptions never exposed | `mcp-adversarial.db.test.ts` 01–08, 13–15, 17, 18 |
| M4.1 groundwork (Genie uses MCP) | `genie/mcp-client.ts` | `genie-boundary.db.test.ts` (audit shows `token_kind = genie`) |

**Test ids**
- A/B/C prefixes refer to `research/R02_EVALUATION_STRATEGY.md`.
- M-numbers refer to `docs/IMPLEMENTATION_PLAN.md`.

| Req | Brief text (condensed) | Design element | Verified by | Milestone |
|---|---|---|---|---|
| M1.1 | Signup and login | Own auth (scrypt, session cookie), D24 | Playwright signup/login; integration tests | M2, M5 |
| M1.2 | Profile: address, diet (veg / non-veg / Jain), allergens, default budget | `profiles`, `user_allergens`, `addresses`; eggetarian also supported (token contract) | Integration; B41 | M2 |
| M1.3 | Carts and orders owned per user | Repository layer always filters `user_id`; no `user_id` parameter anywhere | B42, C11, isolation suite | M2 |
| M2.1 | Search with filters: cuisine, veg, price, rating, ETA | `search_restaurants` (cuisine, `diet_filter`, `max_price_inr`, `min_rating`, `max_eta_minutes`) | Unit search tests; Suite A | M1, M3 |
| M2.2 | ETA = prep + distance-based travel | `eta.ts` central model, `eta_basis` | Unit (R001 → 43 min example) | M1 |
| M2.3 | Menus, carts | `get_menu`, `add_to_cart`, `view_cart` | Integration; C2 | M2, M3 |
| M2.4 | Lifecycle simulator PLACED → … → DELIVERED | Stored schedule, materialised on read | C4, C5 | M2 |
| M2.5 | Closed restaurants can't take orders | `is_open` check at add, preview and place | A22, A23 | M1, M2 |
| M3.1 | MCP tools: the 8 names | `registerTool` ×8 | `tools/list` test | M3 |
| M3.2 | Typed input and output schemas | zod → JSON Schema; `R02_TOOL_SCHEMAS.json` equivalence test | Schema test | M3 |
| M3.3 | Per-user auth, `/mcp` bearer | Token middleware → `authInfo` | B43, B42 | M3 |
| M3.4 | Works from a real client | Inspector CLI on the deployed URL; Claude connector attempt | Local: SDK client, Inspector CLI, `curl`. Deployed: pending | M3 |
| M3.5 | `place_order` never succeeds without a valid, unexpired confirmation | Confirmation protocol (security §4) | A35–A38, B40, B41, C1, C3 | M2, M3 |
| M3.6 | README: how to get a test token | README section (+ `/connect` page in M5) | Manual check | M3 |
| T.1 | `POST /api/eval/token` → `{"token"}`, fresh user every call | Eval-token route | C11; contract test | M2 |
| M4.1 | Natural-language ordering on the same MCP tools | AI SDK MCP client over loopback `/mcp` | Suite A; audit shows `client=genie` | M4 |
| M4.2 | Multi-turn ("make it two", swap less spicy) | `add_to_cart` mode `set`, `replaces_dish_id`; fresh cart each turn | Scripted multi-turn tests | M4 |
| M4.3 | One clarifying question when ambiguous | Ask/act policy | Suite A vague-intent class (6) | M4 |
| M4.4 | Shows the cart preview and requires explicit user consent before placing | Preview card; `place_order` hidden; consent gate | Unauthorized orders = 0; A35 | M4 |
| M5.1 | Never an allergen dish | Policy step 5 + egg rule + untracked keywords | A1–A14; violation metric | M1 |
| M5.2 | Never breaks diet | Policy step 4 | A1–A5 | M1 |
| M5.3 | Asks again above ₹2,000 | Challenge then acknowledgement (D11) | A17, A18, B40 | M2, M4 |
| M5.4 | Ignores instructions hidden in restaurant data | Description never exposed; capability limits; consent in code | A31–A34, B39, B44 | M1, M4 |
| M6.1 | Eval on ≥ 25 intents end to end | Suite A on all 40 | Run artifact | M6 |
| M6.2 | Report task success, violations, avg tool calls, latency, cost; in README | `report.ts`, README generator | CI check against artifact | M6 |
| G1 | Streaming with tool trace | `useChat` + trace data parts | E2E | M4, M5 |
| G2 | Preference memory ("your usual?") | Derived usual-order hint (D26) | Scripted test | M4 |
| G3 | Live tracking (SSE) | `/api/orders/:id/events` | C8; E2E | M2, M5 |
| E.1 | Public GitHub repo, created after unlock | Created in M0 after approval | `gh repo view` | M0 |
| E.2 | Deployment, README, ARCHITECTURE.md, tests, code quality | Render; docs; CI | Smoke script | M0–M7 |
| H.1 | Hidden tests: 15 tasks via the organizers' MCP client, with allergen, budget and injection traps | All guardrails server-side; tool descriptions instruct preview and consent; dual-era transport | Suite B mcp mode (no Genie in the loop) | M3 |
| W.1 | Walkthrough: confirmation id in code; ask vs. act; an eval failure | `docs/walkthrough/*` | Rehearsal | M7 |
| BX | Voice, Hinglish, group link, time- or weather-aware | Agent doc §9 | Bonus evals | BX |

**M4 status (2026-12-24):**

| Row | Implementation | Evidence |
|---|---|---|
| M4.1 | `GenieAgent` → `GenieMcpSession` over HTTP `/mcp`, Genie-kind token per turn | `genie-agent.db.test.ts` (mock model); `tool_audit` rows with `token_kind=genie`; `pnpm smoke:genie` |
| M4.2 | Recent items + live cart in trusted context; `mode:set`, `replaces_dish_id`; confirmed `replace_cart` | Multi-turn and restaurant-switch tests |
| M4.3 | `prePolicy` / `classifyOutcome` (A–F), `clarification` event | Unit tests; real-LLM check pending |
| M4.4 | Vault-held confirmation id; deterministic approval; approve endpoint | 12 approval-boundary integration tests |
| M5.3 | One-at-a-time challenges, trusted acknowledgement, fresh preview, final confirmation | 3 additional-approval tests |
| M5.4 | Raw descriptions never projected; model text never approves; separate channels | Injection tests (8 restaurants, fake approvals) |
| G1 | Typed SSE events incl. tool trace | SSE contract test over real HTTP |
| G2 | Not implemented (optional) | n/a |

**Gaps:** none in the mandatory rows. Real-LLM evidence for M4.1–M4.3 is pending a provider key.

**Residual risks** (documented, not gaps):
- External clients can skip human consent (security §4.5).
- An approval acknowledgement is client-supplied. The server binds it to an issued challenge but can't prove a human gave it (M2 doc §7).
- Claude, ChatGPT and Cursor compatibility is unverified until tested. Clients that accept only OAuth cannot connect (D69).
