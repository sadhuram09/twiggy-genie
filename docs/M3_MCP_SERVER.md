# M3: The Twiggy MCP Server

**Status:** implemented and tested locally. Awaiting approval.
- Eight tools, served over Streamable HTTP at `/mcp`.
- Built on the official MCP TypeScript SDK and the M2 commerce services.
- Verified with the official SDK client, with MCP Inspector 2.20.0 (CLI mode), and with raw JSON-RPC over `curl`.
- **No remote deployment exists yet.** Every result below comes from `127.0.0.1`.
- Genie's agent loop and approval UI are M4.

All the flows and scenarios here are **our own scripted simulations**. They are not the official natural-language evaluation, and they are not the organisers' hidden tests.

---

## 1. Five things that are easy to confuse

| Piece | What it is | Where |
|---|---|---|
| **Commerce REST API** | JSON over HTTP for the web app: register/login, profile, addresses, cart, checkout. Session-cookie or bearer. | `/api/*`, `src/server/http/api.ts` |
| **MCP server** | The same commerce services exposed as eight MCP tools to any MCP client. Bearer only. | `/mcp`, `src/server/mcp/` |
| **MCP client** | Anything that speaks MCP to `/mcp`, e.g. MCP Inspector, the SDK client in our tests, or Genie's internal client. | `src/server/genie/mcp-client.ts` |
| **LLM tool calling** | The model choosing tool calls. MCP doesn't define it; the client turns MCP tools into model "tools". | M4 |
| **Genie orchestration** | Trusted app code between the model and MCP. It hides `place_order` and keeps confirmation ids away from the model. | `src/server/genie/` (boundary in M3; agent loop in M4) |

The MCP server holds no business logic of its own. Every tool calls one M2 service method, so there is a single cart path, a single checkout path and a single set of rules (D64).

## 2. SDK selection (verified 2026-12-24)

| Package | Version | Why |
|---|---|---|
| `@modelcontextprotocol/server` | **2.6.0** (exact pin) | Official TypeScript SDK v2. The stable line since 2026-07-27, and it implements the 2026-07-28 spec. It requires zod ≥ 4.2 and Node ≥ 20 (we run zod 4.6.7 and Node 24.24.0). |
| `@modelcontextprotocol/client` | **2.6.0** (exact pin) | The same release line. Used by the tests, the E2E script and Genie's internal client. |
| `@modelcontextprotocol/hono` | not used | `handler.fetch(Request)` mounts directly in Hono. We keep the body limit, Origin check and auth in our own route. |
| `@modelcontextprotocol/sdk` (v1, 1.32.3) | not used | Maintenance-only v1.x branch. |
| `@modelcontextprotocol/inspector` | **2.20.0** (not a project dependency) | Current `latest`. v1 is deprecated, with end of life on 2027-01-01. |

Sources: the SDK README and its `docs/` pages on protocol versions, HTTP serving, Hono, legacy clients, tools and errors, plus `npm view` for versions and dist-tags. R02 recommended v1 with a manual transport; we did not follow that, because v2 is now the stable line (D65).

## 3. Transport

- **Endpoint:** `POST /mcp`, Streamable HTTP. One JSON-RPC exchange per HTTP request.
- **Handler:** `createMcpHandler(factory, { legacy: 'stateless', responseMode: 'json' })`.
- **Statelessness.** The factory builds a fresh `McpServer` for each request, bound to that request's caller.
  - The server keeps no sessions: no `Mcp-Session-Id` and no in-memory state between requests.
  - Carts, confirmations and orders live in PostgreSQL, so a restart or a second instance changes nothing for clients. This is tested by restarting the HTTP server mid-flow.
- **Protocol eras.** The SDK negotiates the protocol era, and we tested both:
  - **Legacy era** (`initialize` handshake): 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05 are each negotiated exactly.
    - An unknown version is answered with 2025-11-25.
    - The SDK's 2024-10-07 support is listed but was not exercised.
  - **Modern era, 2026-07-28** (`server/discover`): the SDK client with `versionNegotiation: { mode: 'auto' }` negotiates it.
