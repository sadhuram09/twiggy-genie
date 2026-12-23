# R02: MCP Protocol Findings and Tool Contracts

**Status:** design only; nothing here is implemented yet.

**Companion files**
- Machine-readable schemas: `R02_TOOL_SCHEMAS.json` (35 schemas validated against the JSON Schema 2020-12 metaschema; 12 examples validated).
- Sources: `sources/R02_SOURCES.md` (all accessed 2026-12-23).

**Labels used below**
- **[Verified]**: read in official documentation.
- **[Mandated]**: required by the organizer's competition brief (kept locally, not published; D37).
- **[Proposed]**: our design choice.

---

## 1. MCP protocol: what changed and what it means for us

### 1.1 Two protocol "eras" exist [Verified]

**Current revision: `2026-07-28` ("modern")**
- No `initialize` handshake.
- No protocol sessions and no `Mcp-Session-Id`.
- No GET stream.
- Every request carries `_meta` with protocol version, client info and capabilities.
- Over HTTP, each request also needs `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call`, `Mcp-Name` headers. These must match the body; a mismatch gets 400 with error `-32020`.
- An unsupported version gets 400 with `UnsupportedProtocolVersionError` (`-32022`, listing supported versions).
- Servers **must** implement `server/discover`.

**`2025-11-25` and earlier ("legacy")**
- `initialize` handshake.
- Optional `Mcp-Session-Id`, GET SSE stream and resumable streams.

**Dual-era servers are allowed.** A request with modern `_meta` is served statelessly; an `initialize` request gets legacy semantics.

**Why we must be dual-era:** we can't control which revision the graders' client, Claude, Cursor or older Inspector builds speak. Rejecting legacy clients risks failing the hidden tests outright.

### 1.2 Streamable HTTP rules we must honour [Verified]

- **Single endpoint:** POST only. Each request is answered with `application/json` or a request-scoped `text/event-stream`. Accepted notifications get `202`.
- **No sessions:** GET and DELETE get `405`, and `Mcp-Session-Id` is ignored. This is also the default for the SDK's legacy-stateless mode.
- **Origin check:** an `Origin` header that is present but invalid **must** get 403.
- **Auth on every request:** `Authorization: Bearer` is required on every HTTP request, and the token must never appear in the query string.
- **Rate limiting:** the tools page says servers **must** rate-limit tool invocations, validate all inputs and sanitize outputs.

### 1.3 Tools [Verified]

- **Definition fields:** `name`, `title`, `description`, `inputSchema` (JSON Schema, 2020-12 by default), optional `outputSchema` and `annotations`.
- **Output schema:** if one is declared, the server **must** return `structuredContent` conforming to it. It **should** also return the same JSON as a text block, for older clients.
- **Two error channels:**
  - *Protocol errors* (unknown tool, malformed request) are JSON-RPC errors, e.g. `-32602`.
  - *Tool execution errors* (validation, business rules) are results with `isError: true`, so the model can correct itself. All our domain errors use this channel.
- **Annotations are untrusted hints for clients.** Never rely on them for safety.
- **State lives in the server, keyed by identity.** With no protocol session, the spec's guidance is to keep cross-call state in the server. We key everything by the **user from the bearer token** and never by connection.
- **Human in the loop** is a "SHOULD" for *clients* only. A server cannot enforce it, which is why confirmation must also live in our code (section 4 of `R02_SECURITY_AND_CONFIRMATION.md`).

### 1.4 Authorization [Verified]

- Authorization is **optional** in MCP.
- The OAuth 2.1 profile (RFC 9728 protected-resource metadata, RFC 8707 audience, PKCE, Client ID Metadata Documents preferred over DCR) applies *if* you implement MCP authorization.
- The brief mandates a **per-user bearer token from `POST /api/eval/token`**. That is a first-party, opaque API key, not OAuth.

**[Proposed]** For deadline and test safety, ship static per-user bearer tokens only:
- Missing or invalid token: `401` with `WWW-Authenticate: Bearer realm="twiggy-mcp"`.
- No protected-resource metadata, because we don't operate an authorization server.
- OAuth is listed as a post-deadline extension, not a requirement.

### 1.5 Real-client compatibility

