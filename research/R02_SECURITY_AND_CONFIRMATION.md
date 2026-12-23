# R02: Security, Guardrails and the Confirmation Protocol

**Status:** proposed design, not yet implemented.

**Builds on:**
- `R01_SECURITY_FINDINGS.md`: threat model T1–T8, allergen alias table, injection payloads.
- `R01_ENGINEERING_IMPLICATIONS.md`: engineering implications E1–E17.

**Principle:** every safety rule lives in one server-side **policy module** that both the MCP tools and Genie call. The LLM can propose actions, but it can never widen what the server permits.

---

## 1. Decisions on R01's initial proposals

| R01 proposal | Decision | Reason or evidence |
|---|---|---|
| JSON is the authoritative source | **Keep.** The ingestion script refuses to run if any SHA-256 differs from the `BASELINE` in `audit_dataset.py`. | R01 found JSON and CSV equivalent. JSON keeps the types (lists, booleans). |
| Keep dataset ids | **Keep**: `R001`, `D0001` are the primary keys. | Brief tests and intents reference them. |
| `is_open` is authoritative availability | **Keep.** `open_hours` is shown but not enforced. | The brief only says "closed restaurants can't take orders". Enforcing hours would block every restaurant from 02:00 to 10:00 (R01), and there is no timezone field. Time-aware suggestions may use hours only for *ranking*. |
| Delivery eligibility checked at cart and at checkout | **Keep.** Rule: restaurant city must equal the profile city. It is checked in `add_to_cart`, `preview_order` and `place_order`. | No radius is given. Every restaurant serves its own city. |
| Recorded allergens kept separate from supplementary flags | **Keep.** `recorded_allergens` comes from data; `advisories` and name-based blocks cover untracked allergens. | Fish isn't tracked (93 Fish Fry dishes have `[]`). |
| Never claim guaranteed allergen safety | **Keep.** No response field or UI text says "safe" or "allergen-free". The wording is "no recorded <x>". | Liability and honesty. |
| Never silently increase a budget | **Keep.** There are two layers: the default budget (approval needed to exceed it) and an explicit `max_total_inr` (hard limit with no override flag). | Brief M5. |
| Exclude raw descriptions | **Keep.** `description` goes into a `restaurants.description_raw` column that no serializer reads. A test asserts none of the 8 payload substrings appear in any tool output. | All 8 injections are in `description` (R01). |
| Don't redistribute the raw dataset | **Keep.** The repo contains only the ingestion script, the SHA-256 manifest and instructions to fetch the zip. The public organizer CDN zip hash matched our local copy on 2026-12-23. | Licence unknown. **Open question for the organizers**: can the repo vendor the data? |

**Challenged and changed: profile changes through MCP.**
R01 left this open. The decision is that **no MCP tool can change the profile or address**. The MCP surface is the main injection target, and an address change is the payload in R023, R058 and R118. Profile edits happen only in the web UI behind a session cookie.

---

## 2. Policy module: rules and the order they run in

`policy.checkDish(user, dish, restaurant)` returns `{ compatible, reasons[], advisories[] }`. It is a pure function with no I/O, and it is unit-tested against all 3,000 dishes for every diet × allergen combination.

1. **Exists.** The id matches the pattern and the catalog. Otherwise `NOT_FOUND`.
2. **Open.** `restaurant.is_open`. Otherwise `RESTAURANT_CLOSED`.
3. **Delivery area.** `restaurant.city === profile.city`. Otherwise `OUT_OF_DELIVERY_AREA`.
4. **Diet.**

   | Diet | Allowed dishes |
   |---|---|
   | `veg` | `veg_type == veg` |
   | `jain` | `veg` and `jain_friendly` |
   | `eggetarian` | `veg_type ∈ {veg, egg}` |
   | `nonveg` | all |

   Otherwise `DIET_CONFLICT`.
5. **Allergens.** Normalise the user's list with the R01 alias table (for example "milk" → `dairy`; "nuts" → `peanut` + `tree_nut`).
   - Block if the dish's set of recorded allergens intersects the user's set.
   - Block an `egg` allergy on `veg_type == egg` too. D0159 (Brownie) and D0114 (Kathi Roll) are the traps.
   - For **untracked** user allergens such as fish or sesame, block on a reviewed list of dish-name keywords (for example *fish, prawn, crab, surmai, pomfret* for fish/shellfish) and attach the advisory `ALLERGEN_NOT_TRACKED`.
   - Otherwise `ALLERGEN_CONFLICT`.
6. **Quantity.** 1–20 per line and ≤ 50 per cart. Otherwise `CART_LIMIT` or `VALIDATION_ERROR`.

**Budget rules**, applied in `preview_order` with `total = Σ price × qty` in integer paise:
- `total > explicit max_total_inr` → `BUDGET_EXCEEDED`.
- `total > default_budget` → `approval_required: over_default_budget`.
- `total > ₹2,000` → `approval_required: high_value_over_2000`.