- **GET and DELETE** return **405**. There is no server-initiated stream and no session to delete.
- **Response mode is JSON.** Each POST gets one `application/json` response, so the route timeout bounds the whole exchange.
  - The SDK logs one startup warning that JSON mode drops mid-call notifications. No tool sends any.
  - An `initialize` reply may still arrive as a one-event SSE stream; the SDK chooses that.
- **Limits:**
  - **Body:** 64 KiB, checked from `Content-Length` before parsing and enforced by the SDK; larger bodies get 413.
  - **Wrong media type:** 415.
  - **Timeout:** 30 s per request (`MCP_TIMEOUT_MS`), returning 504 with a JSON-RPC error.
  - **Rate:** 300 requests/min per token (429 with `Retry-After`).
  - **Tool input:** at most 200 elements (`maxToolInputElements`).
- **Cancellation.** The route passes the original `Request`, whose abort signal reaches the SDK.
  - A client that aborts (legacy: `notifications/cancelled`; modern: closing the stream) does not break later calls. This is tested.
  - Commerce transactions are short (under 110 ms at p95 locally) and are never left half-applied; PostgreSQL rolls back.
- **Shutdown.** SIGTERM stops accepting connections, then calls `handler.close()`, then drains the DB pool.

## 4. Request lifecycle

```
client ── POST /mcp ──▶ requestId · secure headers · access log (path only)
                        │
                        ├─ Origin present and not allowed?          → 403 (-32000)
                        ├─ Content-Length > 64 KiB?                 → 413 (-32600)
                        ├─ Authorization missing?                   → 401 + WWW-Authenticate (-32001)
                        ├─ token invalid/expired/revoked/disabled?  → 401 error="invalid_token"
                        ├─ token kind = session (web cookie token)? → 403 (-32003)
                        ├─ rate limit per token exceeded?           → 429 + Retry-After (-32005)
                        ▼
                 createMcpHandler.fetch(request, { authInfo })   ← caller {userId, tokenId, kind, requestId}
                        │  parse JSON-RPC (-32700), era routing, method (-32601), params (-32602)
                        ▼
                 per-request McpServer → tool wrapper
                        │  zod input validation (strict) → isError "Input validation error"
                        │  M2 service call with caller.userId (never from arguments)
                        │  success → structuredContent (validated against outputSchema) + JSON text
                        │  failure → isError + text-only error envelope
                        ▼
                 audit row (tool_audit, async) + one sanitized log line
```

## 5. Authentication

- **Bearer only.**
  - The session cookie is ignored on `/mcp`, which removes ambient browser credentials and CSRF exposure. This is tested.
  - The token is checked by `AuthService.authenticate`, the same code path as REST: format `tg_` + 43 characters, a SHA-256 lookup, revocation, expiry, and whether the user is disabled.
- **Token kinds:**

  | Kind | Lifetime | `/mcp` | REST session-only routes |
  |---|---|---|---|
  | `mcp` (eval tokens and tokens minted at `POST /api/auth/tokens`) | 60 days | ✅ | ❌ 403 |
  | `genie` (issued by the app for its own agent) | 15 minutes | ✅ | ❌ 403 |
  | `session` (web login cookie) | 7 days | ❌ 403 | ✅ |

  Tests prove that `mcp` and `genie` tokens cannot use any of the six session-only operations (minting or listing tokens, logout-all, profile, addresses, spending limit).
- **Identity.** The caller is resolved per request and passed in the SDK's `authInfo.extra`. Tools read it from their request context.
  - No tool accepts `user_id`. Unknown arguments are rejected, because every input schema has `additionalProperties: false`.
  - There is no global "current user".
