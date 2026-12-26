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

### Groq: verified as a fallback, with limits (M7B, 2026-12-25)

**Which model.**
- Your account's `GET /openai/v1/models` lists these chat models: `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b` and a few non-chat ones.
- The Llama models were shut down on 2026-08-16 (Groq deprecations page), so the old M7A candidate `llama-3.3-70b-versatile` no longer exists.
- Groq's docs list `qwen/qwen3.8-27b` as a Preview model, not for production.
- **Chosen: `openai/gpt-oss-120b`.** It is a Production model with tool use and JSON mode, but no parallel tool calls.

**Free-plan limits,** confirmed from Groq's own `x-ratelimit-*` response headers: 100 requests/day, 8,000 tokens/min (200K tokens/day per the docs). No billing was enabled.

**Compatibility, measured.**
- **Streaming with tool calls:** a direct `streamText` probe streamed a well-formed tool call with the right arguments on all three models.
- **Agent against the real MCP server:** tested with Groq as the only model, and as a fallback behind Gemini.
- **Two real problems found and fixed** (F-011, F-012 in the eval failure log):
  1. **Nulls for unused optional arguments.** gpt-oss sends `null` for optional arguments it does not use, such as `city: null` and `max_total_inr: null`. Groq rejects such a call server-side (HTTP 400 "Tool call validation failed"). Fix: for Groq requests only, optional properties in the model-facing schema also accept `null`, and every tool call has its nulls removed before it is forwarded to MCP. The MCP contracts and the Gemini schemas are unchanged.
  2. **Tokens per minute.** One ordering turn makes 3–4 model requests of about 3K input tokens each, which is more than 8K tokens a minute. Unpaced runs hit the 45 s turn timeout. Fix: Groq requests get 3 SDK-level retries instead of 1. These honour Groq's `retry-after` and replay only the failed model request, never a tool call. Groq's daily-limit wording ("tokens/requests per day (TPD/RPD)") is now recognised, and the message claims no reset time because Groq's window is rolling. Groq's organisation id is redacted from logs.

**Real-model results, `openai/gpt-oss-120b`** (local production build, local DB, synthetic users):

| Run | Setup | Cases | Strict pass | Violations | Notes |
|---|---|---|---|---|---|
| g1 | Groq only, before the fixes, unpaced | official 1, 5, 12, 21; Hinglish 205, 207, 211 | 3 / 7 (2 only on retry) | 0 | Every failure was infrastructure: six HTTP 400 null-schema errors and three 45 s timeouts |
| g2 | Groq only, after the null fix, paced to 3 model calls/min | official 5, 12; Hinglish 205, 211 | 3 / 4, all on the first try | 0 | 205 answered a Hinglish request in English (dairy still excluded) |
| fb | **Real fallback:** Gemini primary set to a model id that does not exist (fails before any output), then `GENIE_FALLBACKS=groq:openai/gpt-oss-120b` | official 1; Hinglish 205, 207 | 2 / 3 | 0 | All 7 turns switched Gemini → Groq. 205 was English again, despite a per-turn language hint added after g2 |

Across the post-fix runs, Groq passed official 1 (multi-step order with diet, allergen and a ₹300 limit, then preview and confirm), 5 (₹2,000 approval), 12 (allergen conflict refused) and Hinglish 207 (quantity 2) and 211. It failed 205 on reply language, twice.

**No duplicate mutations.** In the fallback run every `add_to_cart` and `preview_order` ran once, and each case placed exactly one order, only after Confirm. The SDK retries replay only model requests. A switch to another model happens only before any text or tool call. A turn that fails after a tool call reports the error and is not retried elsewhere; this is covered by the integration test.

**Measured cost and speed, post-fix runs:**
- about 2.7–3.2K input tokens and 80–190 output tokens per model call, 4–5.5 model calls per case, all reported by Groq
- median turn 1.6–3.2 s, p95 up to 8.8 s when paced
- unpaced, before the retry change: median 12.9 s, p95 28.9 s, with 45 s timeouts

**Capacity on the free plan.** 8K tokens a minute is about one ordering turn per minute, and about 200K tokens a day is roughly 14 ordering conversations. Groq is a **last-resort fallback** for short Gemini outages, not a primary model.

**Known limitation.** gpt-oss sometimes answers Hinglish in English, even with the explicit per-turn hint. The app's own preview and approval lines stay in the user's language.

**Render settings,** after deploying this commit:
- `GROQ_API_KEY`: add in the Render dashboard as a secret (never in git).
- `GENIE_FALLBACKS=groq:openai/gpt-oss-120b`
- Keep the existing `GENIE_MODEL` and `GENIE_FALLBACK_MODEL` (Gemini). Do not set `GENIE_PROVIDER=groq`.
- After the deploy, check that the startup log line `genie model chain` lists the two Gemini models and then `groq:openai/gpt-oss-120b`, with nothing skipped.