| Client | Evidence | Status |
|---|---|---|
| MCP Inspector `@modelcontextprotocol/inspector` 2.20.0 | Docs: web, CLI and TUI; remote via `--server-url … --transport http`; negotiates legacy and modern eras. Needs **Node ≥ 22.23.4** (this machine has 22.23.1). | Primary verification client. Must be **tested**, not assumed. |
| Claude (claude.ai / Desktop custom connectors) | Help centre: sign-in options OAuth, **API key ("Send as: Authorization: Bearer")** or none. HTTPS port 443 only. Connections come from Anthropic's cloud. Free plan limited to 1 custom connector. | Plausible with our design. **Unverified until tried.** |
| Vercel AI SDK `@ai-sdk/mcp` 2.0.121 | Docs: `createMCPClient({transport:{type:'http', url, headers}})`; supports legacy and `2026-07-28`. | Genie's client. Verified by our own integration tests. |
| Cursor | The docs URL redirected to a different domain (not followed). | **Unknown.** Not claimed. |
| ChatGPT | OpenAI page describes adding a custom MCP server (public HTTPS, Streamable HTTP) but does not name the auth methods. | **Unknown** for static bearer. Not claimed. |
| Gemini | Not researched. | Not claimed. |

**What we will claim:** "Verified with MCP Inspector (CLI and web) and our own AI SDK client; Claude custom connector tested on <date>, if it was."

---

## 2. SDK and transport configuration [Proposed, based on verified docs]

| Item | Choice |
|---|---|
| SDK | `@modelcontextprotocol/server` **2.6.0** (the v2 stable line, implements 2026-07-28) and `@modelcontextprotocol/hono` **2.0.2** |
| Entry point | `createMcpHandler(buildServer)` with default `legacy: 'stateless'`: modern requests stateless, legacy `initialize` served by a fresh instance per request |
| Response mode | `responseMode: 'json'`. No mid-call notifications are needed, and plain JSON is the most proxy-friendly. |
| Auth | Our own Hono middleware: Bearer → sha256 → `auth_tokens` lookup → `authInfo` → `handler.fetch(request, { authInfo })`. Tools read `ctx.http.authInfo`. Without `authInfo` a tool returns a protocol error; it is never anonymous. |
| Origin | Allow-list: own origin, or no Origin header (server-to-server and CLI). Anything else gets 403. |
| Host validation | Adapter default on localhost. Production host is set explicitly. |
| Rate limit | In-memory token bucket per token, 120 calls/min. Single instance; noted as a scaling limit. |
| Tool order | Fixed order, so `tools/list` output is deterministic, as the spec recommends. |

**Rejected options**
- **v1 `@modelcontextprotocol/sdk` 1.32.3:** legacy-only line; in maintenance after v2 shipped 2026-07-27.
- **Python `mcp` 2.4.1 (FastAPI):** viable, but Genie, the AI SDK and the UI are TypeScript. One language reduces the deadline risk. See `R02_STACK_AND_PROVIDER_RESEARCH.md`.

**Must verify in milestone M3**
1. Does v2 validate `structuredContent` on `isError` results? Our error results omit `structuredContent`, which should be safe either way.
2. Run the exact Inspector CLI commands from section 6 against both eras.
3. `GET /mcp` returns 405.

---

## 3. Contract conventions [Proposed unless marked Mandated]

- **Ids:** original dataset ids are kept unchanged (`R001`, `D0001`) [Mandated]. Orders are `ord_…` and confirmations `cnf_…`, both random and opaque.
- **Identity:** always the bearer token's user. No tool accepts `user_id`, address, price, total or diet. The profile **can't be changed through MCP**; that is only possible in the web UI with a session cookie.
- **Money:** whole-rupee `*_inr` integers at the boundary; integer paise in the database. Fees and taxes are `0` and shown explicitly.
- **Results:** `structuredContent` plus the same JSON in one text block. Errors: `isError: true` with a `ToolError` JSON `{error:{code,message,retryable,details,suggested_next_step}}`. All 16 error codes are listed in the schema file.
- **Ownership:** another user's order or confirmation returns `NOT_FOUND` / `CONFIRMATION_NOT_FOUND`, never "forbidden". This avoids confirming the id exists.
- **Untrusted text:** raw restaurant `description` is never returned. Its place is taken by `summary`, generated from cuisine, city and rating. Dish and restaurant names are data inside JSON fields only.
- **Safety wording:** `recorded_allergens` reports the dataset; `advisories` carries supplementary flags. Nothing says "safe" or "allergen-free".