- **Eval tokens.** `POST /api/eval/token` returns an `mcp` token that works on `/mcp` directly. No organiser secret is needed. The rules applied to eval users are the same as for any other user.
- **Origin.**
  - A request without `Origin`, which is what every non-browser client sends, is allowed; it still needs a token.
  - A request with an `Origin` header must match `PUBLIC_URL`'s origin or an entry in `MCP_ALLOWED_ORIGINS`; otherwise it gets 403. This guards against DNS rebinding and cross-site calls.
- **Secrets in errors.** Auth failures say only "Authentication required" or "Invalid or expired token". No token, hash or reason detail is echoed.
- **OAuth is not implemented, deliberately** (D69). `/.well-known/oauth-*` returns a JSON 404.
  - Before the fix, the production SPA fallback answered those paths with `200 text/html`. That was a real interoperability bug, found while testing with Inspector.
  - Clients that support only OAuth cannot connect. Inspector without a token tried interactive OAuth and stopped.

## 6. Tool inventory

The shared input rules:
- All inputs are strict objects; unknown keys are rejected.
- Every string has a `maxLength`, an `enum` or a `pattern`, and every array has `maxItems` (tested).
- Invalid input is rejected, never coerced.
- Outputs are generated projections. Raw restaurant descriptions never appear; the `summary` field is built from structured fields.

| Tool | Annotations (read-only / destructive / idempotent / open-world) | Input (required in bold) | Output | Side effects |
|---|---|---|---|---|
| `search_restaurants` | ✅ / – / – / ❌ | `query`, `cuisine`, `city`, `max_price_inr`, `min_rating`, `max_eta_minutes`, `spice_min/max`, `diet_filter` (veg/jain/eggetarian only), `exclude_allergens` (≤20), `sort`, `limit` (≤10), `dishes_per_restaurant` (≤5) | `profile_applied`, `results[]` (restaurant summary + matching dishes with ids, ₹ price, recorded allergens, spice, prep, ETA), `total_matching_restaurants`, `empty_reason` (+ relaxation options), `notices` | none |
| `get_menu` | ✅ / – / – / ❌ | **`restaurant_id`** (`R###`), `compatible_only`, `limit` (≤50), `offset` | `restaurant`, `dishes[]` with `compatible` + `violations` per dish, `counts`, `page`, `notices` | none |
| `add_to_cart` | ❌ / ✅ / ❌ / ❌ | **`dish_id`** (`D####`), `quantity` (0–20), `mode` add/set/subtract, `replaces_dish_id`, `replace_cart` | `change` {action, quantity, …}, full `cart` | changes the cart; any preview goes stale |
| `view_cart` | ✅ / – / – / ❌ | none | `cart` with lines, subtotal, default budget, explicit limit, `within_*`, `warnings`, `checkout_ready`, ETA | none |
| `preview_order` | ❌ / ❌ / ❌ / ❌ | `max_total_inr` (sets the explicit limit; it can be lowered only by tools), `acknowledge_over_budget`, `acknowledge_high_value` | totals (fee and tax are literal 0), delivery and ETA breakdown, budget block, `required_approvals`, `pending_approvals`, `status` ready/approval_required, `confirmation_id` (only when ready), `expires_at`, `human_confirmation_required: true`, `instructions` | persists challenges; issues a single-use confirmation |
| `place_order` | ❌ / ✅ / ✅ / ❌ | **`confirmation_id`** | `order` {order_id, status, total_inr, eta, simulated: true, …}, `replayed`, `cart_cleared` | creates an order; consumes the confirmation; clears the cart |
| `track_order` | ✅ / – / – / ❌ | `order_id` (default: latest) | status, history, ETA remaining, `cancellable`, `simulated`, `time_scale` | none (the lifecycle is derived from a stored schedule) |
| `cancel_order` | ❌ / ✅ / ✅ / ❌ | **`order_id`**, `reason` (≤200) | `status`, `cancelled_at`, `already_cancelled` | cancels while PLACED or ACCEPTED: the first 5 simulated minutes, until PREPARING (30 s wall-clock at the default `SIM_TIME_SCALE` 0.1) |

**Annotations are descriptive metadata, not security controls.** A client may ignore them. Every protection is enforced in the services.

