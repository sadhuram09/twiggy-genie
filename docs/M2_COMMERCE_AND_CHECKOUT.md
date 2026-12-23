# M2: Authentication, Commerce API and Transactional Checkout

**Status:** implemented and tested. Awaiting approval. MCP tools (M3), the Genie approval UI (M4) and the food-app UI (M5) are **not** part of M2. The REST layer and services described here are what those milestones reuse.

This document covers, for each major decision: the problem, the chosen approach, the alternatives rejected, where the code lives, the tests that cover it, and its known limits. Decision numbers refer to `docs/DECISION_LOG.md`.

---

## 1. M1 security corrections

### 1.1 Restricted material in research documents (D48)

**Problem.** Three committed research files quoted official intent wording and the verbatim injected restaurant descriptions:
- `research/R01_SECURITY_FINDINGS.md`
- `research/R01_DATASET_AUDIT.md`
- `research/R02_MCP_AND_TOOL_CONTRACTS.md`

`docs/REQUIREMENTS_TRACEABILITY.md` also quoted one sentence of the brief.

**Approach.**
- The research files now paraphrase the material and cite dataset ids (`R007`, `D0114`, …) or template ids (`T01`–`T13`).
- The traceability line is paraphrased.
- A scan covers every tracked text file: 4-word windows checked against the 40 intents and the 8 payloads, and 8-word windows checked against the brief. Only mandated identifiers remain: tool names, contract field names, and the public dataset URL.

**History audit (not rewritten).** The scan covered every blob in both earlier commits (123 blobs).
- No raw dataset file, archive, `.env`, brief or R01 JSON output was ever committed.
- Previously published, in commits `3f66f42` and `26d2684`:
  - payload phrases in `research/R01_SECURITY_FINDINGS.md` (43 distinct 4-grams)
  - two intent phrases in `research/R01_DATASET_AUDIT.md`
  - one intent phrase in `research/R02_MCP_AND_TOOL_CONTRACTS.md`
- `docs/walkthrough/SYSTEM_EXPLAINED.md` contained one payload fragment in `3f66f42` only; it was fixed in M1.
- Every credential-pattern hit is a placeholder or test fixture: `.env.example`, the CI service password, test DSNs, and a fake key inside the redaction unit test.

History was **not** rewritten and nothing was force-pushed. That requires the owner's explicit approval.

**Future commits.** The restricted-text scan is part of the verification gate for staged files.

### 1.2 Allergens the catalogue doesn't record (D49)

**Problem.** In M1, an allergen absent from the catalogue's vocabulary (fish, sesame, mustard, kiwi, …) produced only an advisory. A dish with no keyword match could therefore be ordered by someone allergic to fish, even though the data can't confirm the dish is fish-free.

**Approach.** Every allergen check returns one of three outcomes, recorded separately from inference:

| Outcome | Meaning | Effect |
|---|---|---|
| `ALLERGEN_CONFLICT` (status `confirmed_conflict`) | The dish records the allergen. Or, for supplementary rules: egg `veg_type`, or the allergen word in the dish name. `details.sources` says which. | Hard block |
| *(none)* | The allergen is tracked by the catalogue and this dish records none | Allowed |
| `ALLERGEN_UNVERIFIABLE` (status `unverifiable`, source `untracked`) | The catalogue doesn't track this allergen, so absence can't be confirmed | **Hard block** for cart additions, preview and placement. Search returns no results with `empty_reason.code = ALLERGEN_UNVERIFIABLE`. |

Approvals can't override either block: the only approval codes are `over_default_budget` and `high_value_over_2000` (D44).

The message tells the user what to do: check ingredients with the restaurant, or correct the profile if the allergen was added by mistake.

**Rejected alternatives:**
- An advisory only, which fails open.
- Asking the agent to "confirm with the user", which can't be proven.

**Code and tests:**
- Code: `src/server/domain/allergens.ts`, `safety.ts`, `search.ts`.
- Unit tests: `allergens.test.ts`, `search.test.ts`, and `catalogue-safety.test.ts` (a fish allergy leaves zero dishes orderable on the real dataset).
- Integration tests: `cart.db.test.ts` (an unverifiable allergen blocks the add), `api.db.test.ts` (menus and search).