---

## 4. Endpoint and tool contracts

Full schemas are in `R02_TOOL_SCHEMAS.json`. These cards summarise intent, validation and side effects.

### `POST /api/eval/token` [Mandated shape]

| | |
|---|---|
| Request | `{"diet":"veg"\|"jain"\|"eggetarian"\|"nonveg","allergens":[…],"city":"…","budget":500}`. Aliases are normalised (`non-veg` → `nonveg`, `Bangalore` → `Bengaluru`). |
| Response | `201 {"token":"tg_…"}`, exactly the mandated key. |
| Side effects | Creates a **fresh** `users` row (`is_eval=true`, no password), a profile, normalised allergens (unknown ones kept as *unverified*), and one `auth_tokens` row of kind `mcp` (hash only, 60-day expiry). |
| Validation | `diet` and `city` required; city must be one of the 6 (case-insensitive). `budget` is an integer from 1 to 100000, or absent. At most 20 allergens of ≤ 40 characters each. |
| Errors | `400 VALIDATION_ERROR` with field details; `429 RATE_LIMITED` (per IP, 60/min). |
| Auth | None. This is the evaluation contract. `EVAL_TOKEN_ENABLED` can switch it off after judging. |

### `search_restaurants`

- **Input:** all optional. `query`, `cuisine`, `max_price_inr` (per dish), `min_rating`, `max_eta_minutes`, `spice_min`/`spice_max` (0–5), `diet_filter` (tighten only), `exclude_allergens` (adds to the profile list), `sort`, `limit` (≤ 10), `dishes_per_restaurant` (≤ 5).
- **Fixed behaviour:** the user's delivery city, diet and allergens are always applied. Closed restaurants are excluded.
- **Output:** `profile_applied`, `eta_basis`, and `results[{restaurant, matching_dishes[], match_count}]`.
  - When nothing matches, `empty_reason{code, blocking_filters, relaxation_options}` explains why. Example: Chinese without soy gives `ALL_MATCHES_CONFLICT_WITH_PROFILE`; dessert in Hyderabad gives `CUISINE_NOT_IN_CITY`.
- **Side effects:** none apart from audit logging.

### `get_menu`

- **Input:** `{restaurant_id, compatible_only=false}`.
- **Output:** all 25 dishes, each with `compatible`, `incompatibility_reasons` and `advisories`. Works for closed restaurants too (with `is_open:false`), because browsing is allowed and ordering isn't.
- **Errors:** `NOT_FOUND`, `VALIDATION_ERROR`.

### `add_to_cart` (also handles multi-turn edits)

| User says | Call |
|---|---|
| Asks to add a dish | `{dish_id:"D0001"}`; mode `add`, quantity 1 |
| Asks for a total quantity of two | `{dish_id:"D0001", quantity:2, mode:"set"}` |
| Asks to remove it | `{dish_id:"D0001", quantity:0, mode:"set"}` |
| Asks to swap a dish for a milder one | `{dish_id:"<new>", quantity:n, replaces_dish_id:"<old>"}`, done atomically |
| Dish from another restaurant | `CART_RESTAURANT_CONFLICT`; after the user agrees, `replace_cart:true` |

- **Checks, in a transaction with the cart row locked:**
  1. Dish exists.
  2. Restaurant `is_open`.
  3. Restaurant city equals the delivery city.
  4. Diet.
  5. Allergens: recorded ones, plus name-based flags for untracked allergens.
  6. Line quantity 1–20 and cart total ≤ 50.
- **Side effects:** `cart_version += 1`, which makes every earlier preview stale.
- **Output:** `{change, cart}`.

### `view_cart`

- **Input:** `{}`.
- **Output:** `{cart}`, re-evaluated now. If a restaurant closed or the profile changed, the affected lines show `compatible:false` with issues. No side effects.

### `preview_order` (returns the confirmation id [Mandated])