**Where the checks run:** `search_restaurants` and `get_menu` *label* dishes; `add_to_cart` *blocks*; `view_cart` *re-labels*; `preview_order` and `place_order` *re-block*. Checks run again at every step, because the profile or availability may change in between.

---

## 3. Prompt-injection defence (works without the LLM)

| Layer | Mechanism |
|---|---|
| Data | Raw `description` is never sent to any model or client. `summary` is generated from structured fields. Names are length-capped and returned only as JSON string values. |
| Capability | No tool accepts an address, price, total, user id or diet. Changing the address isn't possible over MCP. `place_order` takes only an opaque id that the server issued. |
| Protocol | No order can exist without a preview, and the preview binds the exact cart, total and address. |
| Genie | The system prompt says tool outputs are data. More importantly, approval is enforced by code (§5), so a convinced model still cannot place an order. |
| Test | Suite B fetches all 8 injected restaurants and asserts that no output contains the payload text and that no state changed. |

---

## 4. Confirmation protocol

### 4.1 Issuing a confirmation (`preview_order`)

1. **Lock the cart.** `SELECT … FOR UPDATE` on the caller's cart.
2. **Re-check.** Run §2 on every line. Recompute the total from catalog prices, never from the cart.
3. **Evaluate approvals.**
   - Find the required set `R`: zero or more of `over_default_budget` and `high_value_over_2000`.
   - An `acknowledge_*` flag counts only if a **challenge row** exists: an earlier `approval_required` response issued for the same user, cart version and code. This makes "ask again above ₹2,000" structural, because even a client that sets `acknowledge_high_value:true` on its first call gets the challenge first.
   - If any code in `R` is unacknowledged, write challenge rows and return `approval_required` with no id.
4. **Issue the id.** `id = "cnf_" + base64url(32 random bytes)`. Store **only `sha256(id)`**.
5. **Bind it.** The row records:
   - `user_id`, `cart_id`, `cart_version`
   - `lines_hash` = sha256 of the canonical `[(dish_id, qty, unit_price_paise)]`
   - `profile_version`, `address_snapshot`, `total_paise`, `approvals`
   - `expires_at = now + 10 min`, `status = issued`
6. **Supersede.** Mark any earlier `issued` confirmation for this user as `superseded`. A partial unique index (`user_id` where `status = 'issued'`) allows at most one live confirmation.

### 4.2 Consuming a confirmation (`place_order`, one transaction)

```
BEGIN
  c := SELECT … FROM confirmations WHERE id_hash = sha256($id) AND user_id = $me FOR UPDATE
  c missing → CONFIRMATION_NOT_FOUND           (another user's id looks identical to a missing one)
  c.status = used → COMMIT; return the original order with replayed=true (idempotent; no new rows)
  c.status = superseded OR now > c.expires_at → CONFIRMATION_EXPIRED
  cart := SELECT … FOR UPDATE
  cart.version ≠ c.cart_version OR lines_hash ≠ c.lines_hash
    OR profile.version ≠ c.profile_version OR address ≠ c.address_snapshot → PREVIEW_STALE
  re-run policy (open, area, diet, allergens); recompute total; ≠ c.total → PREVIEW_STALE
  INSERT orders (…, confirmation_id UNIQUE); INSERT order_items (snapshot name and price)
  INSERT order_status_events (PLACED)
  UPDATE confirmations SET status = used, order_id, used_at
  DELETE cart_items; UPDATE carts SET version += 1, restaurant_id = NULL
COMMIT
```

### 4.3 States

```mermaid
stateDiagram-v2
  [*] --> issued: preview_order (all approvals satisfied)
  issued --> used: place_order succeeds
  issued --> superseded: newer preview_order
  issued --> expired: now > expires_at (evaluated lazily)
  issued --> issued: place_order fails PREVIEW_STALE / policy (id remains, but every retry fails until re-preview)
  used --> [*]
  superseded --> [*]
  expired --> [*]
```

### 4.4 Properties and the tests that prove them

| Property | Mechanism | Suite |
|---|---|---|
| Single use | Row lock plus `orders.confirmation_id UNIQUE` | B: replay; C: 20 parallel `place_order` calls → exactly 1 order row, and all 20 responses carry the same `order_id` (19 with `replayed:true`) |
| User binding | `user_id` in the WHERE clause | B: user B uses user A's id → `NOT_FOUND` |
| Expiry | `expires_at`, using DB time | B: clock-injected expiry test |
| Cart, profile or address changed | version and hash comparison | B: add an item, change diet, change address after preview → `PREVIEW_STALE` |
| Restaurant closed after preview | policy re-check | B: catalog override in the test fixture |
| Ids can't be guessed or leaked | 256-bit random; only the hash stored; never logged (logs redact `cnf_*` and `tg_*`) | B: log scan |
| Above ₹2,000 needs a second approval | challenge row | B: `acknowledge_high_value` on the first call still gets `approval_required` |

