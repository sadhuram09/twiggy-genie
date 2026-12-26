# A1 — Independent repository audit: remediation record

- **Audited commit:** `57ce832` (repository head). Production at the time ran `422b698`; `57ce832` adds documentation only, so the code audited is the code in production.
- **Remediation commits:**
  - `40770b7`: A1-FIX.
  - The final release candidate: A1 closure, recorded below, with A2 in `A2_SECURITY_AUDIT.md`.
  - Neither is deployed; deployment waits for the owner's approval.
- **Scope:** findings A1-01 to A1-14 from the independent audit. Each was reproduced or refuted independently, from the code and with tests, before anything was changed.
- **Out of scope (unchanged):**
  - the eight MCP tool contracts (`src/server/mcp/` has no diff)
  - the eval-token endpoint
  - the database schema (no migration)
  - group ordering and weather

**Method:**
1. For each finding, a regression test was written first, against an isolated local PostgreSQL (`twiggy_test`, `twiggy_e2e`).
2. The test was run against the unfixed code. Every test listed below as *fails before* was seen to fail on the old code, by restoring that code temporarily.
3. Then the fix was made.

Deterministic tests come first. A small real-model check runs at the end (§ Real-model check).

## Summary

| ID | Classification | Severity (actual impact) | Status |
| --- | --- | --- | --- |
| A1-01 Approval classifier | Confirmed | High | Fixed |
| A1-02 Spending-limit synchronisation | Confirmed | High | Fixed |
| A1-03 Spending-limit interpretation | Confirmed | Medium | Fixed |
| A1-04 Temporary restrictions | Confirmed | High | Fixed (scoped to the Genie conversation; disclosed) |
| A1-05 Allergen claim correctness | Confirmed | Medium–High | Fixed (pattern-based; limits below) |
| A1-06 Unknown mutation outcomes | Partially confirmed | Medium | Fixed |
| A1-07 Stale approvals | Partially confirmed (cart replacement); budget approvals were already bound by the server (expected behaviour) | Medium | Fixed |
| A1-08 Lease expiry / stale lock release | Confirmed | Medium–Low | Fixed |
| A1-09 Global AI quota / concurrency | Partially confirmed (no global concurrency cap) | Medium (availability) | Cap added; global daily budget deferred |
| A1-10 Provider failure after read-only calls | Confirmed | Low–Medium | Fixed |
| A1-11 Text address without coordinates | Confirmed | Low (misleading label) | Fixed |
| A1-12 Menu vs spending limit | Confirmed | Low–Medium | Fixed |
| A1-13 Allergen/city normalisation, malformed input | Partially confirmed (usability, fail-safe) | Low | Fixed (aliases); Devanagari allergen input deferred |
| A1-14 Evaluation aggregation across retries | Confirmed | Low (reporting integrity) | Fixed (new fields; history untouched) |

No finding was rejected outright. Some parts of findings turned out to be expected behaviour, and these are recorded under each finding.

## P0

### A1-01 — Approval classifier approved questions and other actions' words

**Reproduction.** `classifyReply` was called directly with each phrase while an action was pending.
- With a final preview pending, the old classifier approved:
  - "is my order confirmed"
  - "is it confirmed"
  - "do i confirm"
  - "yes 🤔"
  - "yes ❓"
  - and also "is it ok", "is that correct" and "ok 👍"
- "place my order" approved a pending **cancellation** or **cart replacement**.

**Impact.** A typed question placed the previewed order. The order matched the preview card the user had seen, but the user had not decided to place it. A typed "place my order" could also cancel an order or replace a cart. The dictated-voice restriction (V-001) was not affected.

**Root cause.**
- Approval allowed any reply made only of words from one shared list (`yes ok is it my order confirm place …`), which contained one "affirmative core" word.
- Question structure, emoji and punctuation were never examined.
- The word list was not specific to the pending action.