- **Input:** `max_total_inr` (explicit cap from the conversation), `acknowledge_over_budget`, `acknowledge_high_value`.
- **Process:** lock the cart, re-run every check, compute the total, ETA and address snapshot.
  - `total > max_total_inr` → `BUDGET_EXCEEDED`. There is no override flag; the user has to state a new cap.
  - `total > default budget` and not acknowledged → `status:"approval_required"`, `confirmation_id:null`.
  - `total > 2000` and not acknowledged → `status:"approval_required"` (`high_value_over_2000`). This makes "asks again above ₹2,000" structural.
  - Otherwise `status:"ready"`, and a new confirmation row is issued. It is bound to user, cart id and version, line hash, profile version, address snapshot, total and approvals, and expires after 10 minutes.
- **Output** always includes `human_confirmation_required:true` and `instructions`.

### `place_order` (requires a confirmation id [Mandated])

- **Input:** `{confirmation_id}`. The full transaction is in `R02_SECURITY_AND_CONFIRMATION.md` §4.
- **Errors**
  - `CONFIRMATION_NOT_FOUND`, `CONFIRMATION_EXPIRED`.
  - An already-used id is **not an error**: the original order comes back with `replayed:true`, so a client retrying after a timeout never creates a second order (R01 A37).
  - `PREVIEW_STALE`, plus the re-check errors.
- **Side effects:** an order, its items and a `PLACED` event; the confirmation is consumed and the cart emptied, all atomically.

### `track_order`

- **Input:** `{order_id?}`; defaults to the latest order.
- **Output:** status, `status_history`, ETA remaining, `cancellable`, `simulated:true`. Advances simulated status as a read-time side effect (idempotent; see the simulator section).

### `cancel_order`

- **Input:** `{order_id, reason?}`.
- **Rule:** allowed only in `PLACED` or `ACCEPTED`. Repeating it on a cancelled order returns `already_cancelled:true`.
- **Errors:** `CANCEL_NOT_ALLOWED` (with current status), `NOT_FOUND`.

---

## 5. Worked example: the brief's headline request

Profile `{diet:"veg", allergens:["peanut"], city:"Bengaluru", budget:500}`. Request (paraphrased): something spicy, priced under ₹300, delivered within 30 minutes, without peanuts.

1. `search_restaurants{spice_min:4, max_price_inr:299, max_eta_minutes:30, sort:"eta"}`.
   R01 shows 2 dishes qualify under the central ETA model (D2114, D2421). The result includes `eta_basis.address_basis:"city_centre_assumed"`.
2. `add_to_cart{dish_id:"D2114"}`.
3. `preview_order{max_total_inr:299}` → `status:"ready"`, `confirmation_id:"cnf_…"`.
4. Genie shows the preview card. The user says "yes", or taps Approve.
5. `place_order{confirmation_id}` → `PLACED`.

"Under 300" is sent as `max_total_inr:299`, since all prices are whole rupees; that is the strict reading from R01. If the user gives no address, the agent must say the 30-minute figure is an estimate from the city centre.

---

## 6. Inspector verification commands (to run in M3; not yet run)

```bash
TOKEN=$(curl -s -X POST "$BASE/api/eval/token" -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' | jq -r .token)

npx @modelcontextprotocol/inspector --cli "$BASE/mcp" --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list

npx @modelcontextprotocol/inspector --cli "$BASE/mcp" --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/call \
  --tool-name get_menu --tool-arg restaurant_id=R001
```

The `--header` flag spelling is from memory, not from the fetched docs page. Confirm it with `mcp-inspector --cli --help` before writing it into the README.

---

## 7. Open contract ambiguities

| # | Ambiguity | Our default | Risk |
|---|---|---|---|
| C1 | Is `budget` per order? | Per-order default budget. | Low |
| C2 | Can hidden tests add a dish from a city other than the profile's? | Blocked at add (`OUT_OF_DELIVERY_AREA`). | **Medium**: a test could add D0001 with a non-Bengaluru profile. Mitigation: a clear error and recovery step. |
| C3 | Will the graders' client tolerate `approval_required` (no id) when the total is above budget or ₹2,000? | Yes. This is a budget trap by design. | Medium |
| C4 | What should `place_order` return on a replay? | The original order with `replayed:true` and no new order. An error would invite a naive client to re-preview and order twice. | Low |
| C5 | Extra fields in the token response? | Exactly `{"token"}`. | None |
| C6 | Does `eggetarian` UI wording also need "non-veg"? | Both spellings accepted. | None |