**Limit.** A user with an untracked allergen can't order through Twiggy at all. That is the deliberate, conservative outcome while the data can't support the claim.

### 1.3 Dietary metadata consistency (D50)

**Problem.** A dish could in principle be `veg_type = veg` while also recording `egg`.

**Approach.** `effectiveVegType(dish)` treats a `veg` dish that records egg as an egg dish, so the more restrictive reading wins. An unknown `veg_type` is treated as non-vegetarian. No ingredients are inferred beyond what is recorded. A dataset test confirms the official data has **no** such dish today, so this is defence in depth.

- Code: `src/server/domain/diet.ts`.
- Tests: `diet.test.ts` and `catalogue-safety.test.ts`.

### 1.4 Explicit spending limit is persisted and locked (D51)

**Problem.** In M1 the limit was a per-call argument. Omitting it on a later call removed it, and an agent could pass a larger value.

**Approach.**
- `carts.explicit_limit_paise` and `limit_set_at` hold the task limit.
- `preview_order(max_total_inr)` may **set** or **lower** it. It does so in its own committed transaction, so the limit persists even when that preview then fails with `BUDGET_EXCEEDED`.
- Omitting the argument keeps the stored limit.
- A tool argument that tries to **raise** it fails with `SPENDING_LIMIT_LOCKED` (403).
- Only `PUT /api/cart/spending-limit`, which requires a **session cookie** (the human-facing web app, never an MCP or Genie token), can raise or clear it. The M4 approval card will call this endpoint.
- The limit ends when the order is placed.
- Cart mutations that would push the subtotal above the limit are rejected, and the cart is left unchanged.

**Rejected alternatives:**
- Trusting a later argument, which an LLM can generate.
- A per-request header, which is still forgeable by the client.

**Tests.** `checkout.db.test.ts` → "explicit spending limit".

**Limit.** The value of `max_total_inr` itself is client-supplied. The server can't prove that a human stated it, only that it can never be increased without a session.

### 1.5 Stale catalogue

Cart mutations, preview and placement all read prices, `is_open`, `veg_type` and allergens from PostgreSQL inside the transaction (`readDishes`, `FOR SHARE` when locking). They never read the in-memory search cache.

Tests change the database directly after the search, and after the preview, and assert that the change is respected:
- price
- restaurant closed
- `veg_type`
- allergens

These are in `cart.db.test.ts` ("stale catalogue") and `checkout.db.test.ts` ("staleness").

---

## 2. Authentication and identity (D52, D53)

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (web app)
  participant A as Hono API
  participant S as AuthService
  participant DB as PostgreSQL
  B->>A: POST /api/auth/register {email, password, diet, allergens, city}
  A->>A: same-origin check (Sec-Fetch-Site / Origin) + JSON content type
  A->>S: register()
  S->>S: scrypt(N=2^15, r=8, p=1, 16-byte salt, 32-byte key)
  S->>DB: insert user + profile + session token digest (one tx)
  S-->>A: token (plaintext, shown once)
  A-->>B: 201 + Set-Cookie tg_session (HttpOnly, SameSite=Lax, Secure in prod)
  B->>A: any /api request (cookie)
  A->>S: authenticate(sha256(token))
  S->>DB: lookup by digest, not revoked, not expired
  A-->>B: response (Cache-Control: no-store)