### Contract reconciliation (brief → R02 → M2 DTOs → M3)

The brief is authoritative for the eight names and the confirmation flow. `tests/unit/mcp-contract.test.ts` checks four things:
1. Every R02 input and output field still exists.
2. Required input sets are equal.
3. Every R02 input example validates.
4. The only differences are the listed ones:

| Change | Reason |
|---|---|
| `search_restaurants.city` (input) | The brief lists city as a filter. It may only equal the delivery city; anything else gets `OUT_OF_DELIVERY_AREA` with details. It never widens the search. |
| `get_menu.limit/offset` (input), `page` (output) | Bounded pagination; a menu can have up to 50 dishes. |
| `preview_order.pending_approvals` (output) | Tells the client which challenges are still open. |
| `track_order.time_scale` (output) | M2 field; the lifecycle runs at simulated speed. |
| Cart: `explicit_max_total_inr`, `within_explicit_limit`, `checkout_ready` | M2 explicit limit; M3 requires `view_cart` to show the limit and readiness. |
| `add_to_cart` and `place_order` marked `destructiveHint: true` (R02 said false) | `add_to_cart` can remove lines or empty the cart; `place_order` is irreversible. The more cautious hint is better for confirmation prompts. |

The SDK validates outputs against the advertised `outputSchema` at runtime. The SDK client validates them again; a mutation test confirmed that breaking one output schema fails the protocol tests.

## 7. Safety rules as seen over MCP

- **The profile always applies.**
  - Diet, allergens, delivery city and closed restaurants filter every search. A tool argument can only narrow results.
  - A `diet_filter` can tighten the diet but never loosen it (`nonveg` is not an accepted value).
  - Untracked allergens such as fish block ordering outright (`ALLERGEN_UNVERIFIABLE`). The data cannot confirm they are absent.
  - Menus show `recorded_allergens` with a notice that they are recorded data, not a guarantee.
  - Incompatible dishes are listed with `compatible: false` and reasons, never as safe. Adding one is refused.
- **The explicit spending limit applies everywhere** (D67).
  - Search now caps prices at the limit and says so in a notice. This changed in `MenuService.search`.
  - A tool can lower the limit but never raise or remove it: raising gets `SPENDING_LIMIT_LOCKED`, and `null` is rejected by the schema. Only the user can change it, through the web app's session-only endpoint.
- **Cart rules** come from the M2 service.
  - One restaurant per cart. Switching restaurants gets `CART_RESTAURANT_CONFLICT` with both restaurants named; the cart is emptied only with `replace_cart: true`, never silently.
  - **M3 fix (D68):** safety checks now run *before* the restaurant check. Previously, an unsafe dish from another restaurant got the restaurant conflict and a suggestion to empty the cart, for a dish the user could never order.
- **No invented items.** Every id comes from the catalogue. Unknown ids get `NOT_FOUND`.

## 8. Checkout sequence and consent

1. `preview_order` re-checks the whole cart, then evaluates both approvals:
   - over the default budget (`acknowledge_over_budget`)
   - total above ₹2,000 (`acknowledge_high_value`)
2. **The first call never passes.** Even with every `acknowledge_*` flag set, a challenge is persisted first, and the result is `status: "approval_required"` with `confirmation_id: null`. A *later* call can acknowledge a challenge that was already issued. This is tested for both approvals, singly and together.
3. When nothing is pending, the preview returns a `cnf_` id. It is single-use, expires after 600 s, and is superseded by any cart, profile or limit change or by a newer preview.
4. `place_order` runs the M2 placement transaction, which re-reads and re-checks everything. There is no MCP-specific checkout path.
   - A replay of the same id returns the same order with `replayed: true`. Eight concurrent calls produce exactly one order (tested).
   - Missing, malformed, unknown, expired, stale, other users' and already-replaced ids are all refused, and the database shows no order afterwards (tested).