**Fix** (`src/server/genie/approval.ts`). Recognition is now conservative and specific to the action. A reply counts as approval only when every word belongs to the shared affirmatives or that action's own words, and at least one core word is present. Anything else is never approval:
- a question: `?`, or a leading question word in English or Hinglish ("is", "do I", "kya" and so on)
- any character outside plain letters, digits and simple punctuation, which covers emoji
- a condition ("if", "agar", "lekin" and so on)
- words that change the action

Unchanged: valid typed yes, haan and हाँ; "do it"; "confirm order"; the confirmation buttons; and the rule that dictated approvals never act.

Side finding: "yes replace" was classified as *modify* for a pending replacement (safe, but unusable). It now approves the replacement.

**Tests.**
- Unit (`tests/unit/genie.test.ts`): 13 question or ambiguous phrases across all four pending kinds; action-specific words. 10 of these 14 tests failed before the fix.
- Integration (`genie-agent.db.test.ts`, "A1-01"):
  - each audit phrase with a preview open places no order
  - "place my order" with a cancellation pending leaves the order PLACED, and the action then rejects with `NO_PENDING_ACTION`
  - "place my order" or "is it confirmed" leaves the replacement unapplied
  - plain typed approvals still replace, preview and place
  - all 8 tests fail before the fix.

## P1

### A1-02 — Two spending limits: the conversation's and the cart's

**Reproduction.** The integration tests failed before the fix:
- "under 300" in chat left the cart's order limit at `null`. Nothing at the cart refused a total above ₹300 until Genie itself previewed.
- A second conversation, the cart panel's Review order, and an external MCP checkout as the same user did not see the chat limit.
- A limit changed in the cart panel was not seen by the conversation.

**Root cause.**
- `extractSpendingLimit` wrote only `state.limit_inr`, per conversation.
- The cart limit (`carts.explicit_limit_paise`) was set only when Genie previewed with `max_total_inr`.

**Fix — one authoritative limit, server-side.** The cart's order limit is the limit; the conversation follows it.
- At the start of every turn and every Review order, `#syncLimit` reads the cart (a trusted `view_cart` call) and adopts its limit.
- A limit stated in the user's own words is written to the cart through a trusted dependency (`setSpendingLimit`), which the model cannot call.
- Chat can lower or set the limit but never raise it. A higher amount keeps the cart limit, and the reply says how to change it in the cart panel. Only the user, in the app, can raise it.
- The limit is cleared after placement, as before, so the next order starts free.
- A limit lowered below what the cart already holds is said at once, using the V-003 note.
- A cart change refused for the limit (`BUDGET_EXCEEDED`) is stated from the server's reason, so a model's "done, the quantity is now 2" can never stand.

**Behaviour change: stronger, not weaker.**
- V-003 test: under a stated ₹300 limit, "make it two" (₹368) used to change the cart and then warn. Now the server refuses the change at once.
- E2E test "a limit stated in chat is a hard limit": now asserts the panel shows the cart order limit, and that the Increase button is refused by the server.
- Both tests were updated to these semantics. No assertion was weakened.

**Tests.**
- Integration "A1-02": 3 tests, all failing before the fix:
  - the limit reaches the cart, and checkout above it is refused
  - another conversation, the cart panel, and the state after checkout all follow
  - chat can lower but not raise
- Integration "a limit lowered below the cart already in it is said at once".

### A1-03 — Spending limits in Hindi, spoken numbers, conflicts, negation, decimals

**Reproduction.** The old parser:
- returned no limit for "मुझे 300 के अंदर मसाला डोसा दिखाओ", "300 रुपये तक", "under three hundred", "budget two fifty", "under 2k" and "under 45 minutes and 300 rupees"
- returned the **first** amount for "under 300 or maybe 500" and for "budget 300, no wait 500"
- returned 300 for the negated "not under 300", for "within 300 metres" and for "under 300 calories"

**Root cause.** The patterns were English and ASCII-only, with no number words. The first match won, and there was no notion of negation, units or conflict.