```

| Aspect | Implementation |
|---|---|
| Passwords | scrypt `N=32768, r=8, p=1`, 16-byte random salt, 32-byte key, stored as `scrypt$N$r$p$salt$key`; constant-time compare; 10–200 characters. Unknown e-mails run a dummy hash so timing is comparable. |
| Bearer tokens | `tg_` + 43 base64url characters (256 bits from the CSPRNG). Only the SHA-256 digest is stored. Kinds: `session` (7 days, cookie), `mcp` (60 days, eval users and external MCP clients), `genie` (15 minutes, reserved for M4). Revocable individually or all at once. Expired rows are purged hourly. |
| Identity | Always from the authenticated token. Body fields such as `user_id` are rejected by strict schemas and never read. An `Authorization` header never falls back to the cookie. |
| Enumeration | Duplicate registration gives a generic `REGISTRATION_FAILED`. Wrong e-mail and wrong password give the same `INVALID_CREDENTIALS` message. |
| CSRF | Cookie-authenticated, state-changing requests need `Sec-Fetch-Site` of same-origin or none, or an `Origin` equal to `PUBLIC_URL`, **and** a JSON content type. A cross-site form can't send that. Bearer requests aren't subject to CSRF. |
| XSS | The M0 CSP header (`script-src 'self'`), HttpOnly cookie, and JSON-only API. The SPA (M5) must render dataset text as text, never HTML. |
| Scope | Profile, address, spending-limit and token management require a **session** token. MCP and Genie tokens get `403 FORBIDDEN`, so an agent can't rewrite the user's diet or allergens. |
| Rate limits (per process) | eval token 60/min per IP and 600/min global; login 30/min per IP and 10 per 15 min per e-mail; register 20/hour per IP; token creation 10/hour per user; API 300/min per user. `429` with `Retry-After`. `TRUST_PROXY=true` uses the rightmost `X-Forwarded-For` hop (Render). |
| Logging | The logger redacts `authorization`, `cookie`, `password*`, `token*`, `confirmation*`, `email`, `allergens`, `address*` keys and `tg_` / `cnf_` patterns. Request logs contain method, route, status, latency and request id only. Tests (`api.db.test.ts`) and the CI smoke test assert that no password, token, e-mail or confirmation id reaches the logs. |

**Rejected alternatives:**
- JWTs, which can't be revoked without a deny-list.
- bcrypt/argon2 native modules (an extra native dependency, while scrypt is built into Node).
- Storing tokens in plaintext.

**Code:**
- `src/server/auth/{crypto,passwords,rate-limit,service}.ts`
- `src/server/http/api.ts`

**Tests:** `tests/integration/auth.db.test.ts` (29) and `tests/unit/commerce/pure.test.ts`.

**Limits:**
- Rate limits are in memory per instance. They reset on restart and aren't shared across instances (acceptable for one free Render instance).
- No e-mail verification or password reset.
- Sessions use SameSite=Lax rather than Strict so that links into the app work.

## 3. Evaluation token endpoint (D54)

```mermaid
sequenceDiagram
  autonumber
  participant O as Organiser harness
  participant A as POST /api/eval/token
  participant DB as PostgreSQL
  O->>A: {diet, allergens, city, budget}
  A->>A: rate limit (IP, global) · lenient JSON parse · zod validation
  A->>DB: BEGIN
  A->>DB: insert users(origin='eval', no email/password)
  A->>DB: insert profiles(diet, city, default_budget_paise, version=1) + user_allergens
  A->>DB: insert addresses(source='simulated', city centre)
  A->>DB: insert auth_tokens(kind='mcp', digest, 60 days)
  A->>DB: COMMIT
  A-->>O: 201 {token}
  O->>O: use token as MCP bearer (M3) / REST bearer (now)