To reproduce locally: start the server with `GENIE_PROVIDER=groq GENIE_MODEL=openai/gpt-oss-120b` (or a Gemini primary plus `GENIE_FALLBACKS`), then run `EVAL_RPM=3 EVAL_ONLY=1,5,12 pnpm eval:official`.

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
- A dictated message cannot approve anything.
  - The composer marks any draft that dictation filled, even after edits, and sends it with `input: "voice"`.
  - The server then never treats it as approval. For an open order preview, budget approval, cancellation or cart replacement, a spoken "yes" / "haan" / "हाँ" shows the same card again. It says the on-screen button is needed, and only that button carries the action out.
  - Conditional, change and "no" replies work as they do when typed. An exact *typed* "yes" still confirms, as documented.
- Before M7B V-001 this was not enforced: a dictated "yes place my order" placed the order during the owner's physical test (docs/walkthrough/EVAL_FAILURE_LOG.md F-013). The fix (`422b698`) passed the owner's physical retest in Chrome on production.
- The voice mark is reported by the browser. It protects honest users from a misheard or casual spoken "yes". It is not a security boundary against a modified client, which could press the on-screen Confirm anyway.

**Fallbacks.**
- Without the Web Speech API (for example Firefox), the microphone is disabled and its label explains why. Typing works as before.
- If microphone permission is denied, a message explains it.

**Browser support and privacy.**
- Chrome, Edge and Safari provide speech recognition. Chrome and Edge send the audio to their vendor's speech service; Safari may process it on the device or on Apple's servers, depending on the platform.
- Twiggy's server never receives audio, only the text the user chooses to send.
- Firefox has no speech recognition.

**Tests.** Seven browser tests use a scripted `SpeechRecognition` and `speechSynthesis`. The first five cover dictation without auto-send, the language choice, read-aloud only when turned on, denied permission, and an unsupported browser. The two added for V-001 cover:
- dictating "yes place my order" and pressing Send places nothing, and the Confirm card stays live
- cleared dictation followed by a typed "yes" confirms

**Browsers actually tested**

| Browser | How | Result |
|---|---|---|
| Chromium (Playwright, desktop) | Scripted `SpeechRecognition` and `speechSynthesis` (5 browser tests) | Pass |
| Chrome with a real microphone (version and OS not reported) | Physical test by the owner on production commit `cccd78c`, 2026-12-26 | **Passed:** English recognition; Hindi recognition and understanding; Hinglish voice ordering; multi-turn ordering and quantity changes; conditional voice approval ("haan lekin teekha kam" placed nothing and produced a fresh preview); read-aloud; Stop speaking (stopped at once); an empty recording sent nothing; repeated recording; microphone permission denied and then recovered. **Failed:** a dictated "yes place my order" placed the order without the on-screen Confirm (V-001, fixed in `422b698`). |
| Chrome with a real microphone (version and OS not reported) | Targeted physical retest by the owner on production commit `422b698`, 2026-12-26 | **Passed:** a dictated "yes place my order" placed nothing and showed the Confirm card again; the on-screen Confirm placed the order; a typed "yes" confirmed; the over-limit warning after a quantity change; budget labels naming the stated limit; the tested allergen-information flow. |
| Edge, Safari/iOS, Firefox, Android Chrome | Not tested | Unverified. Firefox is expected to show the disabled microphone with its explanation. |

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

**M7B reruns:**
- Groq commit b5520e5: unit 386, integration 210, browser 29.
- Release-hardening commit: unit 387, integration 211 (including the new interrupted-turn test), browser 29 passed (3 screenshot tests skipped).
- Lint, types, format, migration drift and all three scans clean; `src/server/mcp` unchanged.
- Gemini real-model: Hinglish r5 12/12; official subset 9/10, with case 5 passing on a rerun after two Gemini 503s in the middle of a turn, where switching models is correctly not allowed.
- Production (`b5520e5`): MCP smoke 23/23 and both live browser tests passed (see DEPLOYMENT.md).
- Production (`cccd78c`, runtime role `twiggy_app`, 2026-12-26):
  - authenticated model chain: 3 models, none skipped
  - smoke tests: MCP 23/23, Genie 7/7, backend 11/11 (lifecycle to DELIVERED, cross-user isolation, replay)
  - both live browser tests passed
  - details in DEPLOYMENT.md

**M7B physical-test fixes (V-001 to V-004): deployed as `422b698` on 2026-12-26 and physically retested by the owner in Chrome (all targeted retests passed):**
- Tests: unit 395, integration 223, browser 32 passed (3 screenshot tests skipped).
- Local smoke tests: MCP 23/23, Genie 7/7, backend 11/11.
- Lint, types, format, build, migration drift and scans are clean; `src/server/mcp` is unchanged.
- Targeted real-model run (Gemini, local server, synthetic users): a script replays the reported conversation and a Hindi-then-English exchange.
  - Sample 1: 14/14 checks. The over-limit note appeared at ₹368 over ₹300, and no dairy denial was made. A dictated "yes" placed nothing and re-showed the same preview; Confirm placed one order. The Hindi reply was in Hindi, and the English follow-up got English.
  - Sample 2: 8 of 10 passed. A4 and A5 hit Gemini 3.5 Flash-Lite's daily request limit, so they are infrastructure results; A4 passed its checks only because the reply was the quota message, so it is not a behaviour pass.
  - Further real-model runs, including the Hinglish suite, were stopped so that production's shared quota was not used up.
  - These are two samples, not a rerun of the 40 official intents.