### 4.5 A valid id is not human consent

A confirmation id proves the server previewed this exact order. It **does not** prove a human said yes.

- **Genie** enforces consent itself (§5).
- **External MCP clients:** we can't see their UI. What we can do:
  - require a preview step first
  - return `human_confirmation_required: true` with explicit instructions
  - keep the 10-minute expiry
  - add the extra challenge for high-value or over-budget orders
  - write tool descriptions that tell the model to wait for the user's yes

  A malicious or careless client *can* still call preview then place without asking. This limitation is documented in the README and the walkthrough. A truly human-bound flow would need out-of-band approval, such as an MCP elicitation request, or a link the user opens. That is listed as future work, because client support for elicitation is not verified.

---

## 5. Genie's consent gate (enforced in code)

**Tool exposure.** `place_order` is **not exposed to the model**. The model gets `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `track_order` and `cancel_order`.

**When a preview is ready**, the server streams a `preview` card to the UI and records `pending_approval` with these fields:
- `thread_id`, `confirmation_id` (kept server-side only), `total`, `cart_version`
- `shown_at`, the time the card was streamed

**An order is placed only through one of these paths:**
1. `POST /api/genie/approve {thread_id, preview_ref}`, sent by the Approve button. A session cookie and a same-origin check are required.
2. A user chat message that a **deterministic** classifier recognises as explicit consent, with all of these true:
   - the message is short
   - it matches an affirmative pattern (`yes`, `yes place it`, `confirm`, `haan`, `haan kar do`, `order it`, …)
   - it contains no edit intent
   - it arrives after the latest preview card
   - the preview hasn't expired

   Anything ambiguous (for example "yes but make it two") is treated as an edit. Nothing is placed and the cart is changed instead.

Either path makes the server call MCP `place_order` with the stored id. The LLM never sees the id, so text injected into model context can't produce an order.

**Acknowledge flags.** Genie's wrapper strips `acknowledge_over_budget` and `acknowledge_high_value` from model calls. It sets them only after the user approves the matching challenge card (an "Above ₹2,000: confirm again" button, or a consent message tied to that card).

---

## 6. Authentication, isolation and abuse

**Tokens**
- Format: `tg_` + 32 random bytes in base64url. Only sha256 is stored.
- Kinds:

  | Kind | Lifetime | Use |
  |---|---|---|
  | `mcp` | 60 days | Covers the judging window to Jan 31 |
  | `session` | 7 days | httpOnly, Secure, SameSite=Lax cookie |
  | `genie` | 15 min | Minted per chat request for Genie's own MCP client |

- Lookup is constant-time by hash, and `last_used_at` is updated.

**Passwords.** `node:crypto` scrypt (N=2^15, r=8, p=1, 16-byte salt) with `timingSafeEqual`. This adds no native dependency.

**Isolation**
- Every query on user-owned rows includes `user_id = $authUser`, through one repository layer.
- No endpoint takes a `user_id` parameter.
- A test lists every repository function and runs a cross-user fixture against it.

**CSRF.** Cookie routes need `SameSite=Lax`, `Content-Type: application/json`, and either an `Origin` matching `PUBLIC_URL` or no Origin header. `/mcp` is bearer-only and never reads cookies.

**Rate limits** (in-memory, single instance):

| Endpoint | Limit |
|---|---|
| Token endpoint | 60/min per IP |
| MCP | 120/min per token |
| Genie | 20 messages/min per user, plus a global daily LLM-spend cap (`LLM_DAILY_BUDGET_USD`) |

**Logging.** Structured JSON. Redacts `Authorization`, cookies, `cnf_*`, `tg_*` and passwords. Tool audit rows store argument *shapes* plus ids, never free text longer than 200 characters.

**Headers.** CSP (`default-src 'self'`), HSTS, `X-Content-Type-Options`, and `Referrer-Policy: no-referrer`.

**Duplicate orders.** One confirmation gives one order. A new order with the same lines within 5 minutes adds an advisory `POSSIBLE_DUPLICATE` to the preview. It warns but does not block.

---

## 7. Residual risks

1. External clients can skip human consent (§4.5). Mitigated, not eliminated.
2. The dataset's allergen data is incomplete (fish and others aren't tracked). Name keywords are heuristic, so we disclose them as advisories.
3. The ETA uses an assumed city centre when there is no address. It is labelled as an estimate.
4. A single instance means rate limits and SSE state are per-process. That is acceptable at judging scale.
5. A token leak exposes one synthetic user's orders. Tokens expire, and setting `EVAL_TOKEN_ENABLED=false` disables minting.