```

- **Contract.** The input is exactly the brief's fields. Unknown keys are ignored. The output is `{"token": "tg_…"}` and nothing else.
  - `diet` ∈ veg, jain, eggetarian, nonveg, with common aliases.
  - Allergens are normalised, deduplicated and sorted.
  - `city` must be one of the six dataset cities; aliases such as Bangalore are accepted.
  - `budget` is in rupees and converted to exact paise. It may be omitted or null (no default budget). Zero, negative, non-finite, more than 2 decimal places, or above ₹10,00,000 are rejected with `VALIDATION_ERROR`, and no user is created.
- **Isolation.** Every call creates a new user. Identical requests give distinct users, carts and orders (tested).
- **Delivery location.** This is a simulated address at the city centre. The centre is the midpoint of the bounding box of that city's restaurants, computed in SQL, so it is derived from the data rather than invented. ETAs report `address_basis: "city_centre_assumed"` and `simulated_address: true`.
- **Abuse.**
  - Limits: 60/min per IP and 600/min globally, which is far above a 40-intent run.
  - No secret is required: the brief doesn't define one, and requiring one would break organiser access.
  - Eval users have no password and can't log in, register or manage tokens.
- **Code and tests.** Code: `AuthService.createEvaluationUser`. Tests: `auth.db.test.ts` → "evaluation token" (contract, distinct users, paise, 10 malformed cases, non-finite, malformed JSON, 429).
- **Limit.** Eval users accumulate in the database. Purging eval users older than 30 days is planned for M7 (deployment hardening).

## 4. Profile and addresses (D55)

- **Profile fields:**
  - `diet`, `allergens` (raw terms; the response also shows recorded tokens and unverifiable terms), `default_budget_inr`, `city`
  - addresses (`label`, `line1`, `city`, optional `lat`/`lng`, `is_default`)
  - `version`
- **Every profile or address change, in one transaction:**
  1. bumps `profiles.version`
  2. supersedes the live confirmation
  3. invalidates pending challenges

  Placement also compares the version, as defence in depth.
- **Address rules:**
  - The address city must equal the profile city.
  - Coordinates must be within 40 km of the city centre; otherwise `OUT_OF_DELIVERY_AREA`.
  - Without coordinates, the city centre is assumed and labelled as such.
- **The cart is revalidated after a profile change.** `PATCH /api/profile` returns `{profile, cart}`, and the cart DTO carries `checkout_ready` and per-line violations. An unsafe cart can't be previewed or placed; removing lines is still allowed.
- **No agent access.** These endpoints are session-only (§2), and none is an MCP tool.
- **Code and tests.** Code: `src/server/commerce/profile.ts`. Tests: `api.db.test.ts`, and `cart.db.test.ts` ("revalidation after a profile change").

## 5. Cart service (D56)

```mermaid
stateDiagram-v2
  [*] --> Empty: first access creates the cart (version 0)
  Empty --> Active: add (restaurant bound)
  Active --> Active: add / increase / decrease / set / replace line\n(version+1, confirmations superseded, challenges invalidated)
  Active --> Conflict: add from another restaurant (no replace_cart)
  Conflict --> Active: user keeps cart (no change)
  Conflict --> Active: replace_cart=true (atomic swap)
  Active --> Empty: remove last line / clear
  Active --> Unsafe: profile change or catalogue change makes a line unsafe
  Unsafe --> Active: user removes the unsafe line
  Active --> Ordered: place (cart emptied in the order tx)
  Ordered --> Empty
