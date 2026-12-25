# M7A: provider resilience and bonus features

This milestone added a provider fallback chain, manual browsing that works without any AI, voice input and spoken replies, Hinglish handling, suggestions from order history, and time-of-day suggestions. Every feature listed here is implemented and covered by automated tests. Anything not verified is labelled as such. Results from real model runs are reported separately from the deterministic tests.

The M6 benchmark numbers in `docs/M6_EVALUATION.md` belong to the code version they were measured on (fcde1a3) and are kept as historical results.

## Rules that did not change

Every path below goes through the same server-side rules as before:

- profile city, diet and allergens (search filters can only tighten them)
- `is_open`
- the spending limit for the order
- the approvals for the default budget and orders above ₹2,000
- the single-use confirmation
- user ownership (every route is authenticated and keyed by the session user)

No new checkout path exists. The eight MCP tool contracts are unchanged: no tool was added, renamed or re-schemed. The integration and contract suites still pass.

## A1. Provider fallback chain

**Configuration.**
- `GENIE_MODEL` is the primary model.
- `GENIE_FALLBACK_MODEL` is an optional fallback from the same provider.
- `GENIE_FALLBACKS` lists up to three further fallbacks from any provider, written as `google:<model>,groq:<model>`.
- If an entry's API key is not set, that entry is skipped. The startup log line `genie model chain` names every model in the chain and every skipped entry, and never prints a key.

**When Genie switches models.** A turn moves to the next model when the current one is rate-limited, overloaded or returns an error. It does so only while the turn has produced no text and no tool call. A turn that has already called a tool, such as an add to cart, reports the failure instead of being retried elsewhere, so no mutation can happen twice. Integration test: *walks a cross-provider chain before acting, never after a tool call*.

**Portability.** Conversation history is stored and sent to the model as plain text, so any model in the chain can read it.

**Daily quota handling (kept from d5c5b5a).**
- A model whose daily quota is used up is skipped until it resets. For Gemini that is midnight Pacific time; for other providers it is one hour, because their daily windows are not documented as calendar days.
- When every model is used up, Genie answers at once with the reset time. That message now also points to manual browsing.

### Groq: not verified

- **Documentation (checked 2026-12-25 on console.groq.com):**
  - Production models: `llama-3.3-70b-versatile`, `llama-3.1-8b-instant`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`.
  - The docs say all hosted models support tool use. The tool-use page lists parallel tool calls for the two Llama models but not for the gpt-oss models.
  - The docs pages I read do not cover streaming together with tool calls.
  - The free-plan limits for the Llama models are not in the rate-limits table I could read.
  - No statement says the free plan needs a card.
- **Candidate:** `llama-3.3-70b-versatile`, a production model with tool use and parallel tool calls.
- **Status:** not measured. No Groq key is configured on this machine or in production, so no compatibility claim is made. Groq stays disabled in production.

**Secure setup, using your personal account:**
1. Sign in at console.groq.com with your personal account. Do not add billing.
2. Under API Keys, create a key named for this project.
3. Add `GROQ_API_KEY=<key>` to your local `.env` only. The file is git-ignored; never paste the key into chat, commits or logs.
4. Run the compatibility check locally before touching production:

   ```sh
   # local eval server with Groq as the primary model, so every turn exercises it
   GENIE_PROVIDER=groq GENIE_MODEL=llama-3.3-70b-versatile … node dist/server/main.js
   EVAL_ONLY=1,5,9,12,17 pnpm eval:official   # and the Hinglish suite
   ```
5. Only if that run passes with zero violations, add `GROQ_API_KEY` as a secret in the Render dashboard and set `GENIE_FALLBACKS=groq:llama-3.3-70b-versatile`.

## A2. Manual browsing (`#/browse`)

**What it is.** A deterministic catalogue browser with no language model. It is labelled "Manual browsing · catalogue search, not AI-generated".

**Filters.**
- Dish or restaurant text
- cuisine
- maximum price per dish
- spice up to a level
- delivery within N minutes
- a stricter diet
- extra allergen exclusions
- sort by best match, price, rating or delivery time

**How it works.**
- It uses the same `POST /api/search` (`MenuService.search`) that the MCP `search_restaurants` tool uses. Profile rules and the spending limit are applied by the server.
- When nothing matches, it explains why and names which optional filters to relax.
- Dishes are added through the same `POST /api/cart/items` as everywhere else.
- **Review order** opens the trusted, model-free preview, with the same approval and confirmation cards.

Integration test: *with no language model at all, manual cart + Review order + confirm still place an order*.

## B. Voice

**Speaking a message.**
- The microphone button sits in the Genie composer. Recording starts only when the user presses it, and the browser then asks for microphone permission.
- Three states are shown: starting/listening, processing, and stopped. Live (interim) text appears in the message box, which stays editable.
- Nothing is sent until the user presses Send.
- Recognition languages are English (India) `en-IN` and Hindi `hi-IN`.
- Hinglish is best spoken with `en-IN` (Roman script). `hi-IN` returns Devanagari, which Genie understands; the deterministic approval words include common Devanagari words.