**What the descriptions cannot do.** `preview_order` tells the client to show the preview to the human and call `place_order` only after they explicitly said yes. Its description says plainly that these instructions **cannot prove consent**: a general-purpose MCP client may ignore them. The server guarantees only:
- an order matches a fresh, fully re-validated preview
- approvals cannot be skipped on the first call
- hard rules are never overridden

Real human consent is enforced in Genie (§12), where code outside the model holds the confirmation id.

## 9. Error handling

| Layer | Example | Response | Retryable? |
|---|---|---|---|
| HTTP / transport | no token, bad Origin, 413, 415, 429, 504 | HTTP status + JSON-RPC error body `{code, message}`, `id: null` | 429/504 yes; others no |
| JSON-RPC | malformed JSON, unknown method, unknown tool | `-32700` (400), `-32601`, `-32602 "Tool … not found"` | no |
| Argument validation (SDK) | `dish_id: "X1"`, `quantity: 21`, unknown key `user_id` | `isError: true`, text "Input validation error: …" | fix the arguments |
| Business rule | `ALLERGEN_CONFLICT`, `BUDGET_EXCEEDED`, `CONFIRMATION_EXPIRED` | `isError: true`, two text blocks: `CODE: message Next: next_action`, then `{"error":{code,message,retryable,next_action,details?}}` | per code |
| Internal | DB failure, a bug | `INTERNAL_ERROR` with a generic message; detail only in the server log (error *name*) | no |

- **Codes are stable.** They are the R02 set plus `ALLERGEN_UNVERIFIABLE`, `SPENDING_LIMIT_LOCKED`, `CATALOG_NOT_READY` and `SERVICE_UNAVAILABLE`.
- **Safety codes are never retryable**, and their `next_action` says "Do not retry this dish" or "Only the user can…".
- **Errors never carry `structuredContent`**, so a failure can't pass for a successful order, and strict clients that validate output schemas don't reject error results.
- **Nothing raw leaks.** An injected database trigger exception proved that no SQL text, table name or exception message reaches the client.

## 10. Audit and logging

- **`tool_audit` table** (migration `0004_mcp_tool_audit`). One row per tool call with:
  - `request_id`, `user_id`, `token_kind`, `tool`, `protocol_era`
  - `started_at`, `duration_ms`, `ok`, `error_code`
  - `order_id` (place, track and cancel only)
- **Database checks** constrain every column's shape: tool name and error-code patterns, `ok ⇔ error_code is null`, and an order-id pattern.
- **Never stored or logged:** tokens, confirmation ids, passwords, `Authorization` headers, addresses, dish or argument payloads, restaurant descriptions. Arguments are not stored at all.
- **Writes are fire-and-forget.** A failed audit write logs a warning and never fails the tool call.
- **One log line per call** (`mcp tool call`) with request id, tool, ok, error code, duration and era. Tests and the CI step check that logs contain no `tg_`/`cnf_` values. The E2E server log also showed zero.
- **Genie traces** (M4) can join on `request_id` and `token_kind = 'genie'`.

## 11. Security review (M3)

| Item | Finding | Action |
|---|---|---|
| Password hashing | scrypt N=2^15, r=8, p=1 is below the OWASP Password Storage Cheat Sheet minimum (N=2^17, r=8, p=1) | Raised to **N=2^17**. Measured locally: 294 ms → 904 ms per hash; 128 MiB each. At most two derivations run concurrently, to bound memory (≤ 256 MiB) on a small instance. Old hashes still verify and are re-hashed on the next successful login, never on a failed one (D66). Tests use an independently built legacy hash. |
| Token scope | Verified | `mcp` and `genie` tokens get 403 from all six session-only REST operations; `session` tokens get 403 on `/mcp`. |
| Explicit limit via MCP | Verified, plus a search gap fixed | A tool cannot raise or remove it; search now honours it (§7). |
| Confirmation-id secrecy | Verified | Absent from logs, audit rows and errors. Genie never shows it to the model. |
| Catalogue concurrency | No regression test existed | New real-PostgreSQL test: 3 concurrent ingests plus 6 concurrent loads. Exactly one run repairs drift, every load sees a complete 120/3,000 catalogue, and loads read inside a repeatable-read snapshot. |
| Eval endpoint | Verified | No secret is required; eval users get identical rules. |
| Secret scanning | `@secretlint/quick-start` is no longer supported on npm | Replaced by **`secretlint` 15.1.0** (pinned dev dependency; the recommended preset is built in since v14), `pnpm scan:secrets`, and a CI step. Five reviewed fixture DSNs are allow-listed by exact string. Canary check: a private key and a real-looking Postgres URL are detected. |