```

**Operations.** All go through one `mutate` entry point: `mode` add (increase), set, or subtract (decrease); remove; `replaces_dish_id` (substitution); `replace_cart`; clear; view. This fits R02's `add_to_cart` and `view_cart` and needs no additional MCP tool.

**Enforced on every mutation:**
- ownership (the cart is located by user id, never by a client-supplied cart id)
- id formats
- one restaurant per cart (also enforced by a DB composite FK)
- quantity 1–20 per line and 50 per cart
- restaurant open
- delivery area
- diet
- allergens (including unverifiable ones)
- an explicit limit, if set
- exact paise

**Never a silent discard.** Adding from another restaurant returns `409 CART_RESTAURANT_CONFLICT` with the current and requested restaurant, the item count and a resolution hint. The cart is replaced only with `replace_cart: true`, in one transaction.

**Atomicity and concurrency.**
- Each mutation runs in one READ COMMITTED transaction with `SELECT … FOR UPDATE` on the profile (share), the cart and the cart items. Catalogue rows get `FOR SHARE`.
- A rejected mutation changes nothing: tested by comparing the cart before and after.
- A failed substitution keeps the original line.
- Twelve concurrent adds give quantity 12 and versions 1–12.

**Versioning.** Every effective change bumps `carts.version`, supersedes the live confirmation and invalidates pending challenges. A no-op such as setting the same quantity returns `unchanged` and doesn't bump the version.

**Code and tests.** Code: `src/server/commerce/cart.ts`. Tests: `cart.db.test.ts` (16).

## 6. REST API (D57)

All routes are under `/api`, return JSON, and send `Cache-Control: no-store`. Request bodies are capped at 32 KB.

The error envelope is `{"error": {"code", "message", "retryable", "request_id", "details?"}}`.

**Codes and HTTP status:**

| HTTP | Codes |
|---|---|
| 400 | `VALIDATION_ERROR` (issue paths and messages only, never the input values) |
| 401 | `UNAUTHENTICATED`, `INVALID_CREDENTIALS` |
| 403 | `FORBIDDEN`, `CSRF_REJECTED`, `SPENDING_LIMIT_LOCKED` |
| 404 | `NOT_FOUND`, `CONFIRMATION_NOT_FOUND` (cross-user ids look missing) |
| 409 | `REGISTRATION_FAILED`, `CART_RESTAURANT_CONFLICT`, `PREVIEW_STALE`, `CANCEL_NOT_ALLOWED` |
| 410 | `CONFIRMATION_EXPIRED` (`details.reason` expired/superseded) |
| 413 | `VALIDATION_ERROR` (body over 32 KB) |
| 415 | `UNSUPPORTED_MEDIA_TYPE` |
| 422 | `DIET_CONFLICT`, `ALLERGEN_CONFLICT`, `ALLERGEN_UNVERIFIABLE`, `RESTAURANT_CLOSED`, `OUT_OF_DELIVERY_AREA`, `BUDGET_EXCEEDED`, `CART_LIMIT`, `CART_EMPTY` |
| 429 | `RATE_LIMITED` (`retryable: true`) |
| 503 | `CATALOG_NOT_READY`, `SERVICE_UNAVAILABLE` |

When several violations apply, the headline code is the most fundamental (diet → allergen → availability → limit), and `details.violations` lists all of them.

**Endpoints:**

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /api/eval/token` | none (rate-limited) | Official evaluation contract |
| `POST /api/auth/register`, `/login` | none | Web users; sets the session cookie |
| `POST /api/auth/logout`, `/logout-all` | any | Revoke the current token or all of them |
| `GET/POST /api/auth/tokens`, `DELETE /api/auth/tokens/:id` | session | List or mint (`mcp`) / revoke tokens; plaintext is shown once |
| `GET /api/me` | any | User, profile and delivery basis |
| `GET/PATCH /api/profile`, `POST/PUT/DELETE /api/profile/addresses[/:id]` | session (GET: any) | Profile and addresses |
| `POST /api/search` | any | Deterministic search with the trusted profile applied |
| `GET /api/restaurants/:id/menu?compatible_only=` | any | Menu with per-dish compatibility and reasons |
| `GET /api/cart`, `POST /api/cart/items`, `PATCH/DELETE /api/cart/items/:dishId`, `DELETE /api/cart` | any | Cart |
| `PUT /api/cart/spending-limit` | session | The human sets, raises or clears the task limit |
| `POST /api/checkout/preview` | any | Preview, challenges and confirmation id |
| `POST /api/orders` | any | Place (201 new, 200 replay) |
| `GET /api/orders`, `/orders/:id`, `/orders/:id/track`, `/orders/latest/track` | any | History, detail, tracking |
| `POST /api/orders/:id/cancel` | any | Cancel (owner only) |

No response contains `description_raw`, internal ids beyond the public ones, token digests, or another user's data. `api.db.test.ts` checks this against the payload text of all eight injected restaurants, read at runtime and never committed.

**DTO fields added beyond the R02 schemas** (to be reconciled in the M3 tool schemas):
- `pending_approvals`, `acknowledged`, `simulated_address` (preview)
- `explicit_max_total_inr`, `within_explicit_limit`, `checkout_ready`, `warnings` (cart)
- `replayed`, `cart_cleared` (place)

## 7. Preview, approval challenges and confirmations (D58, D59)

```mermaid
sequenceDiagram
  autonumber
  participant C as Client (REST now, MCP in M3)
  participant P as CheckoutService.preview
  participant DB as PostgreSQL
  C->>P: preview {max_total_inr?, acknowledge_*?}
  P->>DB: tx1: set/lower explicit limit (or reject raise) — COMMIT
  P->>DB: tx2 BEGIN · lock profile(share) → cart → items · catalogue FOR SHARE
  P->>P: price lines (exact paise), fees = 0 (none disclosed), ETA
  alt any hard violation (diet, allergen, unverifiable, closed, area, explicit limit)
    P-->>C: 422 with all violations (no challenge, no confirmation)
  end
  P->>DB: supersede live confirmation; invalidate non-matching pending challenges
  loop each required approval (over_default_budget, high_value_over_2000)
    alt matching pending challenge AND acknowledge flag
      P->>DB: challenge → acknowledged
    else no challenge yet
      P->>DB: insert pending challenge (bound to user, cart, versions, lines, address, total, 10 min)
    end
  end
  alt all approvals acknowledged
    P->>DB: insert confirmation (sha256 only, bound snapshot, 10 min) — COMMIT
    P-->>C: status ready + cnf_… (shown once)
  else
    P-->>C: status approval_required, pending_approvals, confirmation_id = null
  end
```