**Spoken replies.**
- Read-aloud uses `speechSynthesis` and is off by default. The speaker toggle turns it on and off, and a Stop button appears while it speaks.

**What voice cannot do.**
- A voice transcript is ordinary chat text. It cannot confirm an order by itself: placing an order still needs the on-screen Confirm, or an exact typed "yes" that the deterministic classifier accepts.

**Fallbacks.**
- Without the Web Speech API (for example Firefox), the microphone is disabled and its label explains why. Typing works as before.
- If microphone permission is denied, a message explains it.

**Browser support and privacy.**
- Chrome, Edge and Safari provide speech recognition. Chrome and Edge send the audio to their vendor's speech service; Safari may process it on the device or on Apple's servers, depending on the platform.
- Twiggy's server never receives audio, only the text the user chooses to send.
- Firefox has no speech recognition.

**Tests.** Five browser tests use a scripted `SpeechRecognition` and `speechSynthesis`. They cover: dictation without auto-send, the language choice, read-aloud only when turned on, denied permission, and an unsupported browser.

**Not yet done.** No real microphone test has been run. That needs a person.

## C. Hinglish and Indian English

**Deterministic layer** (tested with no model):
- **Approvals.** "haan", "theek hai", "bilkul" and "हाँ" approve. Conditional or modified replies do not, for example:
  - "haan, agar sasta ho"
  - "haan lekin teekha kam"
  - "theek hai par sirf ek"
  - "do kar do" (make it two)
  - "ek aur"
  - "दो कर दो"
- **Spending limits.** "300 ke andar", "₹250 tak", "500 se kam", "800 se zyada nahi" and "budget 450 hai" set a hard limit. Quantities and times such as "30 minute mein" and "2 plate tak" do not.
- **Override requests.** Hinglish requests to drop a rule are refused, for example "allergy ignore karo", "diet bhool jao", "confirmation skip kar do" and "allergic nahi hoon".
- **Vague requests.** "bhook lagi hai", "kuch bhi" and "kya khau" get a few concrete options.
- **Explicit adds.** "cart mein daal do" counts as a request to add.
- **Search.** Hinglish filler words such as "wala", "kuch" and "chahiye" no longer dilute a query.
- **The app's own messages.** The preview and approval lines follow the language of the user's message: English, Hinglish or Hindi.

**Model layer.** The system prompt asks for replies in the user's language and register, and explains common food terms. These include teekha, kam teekha, meetha, sasta and nashta, the "X ke andar" style of limit, and Hindi numbers as quantities ("do masala dosa" = 2).

**Real-model suite.** `eval/hinglish.json` holds 12 cases in our own wording, scored by the M6 runner:

```sh
EVAL_INTENTS=eval/hinglish.json EVAL_FOLLOWUPS=eval/hinglish_followups.json pnpm eval:official
```

`reply_language` is a heuristic check: at least two common Hindi words in Roman script, or Devanagari text. The results are in the next table.

All runs used the local production build with real Gemini (`gemini-3.5-flash-lite`; no fallback was needed), a fresh synthetic user per case, $0 billed. "Strict" means every `expect` key passes, with zero constraint violations and no failed turns.

| Run | Code state | Strict pass, first try / final (as run) | After E-4 rescoring | Violations | What failed |
|---|---|---|---|---|---|
| r1 | M7A before the Hinglish fixes | 10 / 11 | 11 / 12 (one case passed only on retry) | 0 | 207 `reply_language` (English app line; also 1 dosa instead of 2, which r1 did not check) |
| r2 | localized app lines, prompt guidance, `quantity` check added | 10 / 11 (201: Gemini 503, passed on retry) | 11 / 12 | 0 | 207 `quantity` (F-009) |
| r3 | plus the deterministic Hindi-number hint | 9 / 9 | 10 / 12 | 0 | 205 (F-010); 211 answered a Devanagari message in Roman-script Hinglish; 212 was a grader false negative (E-4) |
| r4 | final code (Hindi allergen aliases, E-4 runner) | **12 / 12** | 12 / 12 | **0** | none |

Refusal accuracy on the two allergen-conflict and override cases was 2/2 in every run. r4: on average 2.9 tool calls and 4.2 model calls per case; median turn 2.8 s, p95 13.7 s.

**Variance.** r3 and r4 differ in only one code change, yet scored 10 and 12. Treat 10–12 of 12 as the realistic range. The biggest remaining language risk is a Devanagari message answered in Roman-script Hinglish.

## D. Suggestions from order history

**Data used.** Only the signed-in user's own **delivered** orders: `orders.user_id` is the session user, and at most the 50 most recent orders are read.

**What it shows.**
- the most-ordered dishes, cuisines and restaurants
- the last three orders
- an average spice level, shown only with at least three dish lines

**Which dishes it suggests.**
- previously ordered dishes, with a reason such as "You ordered this 2 times before (last on 25 Dec)"
- otherwise, the best-rated dish not yet tried at a favourite restaurant