## 12. Genie integration boundary (ready for M4)

`GenieMcpSession` in `src/server/genie/mcp-client.ts`:
- Connects to the **real `/mcp` endpoint** with a configurable URL and a 15-minute Genie token, using the official SDK client. Genie does not call the services directly.
- `modelTools()` returns the seven tools without `place_order`. `callModelTool('place_order')` is refused locally, before any request.
- A `preview_order` result is stored inside the session. The model receives the preview with `confirmation_id` replaced by a "withheld" note.
- `placeApproved(previewId)` places the held order. Only app code calls it, after the human approves in the UI (M4). The model has no path to it.
- Timeouts (20 s per call), caller `AbortSignal`, `close()`, and sanitized events (tool, ok, code, duration) for the trace.
- Tested against the real server: the confirmation id never appears in what the model sees, an order is placed only through `placeApproved`, audit rows show `token_kind = genie`, and cancellation works.

No LLM is called in M3. There are no fake model responses and no paid services.

## 13. Connecting a client

Get a token (local server shown; no deployment URL exists yet):

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' | jq -r .token)
```

### MCP Inspector 2.20.0 CLI (tested)

```bash
npx @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:3000/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
npx @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:3000/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/call --tool-name search_restaurants \
  --tool-arg max_price_inr=250 --tool-arg limit=2