**Preview.** Shows lines with unit price, quantity and line total; subtotal; `delivery_fee_inr: 0` and `taxes_inr: 0` (the dataset discloses no fees and none are invented); total; ETA; delivery basis; budget block; required approvals; and `human_confirmation_required: true`. An empty or unsafe cart is rejected.

**Challenges.**
- Thresholds are strict: **> ₹2,000.00** for `high_value_over_2000`, and **> default budget** for `over_default_budget`. Tests cover ₹1,999.99, ₹2,000.00 and ₹2,000.01 with exact paise, through a synthetic restaurant.
- The two conditions are independent. Both together need both acknowledgements, each counted against its own issued challenge (tested step by step).
- **An acknowledgement only counts against a challenge issued by an earlier preview.** Sending both flags on the first call still returns `approval_required` and creates no confirmation. A mutation test shows the suite fails if that check is removed.
- Any change to the cart, profile, address, total or lines marks pending challenges `invalidated`.
- Diet and allergen problems never become challenges: tested by sending both acknowledgement flags against an allergen conflict, which still produces zero challenge rows.

```mermaid
stateDiagram-v2
  [*] --> pending: preview finds an approval condition
  pending --> acknowledged: later preview with matching flag & unchanged binding
  pending --> invalidated: cart/profile/address/total change, new binding, expiry
  acknowledged --> [*]: confirmation issued (recorded on order.approvals)
  invalidated --> [*]
```

```mermaid
stateDiagram-v2
  [*] --> issued: preview ready (one live per user — partial unique index)
  issued --> used: place succeeds (same tx as order insert)
  issued --> superseded: new preview, cart/profile/address change, order placed
  issued --> expired: now ≥ expires_at (checked at place)
  used --> used: replay returns original order (no new order)
```

**Confirmation ids.**
- Format: `cnf_` + 43 base64url characters (256 bits). Only the SHA-256 is stored.
- Bound to user, cart id and version, profile version, lines hash, address snapshot, subtotal, total, approvals and expiry (600 s; `CONFIRMATION_TTL_SECONDS`).
- At most one live id per user (DB partial unique index). It is issued in the same transaction that supersedes the previous one.
- The id is looked up **by hash and owner**, so another user's id is reported as `CONFIRMATION_NOT_FOUND`.
- It is never logged (redaction plus log assertions).

**Human consent, honestly stated.** The acknowledgement flags are client-supplied. The server proves only that the client saw a specific challenge for an exact cart and total, and then acknowledged it. It **cannot** prove that a human made that decision. M4 adds the code-enforced approval card in Genie, which uses a session-bound endpoint. For third-party MCP clients, consent is that client's responsibility, which is documented as a limit.

## 8. Placement transaction (D60)

```mermaid
flowchart TD
  A[POST /api/orders confirmation_id] --> B{format valid?}
  B -- no --> E400[400 VALIDATION_ERROR]
  B -- yes --> T[[BEGIN READ COMMITTED]]
  T --> L1[1-3 find by sha256 AND user_id]
  L1 -- none --> E404[404 CONFIRMATION_NOT_FOUND]
  L1 --> L2[5 lock profile SHARE → cart UPDATE → confirmation UPDATE]
  L2 --> S{4 status}
  S -- used --> R[replay: return original order, replayed=true]
  S -- superseded/expired --> E410[410 CONFIRMATION_EXPIRED]
  S -- issued --> V[6 cart version · profile version · address hash equal?]
  V -- no --> E409[409 PREVIEW_STALE reason]
  V --> P[7-11 re-read prices/open/diet/allergens FOR SHARE · re-run all rules · recompute total]
  P -- violation --> E422[422 safety code]
  P --> Q[12 lines hash · total · approvals equal snapshot?]
  Q -- no --> E409
  Q --> W[13-15 insert order · immutable items · PLACED event]
  W --> X[16 confirmation → used]
  X --> Y[17 empty cart · version+1 · clear task limit · invalidate challenges]
  Y --> Z[[18 COMMIT]]
  W -. unique violation on confirmation .-> R
```

**Never trusted from the client:** totals, prices and user ids. The order's money comes only from the re-read catalogue, and it must equal the snapshot taken at preview time.