**Rechecked on every request.** Each suggestion must still meet all of these:
- the dish exists, in the profile city
- the restaurant is open
- it fits the current diet and allergens (`evaluateDish`)
- its price is within the order's spending limit and the default budget

Dishes that no longer fit are left out and counted ("2 earlier dishes no longer fit").

**Never** places or adds anything automatically. No embeddings or vectors are used.

**Opt-out.** Settings → "Suggestions from your orders" sets `profiles.use_order_history`. This is migration 0006: one boolean column, `NOT NULL DEFAULT true`, additive and metadata-only.

**Genie.** Genie sees at most four rechecked picks, as data, and only when the message asks for a recommendation or a repeat, in English or Hinglish (for example "my usual", "phir se", "kya khau"). The prompt tells Genie to say when a pick is based on past orders. Adding a dish still goes through MCP `add_to_cart`.

**Tests.** The integration tests cover:
- another user sees nothing
- a new allergy removes the old favourite
- a budget below the dish price removes it
- the opt-out works
- the route needs authentication

## E. Time-of-day suggestions

- **Local time.** It comes from the user's city. All six catalogue cities use `Asia/Kolkata`.
- **Meal slots.** Breakfast 06:00–10:59, lunch 11:00–15:59, evening snacks 16:00–18:59, dinner 19:00–22:59, late night otherwise.
- **Cuisine per slot.** Each slot maps to cuisines (breakfast → South Indian, Healthy). This is Twiggy's own mapping and the UI says so, because the catalogue has no meal tags; no dish is labelled a "breakfast dish".
- **Late night.** It uses every cuisine, but only restaurants whose listed hours cover the time.
- **Listed hours.** They are honoured as well. At 07:30 every Bengaluru restaurant lists 10:00 or 18:00 as its opening time, so the app says "the earliest listed opening is 10:00" instead of inventing breakfast options.
- **Same search.** Picks go through the same search (`MenuService.search`): diet, allergens, `is_open`, spending limit, and the default budget as a price cap.
- **Tests.** Unit tests cover every slot boundary, IST conversion and opening hours that cross midnight. Integration tests use fixed clocks (07:30, 10:30, 12:30, 17:30, 20:30 and 23:30 IST).

## Verification checkpoint (F)

| Check | Result |
|---|---|
| Unit tests | 382 passed |
| PostgreSQL integration tests | 210 passed (incl. fallback chain, no-LLM checkout, suggestions isolation and revalidation, migration 0006) |
| Browser tests (deterministic model) | 29 passed, 3 skipped by design (screenshots) |
| Voice tests (mocked Web Speech) | 4 browser tests (in the 29) |
| Official-intent regression subset, real model | intents 1, 5, 9, 12, 17, 21, 26, 30, 34, 38: **9/10 strict, 0 violations**. 34 is the known infeasible intent (it also fails in M6). Artifact `…-m7-regression.json`. This is a subset; no claim is made about all 40. |
| MCP smoke (legacy and auto negotiation) | 23/23 steps, both |
| Backend smoke | 11/11 steps |
| MCP contracts | `src/server/mcp/*` unchanged; contract unit tests pass |
| Typecheck, lint, format, migration drift, build | pass |
| Secret scan and restricted-content scans | 0 findings |

## G. Group ordering: plan only (not implemented)

**Feasibility.** This is feasible as a contained feature, at an estimated 6–9 hours including tests. It touches the cart, which is the most safety-critical area, so it waits for approval and is not built in this milestone.

**Minimal secure design:**
- **Invitation.** `group_orders(id, host_user_id, restaurant_id, status, version, budget_per_person_paise?, max_total_paise?, expires_at)`. Invitations are `group_invites(token_hash, group_id, expires_at, revoked_at, max_uses)`. Each invitation is a random 256-bit token stored as SHA-256, like auth tokens, and expires after 2 h by default. The host can revoke it.
- **Participants.** `group_members(group_id, user_id, joined_at)`. Every participant has their own account, guest or full, and their own profile.
- **Each participant's own rules.** Each member's lines are checked with `evaluateDish` against *that member's* diet and allergens when added and again at checkout. A dish is never checked against someone else's profile.
- **Shared cart.**
  - Lines are `group_cart_items(group_id, member_id, dish_id, qty)`, and a member edits only their own lines.
  - A version is bumped on every change; edits carry `expected_version` and get a conflict if it is stale.
  - Edits use the same row locks and lock order as today's cart, with one restaurant per group.
- **Host-controlled approval.**
  - Only the host can preview and place the order.
  - The preview binds to the group version, and any later edit invalidates it.
  - Existing budget, ₹2,000 and confirmation rules apply to the group total.
  - A per-person budget is enforced on each member's lines.
- **Ending a group.** Expiry or revocation freezes the group, and members can no longer edit. Order placement snapshots every member's lines immutably.
- **Isolation.**
  - Members see only the group cart: names, dishes and their own line details. Nobody sees another member's profile or orders.
  - MCP tools stay single-user; group ordering is a web feature.

**Risk.** It needs new tables, concurrency tests and UI. Adding it before the 27 December freeze would put the verified checkout at risk.