**Fix** (`parseSpendingLimit` in `approval.ts`). It returns `none`, `limit` or `ambiguous`:
- Devanagari digits and Hindi limit phrases are read: के अंदर, से कम, तक, सौ, हज़ार.
- English number words, Indian spoken pairs ("two fifty" = 250), Hindi number words ("teen sau") and "2k" / "1.5k" are read.
- Decimals are rounded **down**, which is stricter.
- Time, distance, weight and calorie units are not money.
- A range takes its upper bound.
- A negated amount, or two different amounts, is `ambiguous`. The limit is left unchanged and Genie asks for one amount, in a fixed sentence.

Every limit read this way becomes the server-enforced cart limit (A1-02).

**Tests.**
- Unit (`genie.test.ts`): 14 limits, 5 non-limits, 5 ambiguous cases. 18 failed on the old parser.
- Integration "A1-03":
  - a Devanagari or spoken limit becomes the cart limit, and searches are capped by it
  - conflicting or negated amounts change nothing and ask
  - both fail before the fix.

### A1-04 — Allergens and stricter diets said in chat were protected only by the model

**Reproduction.** The profile had no dairy rule, and the user said "I'm allergic to dairy". Before the fix:
- A dairy dish was still offered on menu cards and could be added.
- A dish added in the cart panel passed Review order and chat checkout.

The integration tests failed before the fix.

**Root cause.** Nothing stored a restriction stated in chat. Search, cart and checkout apply only the saved profile. The model's memory was the only protection, and nothing told the user so.

**Fix — narrow and honest** (`src/server/genie/restrictions.ts`, agent hooks):
- **Recording.** Allergens and a stricter diet stated in the user's own words are stored in the conversation's trusted state (`state.restrictions`). They only ever tighten. Recognised:
  - English, Hinglish and Hindi phrasing: "allergic to", "can't eat", "avoid", "X se allergy", "मूंगफली से एलर्जी", "dairy nahi kha sakta"
  - vegetarian, Jain, eggetarian and vegan statements
  - a bare "nut", which counts as both peanut and tree nuts
- **Enforcement**, with the profile's own rule engine (`evaluateDish`, through the read-only `restrictionConflicts` service). Model memory plays no part:
  - searches get `exclude_allergens` and `diet_filter`
  - search and menu dishes that conflict are marked incompatible, so they never become cards or "recent items"
  - `add_to_cart`, `preview_order`, Review order and final placement are refused while the cart holds a conflicting dish
  - items shown before the restriction was stated are re-checked
- **Unrecorded allergens.** Allergens the catalogue does not record (fish, sesame, mustard) are `ALLERGEN_UNVERIFIABLE`, so they block rather than pass.
- **Fail-closed.** If the check cannot run, the change is refused.
- **Disclosure.** A fixed sentence tells the user:
  - the restriction applies to this conversation only
  - it is not in their profile, so other conversations, the rest of the app and MCP clients do not apply it
  - adding it in Settings protects every order
  - for an unrecorded allergen, the catalogue cannot confirm any dish is free of it, so Genie cannot check out while it applies

**Found during the real-model check and fixed before commit.** "Is it dairy free?" (a question *about* a dish) had been read as a restriction. That blocked a later preview. In a question, "X-free" and "without X" are now not restrictions; explicit statements still are. A unit test covers it.

**Tests.**
- Unit `tests/unit/restrictions.test.ts`: 20 tests, including the question case.
- Integration "A1-04":
  - menus, adds and later turns
  - a dish added outside Genie is caught at preview, by button and by chat
  - an unrecorded allergen blocks every add
  - 3 of these fail before the fix
- "A restriction said while a preview waits leaves nothing to approve" already passed before: any non-approval reply invalidates the pending action. It is kept as a regression guard.

**Closed in the final release (see A1 closure).** Genie now offers to save the restriction to the profile, and does so only on explicit approval. Once saved, every channel enforces it. If the user declines, it stays conversation-only, and the notice says so.