**Failure handling.** Any error rolls back the whole transaction.
- The rollback test injects a failure on `order_items` with a temporary trigger. It verifies no order row, the confirmation still issued, and the cart intact. Retrying after the fault is removed succeeds.
- The client sees `500 INTERNAL_ERROR` with no SQL text.

**Database backstops (migrations 0001–0003):**
- order↔confirmation ownership FK
- unique `orders.confirmation_id`
- exact line totals
- immutable items and snapshots (trigger)
- status rank only forwards
- `CANCELLED` only from PLACED or ACCEPTED
- terminal states are final
- immutable events, unique per (order, status)

**Code and tests.** Code: `CheckoutService.place` in `src/server/commerce/checkout.ts`. Tests: `checkout.db.test.ts` (23) and `constraints.db.test.ts`.

## 9. Isolation, locking and idempotency (D61)

- **Isolation level.** READ COMMITTED with explicit row locks. SERIALIZABLE would require retry loops around every mutation, and the explicit locks give the needed serialisation per user and cart.
- **Global lock order**, so lock waits never form a deadlock cycle:

  profiles → carts → cart_items → restaurants and dishes (`FOR SHARE`, ordered by id) → confirmations → approval_challenges → orders → order_items and events.
- **Idempotency key.** The confirmation id. Concurrent placements serialise on the confirmation row lock: the first creates the order, and the rest see `used` and replay. A replay returns the **same order** with `replayed: true` (HTTP 200). The unique index on `orders.confirmation_id` is the final guard: a `23505` is converted into a replay.

**Results** (real PostgreSQL 16, `checkout.db.test.ts`, `cart.db.test.ts`, `orders.db.test.ts`):

| Scenario | Result |
|---|---|
| 8 simultaneous placements, one confirmation | exactly 1 × 201 and 7 × 200 replays, same order id, 1 order row, 1 PLACED event |
| Retry and reuse after success | 200 replay, no new order |
| 6 concurrent previews | exactly 1 live confirmation; of 6 placement attempts, exactly 1 succeeds |
| Expired and superseded confirmations | 410 with reason, no order |
| Another user's confirmation | 404, no order for either user |
| Profile edits racing previews | the live confirmation (if any) always matches the current profile version |
| Cart, profile, address or price changed after preview | 410 (superseded) or 409 `PREVIEW_STALE` with the precise reason |
| Restaurant closed, or diet/allergen metadata changed after preview | 422; the order succeeds after the change is reverted |
| 12 concurrent cart adds | quantity 12, versions 1–12 |
| Cancellation racing lifecycle progression | never both CANCELLED and a later status; the event history is consistent |

## 10. Order lifecycle and cancellation (D62)

```mermaid
stateDiagram-v2
  [*] --> PLACED: placement tx
  PLACED --> ACCEPTED: +2 min × scale
  ACCEPTED --> PREPARING: +5 min × scale
  PREPARING --> OUT_FOR_DELIVERY: +max(prep, 6) min × scale
  OUT_FOR_DELIVERY --> DELIVERED: +max(eta, out+1) min × scale
  PLACED --> CANCELLED: owner cancel
  ACCEPTED --> CANCELLED: owner cancel
  DELIVERED --> [*]
  CANCELLED --> [*]
```

**Schedule.** It is computed at placement from the ETA model and stored with the order (`orders.schedule`). `SIM_TIME_SCALE` defaults to 0.1, so a 43-minute ETA is delivered after 4.3 real minutes. Offsets are strictly increasing.

**Advancement is derived, not timer-driven:**
- Any read (`track`, `get`) or cancel locks the order and materialises every due transition, with its **scheduled** timestamp.
- A 5-second sweeper (`advanceDue`) does the same for unread orders.
- The state lives only in PostgreSQL, so a restart loses nothing. This is tested with a fresh service graph.
- Events are unique per (order, status), so repeated reads or concurrent sweepers can't duplicate them.
- Tests use an injected clock.

**Cancellation:**
- Allowed in PLACED or ACCEPTED, by the owner only. The order is advanced first, so a cancel that arrives after PREPARING is due is refused.
- Atomic, under the order row lock.
- A repeat returns `already_cancelled: true` with the original timestamp.
- PREPARING and later states give `409 CANCEL_NOT_ALLOWED`.
- A cancelled order never progresses. History and snapshots are kept.

