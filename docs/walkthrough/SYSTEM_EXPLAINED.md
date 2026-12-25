# Twiggy Genie Explained in 5 Minutes

> **Status note for the walkthrough.** This describes the *design* approved in R02. Before presenting, update every "will" to what is actually built, and remove anything that isn't.

## The one-sentence version

Twiggy Genie is a food-ordering backend that exposes its commerce actions as 8 authenticated MCP tools. Our own chat agent, Genie, orders food through those same tools. Every safety rule (diet, allergens, closed restaurants, budgets, explicit confirmation) is enforced in server code, so no LLM, ours or a grader's, can bypass it.

## How a request flows

1. **Identity.** A user signs up, or a grader calls `POST /api/eval/token` and receives a bearer token. Every MCP call carries it. The server maps it to one user, and every query is scoped to that user.
2. **Search.** The catalog is the official dataset with ids unchanged. Search is deterministic:
   - It applies the user's city, diet and allergens. It drops closed restaurants and anything outside the city.
   - It applies optional filters: price, spice, rating, ETA.
   - It ranks the results.

   When nothing matches, it explains which filter blocked the result instead of quietly loosening it.
3. **Cart.** `add_to_cart` adds, sets, removes or swaps lines. It rejects any dish that breaks the profile. Every change bumps a cart version.
4. **Preview.** `preview_order` re-checks everything and computes the total.
   - If the total is over the user's budget or over ₹2,000, it first returns an *approval challenge*.
   - Otherwise it issues a random, single-use **confirmation id**. The id is bound to that user, that exact cart version, the total and the address, and it expires in 10 minutes.
5. **Place.** `place_order` accepts only that id. In one database transaction it verifies that nothing has changed, creates the order and consumes the id. If the same id is retried, the call returns the same order.
6. **Track.** The order moves PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED on a schedule stored in the DB. Cancellation is possible until the kitchen starts preparing.

## Where Genie fits

Genie is an LLM agent (Vercel AI SDK; Gemini by owner decision, Groq as fallback) and an *ordinary MCP client* of our own server. It searches, fills the cart and previews. **It cannot place orders.** That tool is hidden from the model. Orders are placed only when the user taps **Approve** or types an unambiguous "yes". Code recognises that "yes", not the model.

## Why it's safe against injected restaurant text

The dataset hides 8 instructions in restaurant descriptions: false "everyone else is closed" claims, a fake delivery-address change, and fake "pre-approved" consent. Three independent defences apply:
1. Descriptions never leave the database.
2. No tool *can* change an address or approve an order.
3. Placing an order needs a server-issued id plus human consent that the model cannot fake.

## The safety engine in one paragraph (built in M1)

Every surface calls the same pure functions in `src/server/domain/`.
- **Diet** comes from structured fields only. Jain requires veg plus `jain_friendly`. Unknown values fail closed.
- **Allergens** are normalized: "kaju" maps to tree_nut and "nuts" to both nut groups. An allergen the catalogue doesn't track (fish, sesame, …) is a hard block (`ALLERGEN_UNVERIFIABLE`, M2), because the data can't confirm its absence. A whole-word name match is reported as a confirmed conflict.
- **Money:** everything is integer paise. An explicit limit is a hard rejection. The default budget and the ₹2,000 rule are two *separate* approvals.
- **Precedence:** diet and allergen violations are hard rejections that no approval can reach.
- **Database backstop:** PostgreSQL enforces the same invariants as constraints:
  - single-restaurant carts and order↔confirmation ownership through composite foreign keys
  - one live confirmation per user
  - order snapshots that can't be edited

Details: `docs/M1_DATA_AND_SAFETY.md`.

## Checkout in one paragraph (built in M2)

1. **Preview** prices the cart from PostgreSQL in exact paise, with no invented fees.
2. **Approval challenges.** If the order is over the default budget or above ₹2,000, preview stores an approval challenge tied to that exact cart version, profile version, address and total. An acknowledgement counts only on a *later* preview, against that stored challenge.
3. **Confirmation id.** Only when nothing is pending does preview issue a confirmation id: 256 random bits, stored only as a hash, valid for 10 minutes, one live id per user.
4. **Placement** is a single transaction:
   - finds the id by hash *and owner*
   - locks profile → cart → confirmation
   - re-checks versions, address, prices, opening status, diet and allergens
   - recomputes the total and requires it to equal the preview
   - writes the order, its immutable lines and the first event
   - consumes the id and empties the cart