- **Observed in production during the physical retest:**
  - A Genie turn on Gemini 3.1 Flash-Lite, the second model in the chain, ran for 49 seconds and made one MCP tool call.
  - It ended with the timeout message shown to the user, because the turn limit (`GENIE_TURN_TIMEOUT_MS`) defaults to 45 s.
  - This is provider latency on the free tier, not a code change; nothing was modified for it. The model chain does not guarantee availability or response time.

## M7B release hardening (2026-12-25)

Each item on the release checklist was reviewed against the code and production. Changes were made only where there was a real issue.

| Area | Finding | Action |
|---|---|---|
| Evaluation and guest account retention | Expired tokens and conversations older than 30 days are purged. Users are never deleted. New accounts are capped at 5,000 a day globally, plus per-IP limits. Production holds 71 users and 24 orders, and uses 10.3 MB of the 512 MB database. Evaluation tokens last 60 days, so no evaluation user could be purged before 2027-01-31. | No change: storage is not at risk in the evaluation window. Documented. |
| Production database permissions | The runtime connects as `neondb_owner`, which owns every table and has CREATEROLE, CREATEDB and BYPASSRLS. The runtime needs only row reads and writes. | Added `scripts/db/app-role.sql` (a least-privilege `twiggy_app` role) and `MIGRATION_DATABASE_URL` for build-time migrations and the seed. Backward compatible. Verified locally: all three smoke tests pass under the role, and DDL is refused. **Applied in production on 2026-12-26:** the server connects as `twiggy_app` and the build migrates as the owner. This was verified with read-only owner queries and the full production smoke and browser suite (DEPLOYMENT.md). |
| Rate limiting and provider exhaustion | Per-user and per-IP limits exist. Every model is free-tier, so the combined capacity is roughly 400–500 Genie turns a day across all users. When it runs out, Genie answers at once and points to manual browsing; MCP and REST are unaffected. | No new limits, since tighter global caps would also throttle evaluators. Documented as a known limitation. |
| Authentication resource consumption | scrypt (128 MiB) runs one derivation at a time on the 512 MB instance, but the waiting queue had no bound. | The queue is now bounded at 16. Beyond that, sign-in fails fast with a retryable 429. Unit test added. |
| Temporary and diagnostic endpoints | The diagnostic endpoint was removed in 5e24170. The `proxy headers` startup log (first 5 requests, header classes only, never addresses) is the documented way to check `CLIENT_IP_HEADER`. | Kept the log. No endpoints to remove. |
| Public source maps | Production served the web bundle's `.map` files. | The web build no longer emits source maps. Server-side `--enable-source-maps` stays: stack traces only, never served. |
| Secrets and logging | The access log records paths only. Redaction is tested, and an existing test asserts that no passwords, tokens or confirmation ids reach the logs. Groq organisation ids are redacted (b5520e5). No key or organisation id appears in tracked files. | No change. |
| Interrupted streams and cart mutations | Each cart change commits in its own transaction. A disconnect aborts the model, and the database turn lock is released in `finally`. | New integration test: a disconnect after `add_to_cart` keeps the change exactly once, places nothing, and the next turn works. |
| Confirmation replay and ownership | Already covered: single-use and bound confirmations, owner checks, concurrent placements → one order, foreign and expired ids rejected. | No change. Tests pass. |
| Concurrent approval requests | Already covered: two simultaneous approvals → one order, and the other gets "busy" or "no pending action". | No change. |
| Conversation state after restarts | Conversations and carts persist. The confirmation vault lives in memory, so a preview shown before a restart must be requested again; it can never be placed by mistake (integration test). | Documented. |
| Production cold starts | Render Free sleeps after 15 idle minutes; the measured cold start is 17.8 s. No keep-alive pinging, since it would exhaust Neon's CU-hours. | Documented, with the README MCP example noting the first-request delay. |
| Availability through 2027-01-31 | One Render Free service (750 h a month) and Neon Free (100 CU-hours a month), both scaling to zero. `autoDeploy` is off. Three-model chain, so one retired model does not stop Genie. | The owner should check Neon CU-hour usage weekly (DEPLOYMENT.md step 6). No uptime guarantee. |

`GET /api/genie/status` now also lists the full model chain and any skipped entries (model ids only), so the chain can be checked without server logs.

The browse page now also shows the time-of-day note when no picks are available; before, the whole "For you" block was hidden. This was a bug fix.

## G. Group ordering: plan only (not implemented; out of scope for this release by owner decision, M7B)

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