**Honesty.** Every order and tracking DTO carries `simulated: true`. No real restaurant or courier is involved.

**SSE readiness.** `TrackDto` is a complete snapshot and status events are append-only with ids, so M5 can stream them.

**Code and tests.**
- Code: `src/server/commerce/{lifecycle,orders}.ts`, `drizzle/0003_order_lifecycle_guards.sql`.
- Tests: `orders.db.test.ts` (9) and `pure.test.ts` (schedule).

## 11. Transaction boundaries

| Operation | Transactions | Locks (in global order) |
|---|---|---|
| eval token / register | 1 | — (inserts) |
| profile / address change | 1 | profile UPDATE → confirmations / challenges (cart rows are not touched; carts are revalidated on read) |
| cart mutation | 1 | profile SHARE → cart UPDATE → items → dishes and restaurant SHARE → confirmations / challenges |
| preview | 2 (limit, then preview) | as for a cart mutation, then confirmations → challenges |
| place | 1 | profile SHARE → cart UPDATE → confirmation UPDATE → dishes SHARE → order insert |
| track / get / cancel / sweep | 1 per order | order UPDATE → events |

## 12. Backend end-to-end smoke test

`pnpm smoke:backend` (`scripts/smoke/backend-e2e.ts`) runs over real HTTP against a running server and a seeded PostgreSQL. It is not an official evaluation. Steps:

1. readiness
2. eval token
3. bearer authentication
4. search
5. menu (no descriptions)
6. add to cart and view the cart
7. preview, satisfying any legitimate challenge
8. place
9. track until DELIVERED, with the full ordered history
10. another eval user gets 404 on read, track, cancel and the confirmation
11. replay returns the original order, and exactly one order exists

CI runs it with `SIM_TIME_SCALE=0.01` and then asserts the server log contains no token, confirmation id or password hash.

## 13. Actual M2 failures and fixes

These were all found during development. None was an evaluation result.

1. **Migration 0002 failed on a fresh database** (`42830: there is no unique constraint matching given keys for referenced table "carts"`). drizzle-kit emitted the composite FK `approval_challenges → carts(id, user_id)` before the `carts_id_user_key` unique constraint it references. *Fix:* the unique constraint is moved ahead of the FK in the SQL, with a comment. `db:check` and `db:generate` still report no drift. *Lesson:* every generated migration is applied to an empty database in tests.
2. **The M1 migration and constraint tests encoded the M1 schema:** 2 migrations, and orders without ETA columns. 9 tests failed after the M2 migrations. *Fix:* the expectations were updated to 4 migrations, the new table and the new trigger. The constraint fixtures supply the new required columns. Cancellation in the immutability test now sets `status` as well, as the new trigger requires.
3. **Test harness bug:** `evalToken(h, {budget: undefined})` merged the defaults back in, so a "no budget" test actually had a budget. *Fix:* that test posts the body directly.
4. **CSRF with an empty DELETE.** A cookie-authenticated `DELETE` with no body was refused (no JSON content type). That is the intended rule, so the test now sends `{}`. The M5 SPA must always send `content-type: application/json`.
5. **Two incorrect test assumptions:** a `GET` with a body (rejected by `fetch`), and wrong SQLSTATE constant names. Both were fixed in the tests.
6. **Lint.** HTTP-level tests and the smoke script read dynamic JSON (`any`). *Fix:* a scoped ESLint override for `tests/integration/**` and `scripts/smoke/**` only. Production code keeps every type-aware rule.

## 14. Security limitations (M2)

- An approval acknowledgement can't prove human consent (§7). The server-enforced parts are the binding, ordering, expiry and single use.
- `max_total_inr` is client-supplied. The server guarantees only that it can't be raised without a session.
- Rate limits are per process and in memory.
- The eval endpoint is unauthenticated by design. Eval users accumulate until the M7 purge job.
- Eval delivery addresses are simulated city centres. Distances and ETAs are estimates (M1 ETA model).
- No password reset, e-mail verification or account deletion yet.
- History still contains the restricted research excerpts listed in §1.1. Removing them needs a history rewrite, and that requires the owner's approval.
- Untracked allergens block ordering completely. This is safe, but it may frustrate users until the catalogue tracks more allergens.