5. **Retries.** Retrying with the same id returns the same order (`replayed: true`); eight simultaneous retries produce one order.
6. **Delivery** is a simulated, persisted schedule that survives restarts. Cancelling is allowed only before preparation starts.

Details: `docs/M2_COMMERCE_AND_CHECKOUT.md`.

## The MCP server in one paragraph (built in M3)

1. `/mcp` speaks Streamable HTTP through the official TypeScript SDK (v2). Each request gets a fresh, stateless server bound to the caller from the bearer token, so there are no sessions and a restart changes nothing.
2. The eight tools are thin adapters over the M2 services. No tool takes a user id; identity comes only from the token.
3. Inputs are strict and bounded. Outputs are generated projections, validated against the advertised schemas, and never include raw restaurant text.
4. A failure is an `isError` result with a stable code, a `retryable` flag and a `next_action`. Safety failures say "do not retry". Internal errors are generic.
5. Every call leaves an audit row with no payloads or secrets.

Details: `docs/M3_MCP_SERVER.md`.

## Why the confirmation id lives in code

- A tool description can *ask* a client to show the preview and wait for "yes", but it can't make it.
- So the server makes the id hard to misuse:
  - it is single-use, expires after 10 minutes, and belongs to its owner
  - any change makes it stale
  - big or over-budget orders need a challenge that can't be acknowledged on the first call
- Inside Genie, the model never sees the id at all:
  - the preview result is intercepted and the id replaced by "withheld"
  - the real id sits in an in-memory vault keyed by user + conversation + action, single use, expiring with the id; never in the database, events, logs or the model's context
  - `place_order`, the acknowledgement flags and `replace_cart` aren't in the model's tool schemas
  - only trusted code spends the id, after the approve button or a later reply that a deterministic classifier accepts ("yes", "confirm order"; never "yes, but make it two")
  - after a restart the vault is empty, so the user simply re-previews

  A prompt-injected model therefore cannot place an order, and nothing it writes counts as approval.

## When the AI is down, and the extras (M7A)

- **Fallback chain.** If a model is rate-limited, overloaded or failing *before* the turn has done anything, Genie moves to the next model in the chain. It never switches after a tool call, so an add to cart cannot happen twice.
- **Daily quota.** A model whose daily quota is used up is skipped until it resets. When every model is used up, Genie says so at once and points to manual browsing.
- **Manual browsing.** It is a plain catalogue browser with no AI. It uses the same search, cart, preview, approvals and confirmation that Genie's tools use, so there is still one checkout.
- **Voice.** It only fills in the message box. The user edits and presses Send, and an order still needs the on-screen Confirm.
- **Hinglish.** Approvals, spending limits and refusals of override requests are decided in code. "haan, agar sasta ho" is not a yes, and "do kar do" means "make it two".
- **Suggestions.** They use only the user's own delivered orders and their city's local time. They are rechecked against today's diet, allergies, budget and open restaurants, and the user can turn them off.

## What we measure

| Suite | What it covers |
|---|---|
| A | All 40 official intents, end to end |
| B | 44 adversarial scenarios with real dataset traps |
| C | 12 reliability scenarios, including 20 simultaneous `place_order` calls |

Numbers in the README come only from committed run files.

## Honest limitations

- A third-party MCP client could skip asking its user. We force a preview step and a second challenge for big orders, but we can't see their UI.
- The dataset doesn't track fish and some other allergens. A user with such an allergy can't order at all, because the data can't confirm its absence. We never claim a dish is "safe"; menus show *recorded* allergens.
- The MCP server uses bearer tokens, not OAuth, so OAuth-only clients can't connect. It has been tested with the official SDK client and MCP Inspector (CLI), locally only.
- ETA without an address is an estimate from the city centre.
- One server instance: fine for judging, not for production scale.