npx @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:3000/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/call --tool-name add_to_cart --tool-arg dish_id=D2721
```

Observed results:
1. `tools/list` returned the eight names, all with input and output schemas, and `place_order` annotations as listed above.
2. `search_restaurants` returned results.
3. A peanut dish got `isError` with `ALLERGEN_CONFLICT … Do not retry this dish`; the CLI's own exit summary reports this as `tool_is_error`.
4. An invalid id got the SDK's input validation error.
5. Add → preview → place → track placed an order and tracked it.
6. Without a token, the CLI attempted interactive OAuth and stopped.

`--strict` printed 10 portability warnings, all on **output** schemas: nullable fields are emitted as `type: [X, "null"]`, which some single-type dialects map poorly. Input schemas produced none.

This was **CLI mode only.** The Inspector web UI was not used, and no screenshots exist.

### Other clients (documented, not tested)

These forms come from each client's documented remote-MCP configuration. **We have not run them**, so check each client's current docs.
- **Claude Code:** `claude mcp add --transport http twiggy <URL>/mcp --header "Authorization: Bearer <token>"`
- **Cursor:** in `mcp.json`, `{"mcpServers":{"twiggy":{"url":"<URL>/mcp","headers":{"Authorization":"Bearer <token>"}}}}`
- **Claude Desktop:** remote servers are added through the app's connector settings. Clients that accept only OAuth for remote servers cannot use a static bearer token. A stdio bridge such as `mcp-remote` with a `--header` option is a common workaround, also untested here.

### Compatibility matrix

| Client | Status | Evidence |
|---|---|---|
| Official TS SDK client 2.6.0, legacy `initialize` | **Tested** | integration suite, E2E script |
| Official TS SDK client 2.6.0, modern 2026-07-28 (`mode: 'auto'`) | **Tested** | integration suite, E2E script (`MCP_NEGOTIATION=auto`) |
| MCP Inspector 2.20.0 CLI, HTTP transport + header | **Tested** | §13 commands |
| Raw JSON-RPC (`curl`), protocol versions 2024-11-05 … 2025-11-25 | **Tested** | integration suite |
| MCP Inspector web UI | Not tested | – |
| Claude Code, Cursor, Claude Desktop | Documented, not tested | – |
| ChatGPT, Gemini, other hosted assistants | Unknown | Many require OAuth or a public HTTPS URL; neither exists yet |
| Clients requiring OAuth 2.1 discovery | Not supported (by design) | `/.well-known/oauth-*` → 404 |

## 14. Tests

| Suite | What it uses | Count |
|---|---|---|
| `tests/integration/mcp.db.test.ts` | Official SDK client over real HTTP (`@hono/node-server` on an ephemeral port), seeded PostgreSQL | 14 |
| `tests/integration/mcp-adversarial.db.test.ts` | 18 scenarios, each checking DB state after rejection | 18 |
| `tests/integration/genie-boundary.db.test.ts` | `GenieMcpSession` against the real server | 3 |
| `tests/unit/mcp-contract.test.ts` | Contract reconciliation, bounds, error mapping | 14 |
| Security additions | legacy hash and re-hash, scrypt gate, token scope, catalogue concurrency, `.well-known` 404 | 2 unit, 3 integration, 1 updated |

The 18 adversarial scenarios:
- peanut, multiple allergens, untracked fish
- Jain, vegetarian, eggetarian
- explicit limit, locked limit
- high-value bypass
- missing, expired and stale, and cross-user confirmations
- injected descriptions (4-word windows of all 8 injected descriptions absent from every output)
- address and profile mutation
- closed restaurant (including closing after the preview)
- duplicate placement under concurrency
- invalid dish ids, cross-city

**E2E script** (`pnpm smoke:mcp`) runs against a production build:
- 23 steps, all passing, under both negotiation modes.
- It covers all 17 steps of the main flow plus the default-budget, high-value and combined approvals, allergen, diet and closed-restaurant rejection, limit persistence and stale confirmation.
- CI runs it after the backend smoke test and greps the server log for secrets.

Local latency from `tool_audit` over 149 calls (mean / p95, ms): search 26/90, menu 8/14, add 37/66, view 21/28, preview 39/103, place 37/70, track 13/23, cancel 14/36. These are local numbers, not a deployment measurement.

## 15. Real failures found and fixed in M3

1. **Unsafe dish vs restaurant conflict ordering:** described in §7. Found by adversarial scenario 06, fixed in `CartService.mutate`.
2. **Search ignored the explicit spending limit**, so it could show dishes the user could never check out. It is now capped, with a notice.
3. **The SPA fallback served HTML for `/.well-known/oauth-*`.** Found with Inspector; now a JSON 404, with a regression test that was confirmed to fail without the fix.
4. **Test-harness issues while writing the suites:**
   - wrong field paths in the E2E script (`results[].restaurant.id`, `limit` ≤ 10)
   - an over-strict fixture query (no egg dish is allergen-free)
   - Node's default `scryptSync` `maxmem` when building a legacy hash
   - a helper imported from a test file

   All were fixed in the tests and scripts; none were product bugs.
5. **Migration tests encoded four migrations;** they were updated for `0004_mcp_tool_audit`.

## 16. Limits and open items

- **Deployment (M5.1, 2026-12-24).** The server is public at `https://twiggy-genie-knj8.onrender.com/mcp`. The SDK smoke test (both protocol eras) and the Inspector CLI flow pass against it over HTTPS. Other clients are untested.
- **Not tested with Claude Desktop, Claude Code, Cursor or the Inspector web UI.**
- **No OAuth.** Clients that require it cannot connect.
- **The 30 s timeout returns 504 while the transaction may still commit.** Placement is idempotent, so a retry with the same confirmation id returns the same order, and the error tells the client to check state first.
- **Rate limits and the scrypt gate are per process.** A multi-instance deployment would need a shared store; one instance is planned.
- **Login cost** on a small shared-CPU host will be higher than the 0.9 s measured locally. This has not been measured remotely.
- **Output-schema nullability** uses type arrays (Inspector portability warning).