### A1-05 — Allergen claims: dish names as keys, Hindi, and wrong text shown before the correction

**Reproduction.**
- Two dishes with the same name, one recording dairy: the later fact overwrote the earlier one, so "no recorded dairy" about the dairy dish was not corrected.
- "इसमें डेयरी नहीं है" was not recognised.
- A false denial streamed to the screen and to speech before the V-002 correction was appended (a known limitation of F-014).

Unit and integration tests fail before the fix.

**Root cause.**
- `collectAllergenFacts` keyed facts by lower-case name.
- The patterns used ASCII `\b`, which does not work in Devanagari, and had no Hindi terms.
- The check ran only after the whole reply had streamed.

**Fix** (`allergen-claims.ts`, the agent's stream loop):
1. Facts are keyed by the stable dish id. Matching by name considers every dish with that name, and the correction names the id when names collide.
2. Hindi terms and denials are recognised (नहीं, बिना, मुक्त, रहित), with Unicode-aware boundaries.
3. `AllergenClaimGate` holds the model's stream back by one sentence. A sentence claiming an allergen is absent is shown only if the catalogue backs it: it names a dish, says "recorded" or "listed", and no dish of that name records the allergen. Otherwise:
   - a contradicted claim is **replaced** by the catalogue's recorded allergens
   - an unchecked claim is replaced by a fixed caveat

   Questions pass. Only what passes reaches the screen, speech and stored history.

The V-002 integration test that asserted the false text *did* stream now asserts that it does not.

**Tests.**
- Unit: duplicate names, Hindi denials, the gate across split chunks, and unchecked versus backed claims. 3 fail before the fix, and the duplicate-name test also fails with name keys.
- Integration: a same-named dish elsewhere, and a Hindi denial. Both fail before the fix, along with the updated V-002 test.

**Remaining limits.**
- Pattern-based: a claim phrased outside the patterns ("safe for your allergy") is not caught.
- No real-world allergen guarantee is made. The catalogue's records may be incomplete, and cross-contact is not recorded.
- The gate adds up to one sentence of streaming delay.

### A1-06 — Unknown mutation outcomes

**Reproduction.**
- A placement that committed while both replies were lost (two `TIMEOUT`s) answered "Nothing was ordered: …". The order existed, and the confirmation had been removed from the vault, so the user had no safe retry.
- A lost `add_to_cart` reply gave no fixed statement of the real cart.
- In the browser, a connection reset before the first event showed "Could not reach Twiggy" with **Try again**, even when the server had processed the message. Resending could repeat a cart change.

Integration and browser tests reproduce each case.

**Partially confirmed.** A single lost placement reply was already handled correctly: place_order is idempotent per confirmation, and the existing retry returns the same order with `replayed: true`. That test passed before the fix and is kept.

**Fix.**
- **Placement.** If the outcome is still unknown after the retry, Genie never says nothing was ordered. It puts the same confirmation back, shows the same preview card again, and says the outcome is unknown. Pressing Confirm again returns the existing order (replay) or places it once.
- **Cart change.** A cart change with an unknown outcome ends with a fixed sentence: the change was not repeated, and here is the cart as read afterwards.
- **Browser.** On a transport failure before any event, the browser asks the server whether the message was stored. If it was, or if that is unknown, there is no one-click resend: the message says so and points to the cart and the conversation.
- **Test hook.** The test harness gained fault injection (`faults.lostPlaceReplies`, `faults.lostAddReplies`). The request takes effect and only the reply is lost.

**Tests.**
- Integration "A1-06":
  - one lost reply (passed before; kept)
  - every reply lost (fails before)
  - a lost add reply (fails before)
- Browser `resilience.spec.ts`, "a connection dropped after Genie took the message offers no blind resend" (fails before).

### A1-07 — Stale approvals

**Reproduction.** A replacement was pending, and the cart then changed in another tab or conversation. "yes replace the cart" replaced the *changed* cart, removing items the user had never been asked about. The integration test fails before the fix.

**Expected behaviour (verified, not changed).** Budget and ₹2,000 approvals were already bound by the server. An acknowledgement counts only against a pending challenge issued for the exact cart version, profile version, lines, address and total. A changed cart therefore makes the next preview ask again. A new integration test confirms this.

Final previews are bound to the cart version by the confirmation (`PREVIEW_STALE`), as before.

**Fix.** The replacement question records the cart version it was asked about. On approval, Genie replaces through a trusted dependency (`replaceCart`). That calls the cart service's `mutate` with an internal `expectedVersion`, which is checked under the cart's row lock, so the check is atomic. If the version has changed, nothing is changed, the user is told, and the current cart is shown.

`expectedVersion` is not part of any request schema, so the MCP and REST contracts are unchanged. A replacement without a recorded version is refused.

**Tests.** Integration "A1-07": the replacement after a concurrent change (fails before), and the budget approval after a concurrent change (verification).

## P2 (timeboxed)

- **A1-08 — confirmed.**
  - **Problem:** `release()` cleared the turn lock unconditionally, so a turn that outlived its lease freed a later turn's lock. Leases (30 s for actions) were also shorter than a placement can take (two MCP calls at 20 s each, plus a read).
  - **Fix:** release is bound to the lease value taken by `lock()`. Leases are 90 s for actions and the turn timeout plus 75 s for turns. Saving state was already optimistic, keyed by version.
  - **Test:** "A1-08" fails before the fix.
  - **Deferred:** lease renewal (a heartbeat).
- **A1-09 — partially confirmed.**
  - **Problem:** there was a per-user hourly limit and a per-conversation lock, but no global control. Per-model daily exhaustion is already tracked and skipped.
  - **Fix:** a per-process cap on concurrent model turns (`GENIE_MAX_CONCURRENT_TURNS`, default 8). Beyond it, a turn is refused at once with a recoverable "busy" reply and no model call.
  - **Test:** "A1-09" fails before the fix.
  - **Deferred:** a global daily AI budget, and limits on guest-account creation, because they could lock out evaluators and need an owner decision. The cap is per process (the deployment runs one instance).
- **A1-10 — confirmed.**
  - **Problem:** the fallback model was used only when no tool had been called, so a rate limit after a search ended the turn.
  - **Fix:** read-only calls (search, menu, cart, tracking) no longer block the fallback. Any other call, a pending action, or text already shown still does.
  - **Tests:** "A1-10", where the read-only case fails before the fix, plus a guard that a cart change still blocks the fallback.
- **A1-11 — confirmed.**
  - **Problem:** an address saved without coordinates was ignored, and the profile and orders said "Assumed centre of … (no delivery address saved)".
  - **Fix:** the saved label and text are kept. Only the delivery-time estimate uses the city centre, and it stays disclosed (`city_centre_assumed`, `simulated: true`).
  - **Test:** "A1-11" fails before the fix.
- **A1-12 — confirmed.**
  - **Problem:** under a stated limit, a menu offered dishes priced above it as cards. Searches were already capped; menus have no price argument in the contract.
  - **Fix:** menu dishes above the limit are marked `ABOVE_SPENDING_LIMIT` and withheld from cards.
  - **Test:** "A1-12" fails before the fix.
  - Suggestions already used the cart limit, which is now the chat limit too (A1-02).
- **A1-13 — partially confirmed.**
  - **Expected behaviour:** unknown allergen terms are never dropped. They become "unverifiable" and block, which is safe. Cities, diets and malformed allergen terms are rejected with explicit messages.
  - **Problem:** common spellings ("soya bean", "shell fish", "crustaceans", "cashew nuts", "gluten-free", "nut-free", "sesame seeds") were unrecognised, so every dish was blocked for that user.
  - **Fix:** aliases mapping each spelling to the same recorded token as the plain word.
  - **Test:** unit tests, 8 of which fail before the fix.
  - **Deferred:** Devanagari allergen terms in the profile. They are rejected with an explicit error, not dropped. Accepting them needs a reviewed alias table.
- **A1-14 — confirmed.**
  - **Problem:** the run summary in `scripts/eval/official.ts` counted only the final attempt of each case. Violations (including any order), latency, tokens, cost and tool calls from attempts retried after INFRA were left out of the summary. They remained in the raw file.
  - **Fix:** the existing fields keep their meaning, so historical files stay comparable. New `all_attempts` and `retried_attempts` totals come from `scripts/eval/aggregate.ts`. Token totals are never invented when the provider did not report them.
  - **Test:** unit tests.
  - **Not done:** no historical result file was rewritten, and no evaluation was rerun.

## Files changed

- **Server:**
  - `src/server/genie/approval.ts`: classifier, `parseSpendingLimit`
  - `src/server/genie/agent.ts`: limit sync, restrictions, claim gate, unknown outcomes, version-bound replacement, lease constants, concurrency cap, fallback rule, menu over-limit marking
  - `src/server/genie/allergen-claims.ts`
  - `src/server/genie/restrictions.ts` (new)
  - `src/server/genie/state.ts`: `restrictions`, and the replacement's `cart_version`, both defaulted, so stored conversations still parse
  - `src/server/genie/store.ts`: lease-bound release
  - `src/server/genie/prompt.ts`: restrictions in the trusted context
  - `src/server/commerce/cart.ts`: internal `expectedVersion`
  - `src/server/commerce/suggestions.ts`: `restrictionConflicts`, `profileRestrictions`
  - `src/server/commerce/profile.ts`: A1-11
  - `src/server/domain/allergens.ts`: aliases
  - `src/server/config.ts`, `src/server/start.ts`: wiring and `GENIE_MAX_CONCURRENT_TURNS`
- **Web:** `src/web/components/Chat.tsx` (delivery check before a resend).
- **Evaluation:** `scripts/eval/aggregate.ts` (new), `scripts/eval/official.ts`.
- **Tests:**
  - `tests/unit/genie.test.ts`, `allergen-claims.test.ts`, `restrictions.test.ts` (new), `eval-aggregate.test.ts` (new), `domain/allergens.test.ts`
  - `tests/integration/genie-agent.db.test.ts`, `commerce-harness.ts` (new dependencies, fault injection)
  - `tests/e2e/ordering.spec.ts`, `resilience.spec.ts`
- **Docs:** this file, `docs/walkthrough/EVAL_FAILURE_LOG.md`, `docs/DEVELOPMENT.md`, `.env.example`.

## Verification (local, isolated databases)

**Test counts:**

| Gate | Before (`422b698`) | After |
| --- | --- | --- |
| Unit | 395 | 467 passed |
| Integration (PostgreSQL 16) | 223 | 254 passed |
| Browser (Playwright, Chromium) | 32 passed, 3 skipped | 33 passed, 3 skipped |

**Static checks and scans, all passing:**
- typecheck, lint, format and build
- `db:check`
- dataset checksum verification
- secretlint
- restricted-content and brief 8-gram scans: 0 hits

**Smoke tests against a local production build** (local database, real model):
- MCP: 23 of 23
- backend lifecycle: 11 of 11
- Genie: 7 of 7, which is one real model message

`src/server/mcp/` has no diff.

### Real-model check (new, separate from all earlier results)

- **What it is:** a targeted script against a local production build. It used the local database, synthetic users and Gemini 3.5 Flash-Lite, on 2026-12-26 at about 09:20 UTC. It makes eight turns across three users. It is **not an official evaluation**: it does not rerun the 40 intents and does not change any earlier result.
- **Run 1:** 8 of 9 checks. The miss was a real defect in the new A1-04 detection ("is it dairy free?" taken as a restriction, which blocked the preview).
- **Run 2, after the fix:** 9 of 9 checks:
  - Devanagari limit → cart limit ₹300, with every card within it
  - chat-only peanut allergy acknowledged as conversation-only, with no card or cart line recording peanut
  - the dairy question answered without an unchecked denial
  - preview shown
  - "is my order confirmed?" placed nothing
- **Logs:** raw logs are kept locally under `.tmp/a1-regress/` and are not published.

## Remaining limitations

- **Temporary restrictions** are enforced only inside the Genie conversation where they were said, and the user is told so. Pattern-based detection can miss unusual phrasing; saving the restriction in the profile remains the complete protection.
- **The allergen gate** catches absence claims that match its patterns in English, Hinglish and Hindi. It does not judge other claims. Catalogue records may be incomplete, and cross-contact is not recorded; Genie makes no real-world guarantee.
- **Spending-limit parsing** covers common English, Hinglish and Hindi forms. Anything it cannot read is not a limit; the cart panel's Order limit is always available.
- **The concurrency cap** is per process. There is no global daily AI budget.
- **The turn lock** has a fixed lease and no renewal.
- **Client delivery check:** an identical repeated message reads as "received". This only withholds the one-click resend, which is the safe direction.

## Deferred for after the competition (larger redesign)

1. **Profile-level temporary restrictions,** enforced on every channel (REST, cart panel, MCP), with consent and UI.
2. **A global daily AI budget and guest-creation limits.** Needs an owner decision, so that evaluators are not locked out.
3. **Lock lease renewal (heartbeat),** with a shared concurrency counter for more than one instance.
4. **Devanagari allergen terms in the profile,** with a reviewed alias table.
5. **A server-side message idempotency key,** so a resend after a lost connection can be deduplicated rather than withheld.

## A1 closure (final release hardening, 2026-12-26)

1. **Restrictions across interfaces — fixed by explicit profile confirmation.**
   - **Problem:** applying a chat-only restriction on every channel would need a new per-user restriction store, used by REST, MCP and the cart panel. That is a redesign.
   - **Fix:** after a chat restriction is noted, Genie shows a **Save to your profile?** card (`save_restrictions`). Only the button or a typed approval ("yes, save it") writes it, through `ProfileService.addRestrictions`.
     - The write adds allergens and tightens the diet, never the reverse.
     - It bumps the profile version and invalidates outstanding checkouts.
     - A dictated "yes", "no" or an unrelated reply leaves the profile unchanged.
   - **After saving:** REST, MCP, other conversations and the cart panel refuse conflicting dishes.
   - **Tests:** 3 integration tests, covering REST `ALLERGEN_CONFLICT` and MCP `ALLERGEN_CONFLICT` after the save, and decline, voice and unrelated reply; plus a classifier unit test.
   - **Fails before:** there was no card, and the profile stayed unchanged.
2. **Uncertain placement — verified, no change needed.** The A1-06 tests cover a committed order whose replies were all lost:
   - the outcome is reported as unknown
   - the same confirmation is re-offered
   - a second press returns the same order (`replayed: true`)
   - exactly one order exists, including under 8 concurrent placements (MCP adversarial 16)
3. **Stale budget approvals — confirmed defect, fixed.**
   - **Problem:** an approval card left open in conversation A could acknowledge a newer challenge. Conversation B had issued that challenge for a changed cart. The server's binding matched B's pending challenge, because it was for the current cart.
   - **Fix:** approvals record the cart version they were asked for. Genie checks it before acknowledging, and checks the priced result after. A changed order is priced again without acknowledgements, which supersedes any confirmation, and is asked again.
   - **Test:** an integration test, which failed before the fix: a final preview was offered for the changed cart.
4. **Spending limits — verified.**
   - Users change the limit through the cart panel (`PUT /api/cart/spending-limit`, session token only).
   - MCP tools cannot raise it (`SPENDING_LIMIT_LOCKED`, MCP adversarial 08).
   - Genie clamps every search and preview to it, and chat can only set or lower it (A1-02 tests).
5. **Previous A1 fixes — no regressions.** The full unit, integration and browser suites pass on the final commit (see `docs/FINAL_RELEASE_REPORT.md`).
