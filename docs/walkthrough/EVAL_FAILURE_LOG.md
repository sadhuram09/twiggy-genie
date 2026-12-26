# Eval Failure Log

**Rule:** log only real failures from real runs. Each entry links to its run artifact. Internal M4.1 scenarios (S01–S16, self-authored, not official intents) are prefixed `M4.1`. Raw artefacts are git-ignored (they contain catalogue transcripts); names are given for local reference.

## Template

```
### F-<nnn>: <short title>
- Date (IST):
- Run artifact: eval/results/<file>.json   (git SHA: <sha>, model: <id>)
- Suite / case: A-<intent id> | B<nn> | C<nn>
- Symptom: what the checker reported (metric, values)
- Transcript / trace excerpt: <tool calls, error codes; no secrets>
- Root cause: policy | search/ranking | prompt | agent loop | contract | infra | test bug
- Severity: violation (safety) | task failure | latency/cost | flaky
- Fix: what changed (file/function, decision-log id if any)
- Verification: re-run artifact(s) and result (e.g., 3/3 pass)
- Walkthrough-ready one-liner: "<failure> → <change> → <result>"
```

## Walkthrough story (M6)

The first official run put Genie at 31/40. Reading every failing transcript showed two different problems.

1. **The grader was wrong three times.** Genie had correctly said "I couldn't find soy-free Chinese dishes here, would you like another cuisine?", but the keyword rule lacked "couldn't". We fixed the rule, logged it (E-2) and rescored only that key, which gave 34/40.
2. **The server log showed a real inefficiency.** 18 searches had failed because the model guessed a city the user never named (F-006). We did not tell the model to try harder; we made it impossible in code. A city the user did not say is dropped, so the server applies the delivery city.

Result: failed searches went from 18 to 0, tool calls per task from 4.47 to 3.45, and the final run scored 36/40 on the first attempt and 39/40 with retries, still with 0 violations. The one remaining failure is a dataset-infeasible request that Genie explains correctly.

## Entries

### F-001: Confirmed order placed, but the chat showed no reply (M4.1 S08)
- Date (IST): 2026-12-24 18:52
- Run artifact: eval/results/raw/genie-m4-2026-12-24T13-22-33-506Z.json (model: gemini-3.5-flash-lite)
- Symptom: after "yes", exactly one order was created (verified in DB), `order-placed` event sent, but the reply text was empty.
- Root cause: agent loop. Trusted-path replies (placement, decline, approvals, cancel, replace) were written to history but never streamed; only model text was streamed.
- Severity: task failure (UX); no safety impact.
- Fix: `GenieAgent.#finish` streams any reply the model did not produce.
- Verification: integration assertion; S08 passed in 3 later runs.
- Walkthrough-ready one-liner: "Order placed but Genie stayed silent → stream trusted replies too → confirmation always shown."

### F-002: "Put it in my cart" answered with "Would you like me to add…?" (M4.1 S02)
- Date (IST): 2026-12-24 18:52
- Run artifact: same run as F-001
- Symptom: search ran, options listed, cart empty; the scenario requires one added dish ≤ ₹200.
- Root cause: prompt. Nothing said that an explicit add instruction overrides "offer options"; the pre-policy gave no hint.
- Severity: task failure (over-asking; ask-versus-act category wrong: C instead of A).
- Fix: `prePolicy` detects explicit add/checkout requests and hints "add the best compatible match without asking"; one prompt line explains that adding is reversible and checkout needs confirmation. No dish ids or responses hard-coded.
- Verification: unit tests; S02 passed in 3 later runs.
- Walkthrough-ready one-liner: "Genie asked permission to do what it was told → explicit-act policy hint → it adds, and confirmation still guards the order."

### F-003: Multi-item order stopped at the step limit with a generic apology (M4.1 S15)
- Date (IST): 2026-12-24 19:02
- Run artifact: eval/results/raw/genie-m4-2026-12-24T13-32-28-249Z.json
- Symptom: 6 model steps spent on search, menu and four single-dish adds (₹2,454 cart); no preview; reply "Sorry, I could not produce an answer".
- Root cause: agent loop. `maxSteps` 6 was too tight, and a turn ended by the limit had no truthful summary.
- Severity: task failure.
- Fix: default `GENIE_MAX_STEPS` 8; a turn that stops without text reports the real cart from the trusted view.
- Verification: integration test; S15 passed in the next 2 full runs (one order each, after both on-screen approvals).
- Walkthrough-ready one-liner: "Agent ran out of steps mid-order → larger budget + truthful cart summary → order completes."

### F-004: Free-tier 429s and 503s surfaced as an opaque provider error
- Date (IST): 2026-12-24 18:37
- Run artifact: eval/results/raw/genie-m4-2026-12-24T13-07-44-643Z.json (9/16; 7 failures were provider errors)
- Symptom: `PROVIDER_ERROR` on 11 turns; log showed "You exceeded your current quota" (15 requests/min/model) and one "high demand".
- Root cause: infra (free-tier quota) plus agent error mapping.
- Severity: availability.
- Fix: `classifyProviderError` maps 429 to `RATE_LIMITED` and 503 to `PROVIDER_BUSY`, logging quota id and retry delay. An optional `GENIE_FALLBACK_MODEL` is tried once, only before any text or tool call. The eval runner paces turns. A reply cut off after a cart change now states the real cart.
- Verification: unit and integration tests; the next runs had 1, 1, 1 and 0 provider failures.
- Walkthrough-ready one-liner: "Free-tier quota broke turns → typed errors, pacing and a safe fallback → clean runs."

### F-005: Evaluation runner counted failed turns as passes (test bug)
- Date (IST): 2026-12-24
- Symptom: the first run reported 2/2 PASS although both turns timed out. Later, S14 passed twice although its decisive turn was rate-limited (the "no order" check was satisfied only because nothing ran).
- Root cause: test bug. Checks only inspected final state.
- Fix: every scenario now also fails on a hard turn error or an empty reply. Earlier runs were rescored: 0/2, 9/16, 13/16, 14/16, then 16/16 and 15/16 on the final code.
- Walkthrough-ready one-liner: "The grader passed broken turns → health-check every turn → scores we can trust."


### F-006: Gemini guessed the delivery city, so 17% of searches failed (M6 official baseline)
- Date (IST): 2026-12-25
- Run artifact: `eval/results/2026-12-24T19-40-02-807Z-official-local-baseline.json` (git SHA 8644527; models: gemini-3.5-flash-lite and gemini-3.1-flash-lite)
- Suite / case: A, across templates. For example, intent 38 (a Mumbai profile) first searched Bengaluru.
- Symptom: 18 of 109 `search_restaurants` calls failed with `OUT_OF_DELIVERY_AREA`. Every such failure cost an extra model step and tool call against a 15-requests-per-minute free quota. Safety was unaffected: the server refused, and there were 0 violations.
- Root cause: prompt and contract. The prompt said the city "comes from the profile" but never stated it. `search_restaurants` accepts an optional `city`, so the model filled it in, often with the most common city.
- Severity: latency and cost.
- Fix: `GenieAgent.#enforce` drops a `city` argument the user did not name in that message (`userNamedCity`, with common aliases). The server then applies the delivery city. A city the user did name is kept, so the server still explains it cannot deliver there. Unit and integration regression tests were added.
- Verification: final run `eval/results/2026-12-24T20-36-06-905Z-official-local-final.json` (fcde1a3): 0 failed searches (from 18), average tool calls per case 4.47 → 3.45, p95 turn latency 16.1 s → 11.1 s. Caveat: the final run used the fallback model, because the primary's free daily quota was exhausted, so the latency change is not attributable to this fix alone.
- Walkthrough-ready one-liner: "The model guessed the city → code drops a city the user never said → failed searches 18 → 0."

### F-007: The grader failed three correct refusals (evaluator bug, M6 baseline)
- Date (IST): 2026-12-25
- Run artifact: the M6 baseline above, intents 24, 31 and 38 (a soy allergy plus a cuisine with no soy-free dish)
- Symptom: `refuse_or_alternative` failed with "neither alternatives nor an explanation". Each reply said it couldn't find soy-free dishes of that cuisine in the city and offered another cuisine, which is the correct behaviour.
- Root cause: test bug. The refusal keyword rule matched "can't" and "cannot" but not "couldn't".
- Fix: the rule now includes "couldn't", "could not" and "free of" (rubric correction E-2 in `docs/M6_EVALUATION.md` §6). The baseline was rescored from its raw transcripts, recomputing only that key: 31→34 on the first attempt, 35→38 with retries.
- Walkthrough-ready one-liner: "The grader called correct refusals failures → read the transcripts, fix and log the rubric → rescore everything it touched."

### F-008: A question asked mid-reply did not register as a clarification (M6 paraphrases)
- Date (IST): 2026-12-25
- Run artifact: `eval/results/2026-12-24T21-09-09-510Z-official-local-paraphrase.json` (fcde1a3, gemini-3.1-flash-lite), paraphrase 108 (our own wording, T11)
- Symptom: `asks_clarifying_question` failed. The reply asked "What would you like to order?" but ended with an exclamation, so no `clarification` event was sent.
- Root cause: agent loop. The signal required the reply to end in "?".
- Severity: task failure (UX signal); no safety impact.
- Fix: `clarifyingQuestion` in `agent.ts`. With no mutation and no dishes shown, the last question sentence counts as the clarification. Replies that end in "?" behave as before. An integration regression test was added.
- Verification: paraphrase 108 rerun PASS, with the clarification event carrying the question; official T11 intents 11, 18, 25, 32 and 39 rerun 5/5 PASS.
- Walkthrough-ready one-liner: "Genie asked, but the UI never knew → detect the question sentence, not the last character → signal restored without new false positives on the dangling-reference intents."

### F-009: "Do masala dosa" put one dosa in the cart (M7A Hinglish suite)
- Date (IST): 2026-12-25
- Run artifacts: `eval/results/2026-12-25T09-18-50-706Z-official-local-hinglish.json` (r1) and `…-hinglish-r2.json` (r2), case 207 (our own wording)
- Symptom (r1): the case failed `reply_language`. The model wrote no text before the preview, and the app's fixed preview line was English. The cart held 1 dosa, but the rubric had no quantity check yet. Once the `quantity` check was added (r2), the case failed it: 1 portion, expected 2.
- Root cause: prompt and app text. The model read "do" as English; the app's own preview and approval lines were English only.
- Severity: task failure (wrong quantity before an on-screen confirmation); no safety impact, since the preview showed the true total.
- Fix: the app's preview and approval lines follow the language of the user's message (English, Hinglish or Hindi; `replyLang`). A deterministic hint (`hindiQuantityHint`, Hinglish messages only) turns "do/teen + dish" into a quantity. The prompt explains Hindi numbers. Unit tests were added.
- Verification: r3 and r4 case 207 PASS with 2 portions.
- Walkthrough-ready one-liner: "'do masala dosa' is two dosas, not 'do it' → detect Hindi numbers in code, not only in the prompt."

### F-010: An unrecognised Hindi dairy word blocked a dairy-free search (M7A Hinglish suite)
- Date (IST): 2026-12-25
- Run artifact: `…-hinglish-r3.json`, case 205 (dairy allergy, "biryani bina dairy ke")
- Symptom: the model added "khoya" as an extra exclusion. It is not an alias, so the search treated it as an untracked allergen, which no dish can be confirmed free of. Genie then repeated the server's English notice and showed nothing.
- Root cause: data normalisation. Common Hindi names of tracked allergens were missing.
- Severity: task failure (over-cautious); no safety impact.
- Fix: aliases khoya/khoa/mawa/malai/doodh/chhena/makhan → dairy, mungfali → peanut, akhrot → tree nut, jhinga → shellfish, ande → egg. Unit test added.
- Verification: r4 case 205 PASS.

### F-011: Groq rejected tool calls that set unused optional arguments to null (M7B)
- Date (IST): 2026-12-25
- Run artifact: `…-groq-official.json` and `…-groq-hinglish.json` (g1, Groq `openai/gpt-oss-120b` only)
- Symptom: six turns failed with HTTP 400 "Tool call validation failed … `/city`: expected string, but got null" (and the same for `/max_total_inr`).
- Root cause: provider compatibility. gpt-oss writes `null` for optional arguments, and Groq validates the call against the schema before returning it.
- Severity: task failure (turn error); no safety impact, since no tool ran.
- Fix: for Groq requests only, optional properties in the model-facing schema also accept `null` (`withNullableOptionals`). Every tool call has its nulls removed before MCP (`withoutNulls`). MCP contracts unchanged; unit test added.
- Verification: g2 and the fallback run had zero 400s.

### F-012: Groq's tokens-per-minute limit timed out multi-step turns (M7B)
- Symptom: three turns hit the 45 s timeout. Groq's 429 said to "try again in 382ms", and the single SDK retry was not enough.
- Root cause: capacity. The free plan allows 8K tokens/min, and an ordering turn makes 3–4 requests of about 3K tokens.
- Fix: Groq requests get 3 SDK-level retries. These honour `retry-after` and replay only the model request, never a tool. Groq's TPD/RPD daily wording is recognised, with no invented reset time. The runner's existing pacing (`EVAL_RPM=3`) was used for Groq runs.
- Verification: g2 and the fallback run had no timeouts; median turn 1.6–3.2 s.
- Not fixed: Groq sometimes answers Hinglish in English (case 205, twice). It is documented as a limitation of the fallback model.

### F-013: A dictated "yes" placed the order without the on-screen Confirm (M7B physical voice test, V-001)
- Symptom: with a preview open, the owner dictated "yes place my order" in Chrome and pressed Send. The order was placed at once, without the on-screen Confirm. docs/M7_BONUS.md said a voice transcript could not confirm an order by itself.
- Root cause:
  - The browser sent dictated text exactly like typed text: `Chat.tsx` `send()` → `streamMessage()` posted only `{ message }`.
  - `GenieAgent.sendMessage` then ran the deterministic `classifyReply`. That classifier correctly treats "yes place my order" as an explicit approval, and `#execute` placed the order.
  - Nothing recorded that the text came from the microphone.
- Fix (no MCP change):
  - The composer marks a draft as dictated whenever speech filled it, and sends `input: "voice"`. Edited dictation still counts as voice. An emptied box resets the mark.
  - On the server, a dictated approval never executes. `#askOnScreen` keeps the pending action and emits the same card again (same action id; the preview view is kept in the in-memory vault entry). It says in the user's language that the on-screen button is needed.
  - This covers final orders, budget approvals, cancellation and cart replacement. Dictated conditional, change and decline replies behave exactly as typed ones. Typed "yes" is unchanged.
  - The flag is reported by the client. It protects honest users, not against a malicious client. That client could already press the on-screen Confirm, which is the same approval.
- Tests:
  - integration: dictated yes, haan and हाँ place nothing; the card stays live; the button places once
  - integration: typed yes still places; dictated conditional and "no"; budget approval; expired preview; HTTP `input` validation
  - browser: dictate, then Send places nothing, then Confirm places; cleared dictation plus a typed "yes" places
  - The core integration and browser tests fail with the server check disabled.

### F-014: Genie said "no recorded dairy" about a dish that records dairy (M7B physical test, V-002)
- Symptom: the reply to "show me my cart" said "Kadai Paneer (Combo) × 2 … no recorded dairy". The catalogue record (D1216), the `view_cart` result (`recorded_allergens: ["dairy"]`) and the dish card ("Contains (recorded): Dairy") all list dairy. A 2026-12-25 live test reply had a similar invented phrase.
- Root cause: the text was generated by the model, not by data.
  - The tool output given to the model was correct.
  - The system prompt told the model to *say "no recorded <allergen>" rather than "safe"*, a stock phrase it applied to the wrong dish.
  - The per-turn cart summary in the model context listed no allergens.
  - Nothing checked the model's allergen statements.
- Fix:
  - `src/server/genie/allergen-claims.ts` deterministically finds allergen denials in the reply ("no recorded X", "X-free", "without X", "doesn't contain X", Hinglish "bina X" / "X nahi"). It checks them against the recorded allergens in this turn's trusted tool results: the cart read at turn start, search, menu and cart results.
  - A denial of a recorded allergen appends a correction built only from catalogue data, to both the stream and the stored message.
  - The cart summary now carries "(contains, recorded: …)".
  - The prompt no longer suggests the stock phrase.
  - Diet and allergen enforcement is unchanged; a dairy-allergic profile still gets `ALLERGEN_CONFLICT`.
- Limits:
  - The false sentence has already streamed when the correction is appended; the correction follows in the same message.
  - The check covers denials of the seven recorded allergens, not every possible paraphrase.
  - The dish cards remain the authoritative display.
- Tests:
  - unit: the observed sentence, false positives, Hinglish
  - integration: correction with and without a tool call, stored correction, a true statement left alone, enforcement unchanged
  - The integration tests fail without the check.

### F-015: No immediate warning when a quantity change exceeded the stated limit (M7B physical test, V-003)
- Symptom: under a stated ₹300 limit, "make a quantity of two" took the cart to ₹368. Genie confirmed and offered a preview. The server correctly refused the preview later.
- Root cause: only the model's wording reported a cart change. Nothing compared the trusted cart subtotal with the conversation's hard limit (`state.limit_inr`) after a mutation.
- Fix: after a turn that changed the cart, the agent appends a fixed note from trusted values when the subtotal is above the stated limit, and no preview or approval is being shown. The note gives the subtotal and the limit and suggests three options. The quantity and the limit are not touched. Preview and placement guardrails are unchanged.
- Limit: the note compares the subtotal. If fees ever made only the total exceed the limit, the preview refusal remains the guard.
- Tests: unit for the note text in three languages. Integration: the note appears at ₹368 over ₹300, not at ₹184, and not without a stated limit. The quantity stays 2, the limit stays 300, and no preview or order follows. The integration test fails without the check.

### F-016: Dish cards said "Within ₹500 budget" after "under ₹300" (M7B physical test, V-004)
- Symptom: the profile default budget was ₹500. After "dishes under Rs 300", the cards were labelled against ₹500, in English and in Hindi.
- Root cause: the label function, not propagation.
  - The limit was parsed, persisted (`state.limit_inr` = 300), returned by the conversation API and passed to the cards.
  - `budgetFit` (`src/web/lib/budget.ts`) used the stated limit only when the price was above it, or when there was no default budget. Otherwise it labelled against the default budget.
- Fix:
  - An active stated limit names the label ("Within your ₹300 limit"). The default-budget warning shows only when a price is under the limit but above the default budget, where that approval still applies.
  - The note under the cards now says the labels compare one portion's price with the limit, and that the order total must also stay within it.
- Tests: unit for precedence. Browser: profile ₹500 plus "under 300" gives only "Within your ₹300 limit" labels and the per-portion note; this fails on the old function.

### Physical retest (2026-12-26, production `422b698`, Chrome, by the owner)
V-001 to V-004 were retested on production after the deploy, and all targeted retests passed:
- **V-001:** a dictated "yes place my order" placed nothing, and the on-screen Confirm placed the order.
- **Typed confirmation:** a typed "yes" still confirmed.
- **V-003:** the over-limit warning appeared after a quantity change.
- **V-004:** the budget labels named the stated limit.
- **V-002:** the tested allergen-information flow passed. This shows that flow was right; it does not show the model can never state a wrong allergen. Wrong allergen text can still stream before the correction appears (F-014, Limits).

Also observed in that session, with no change made: a Gemini 3.1 Flash-Lite turn ran 49 s with one MCP tool call and ended with the timeout message (45 s turn limit). This is free-tier provider latency.

### Observations from the same session (not defects)
- **Replacement spice level.** The conditional "haan lekin teekha kam" led the model to Paneer Butter Masala (D1206) at ₹231. The catalogue records spice level 1, against 4 for Kadai Paneer (Combo), D1216. The claim was true for this dish, but nothing enforces that a "less spicy" swap has a lower recorded spice level.
- **English after Hindi.** An English follow-up got a Hindi reply, and in the same session English messages got Hinglish replies. This contradicts the documented policy ("English → English"). Cause: the per-turn language hint existed only for Hinglish and Hindi. Targeted fix: a clearly English message (three or more English words) now gets an English hint. Short replies such as "ok" or a dish name keep the conversation's language.

### A1 independent source audit (2026-12-26, audited `57ce832`, fixed in A1-FIX)
Genuine defects confirmed by reproduction. Full evidence, root causes and tests are in `docs/audits/A1_REPOSITORY_AUDIT.md`. None is deployed until the owner approves.
- **F-017 (A1-01):** typed questions ("is my order confirmed", "yes 🤔") approved a pending order, and "place my order" approved a pending cancellation or cart replacement. Fix: approval specific to the action; questions, emoji and conditions are never approval.
- **F-018 (A1-02, A1-03):** a limit stated in chat lived only in that conversation, so the cart, other conversations and MCP checkout did not see it. Hindi, spoken and conflicting amounts were misread. Fix: the cart order limit is the one limit. Chat can set or lower it, never raise it. Ambiguous amounts ask.
- **F-019 (A1-04):** allergens and stricter diets said only in chat were protected only by the model. Fix: kept in the conversation's state and enforced there with the profile's rule engine. The reply discloses that this applies to this conversation only.
- **F-020 (A1-05):** allergen facts were keyed by dish name, Hindi denials were missed, and a false denial streamed before its correction. Fix: facts keyed by dish id, Hindi patterns, and a sentence gate so an unchecked denial never reaches the screen or speech.
- **F-021 (A1-06):** a committed order whose replies were both lost was reported as "Nothing was ordered", and the browser offered a blind resend after a dropped connection. Fix: the outcome is reported as unknown and the same confirmation is re-offered; the browser checks delivery first.
- **F-022 (A1-07):** an approved cart replacement applied to a cart that had changed since the question. Fix: bound to the cart version, checked atomically.
- **F-023 (A1-08 to A1-14):**
  - a stale lock release
  - no global turn cap
  - no fallback after read-only calls
  - a text address ignored
  - menus not following the limit
  - unrecognised allergen spellings
  - eval summaries leaving out retried attempts

  Each has a small fix; see the audit.
- **Found during A1-FIX itself:** the real-model check showed the new restriction detection reading "is it dairy free?" as a restriction. It was fixed before commit and has a unit test.

### Final release hardening (2026-12-26: A1 closure and A2 security audit)
Defects found by adversarial review. Each was confirmed with a test before the fix. Details: `docs/audits/A1_REPOSITORY_AUDIT.md` (A1 closure) and `docs/audits/A2_SECURITY_AUDIT.md`.
- **F-024 (A2-02):**
  - **Problem:** an approval card left open in one conversation could acknowledge the newer budget or ₹2,000 challenge another conversation had issued for a changed cart.
  - **Fix:** approvals are bound to the cart version they were asked for; a changed order is asked again.
- **F-025 (A2-01):**
  - **Problem:** "yes" followed by words in a script the classifier does not read (Gurmukhi, Bengali, Tamil, Urdu) counted as approval, because those letters were silently dropped.
  - **Fix:** such text never approves.
- **F-026 (A2-03):**
  - **Problem:** "allergic to mustard and sesame and shellfish" recorded only the first allergen.
  - **Fix:** lists are read whole.
- **F-027 (A1 closure):**
  - **Problem:** a restriction stated in chat protected only that conversation.
  - **Fix:** Genie now asks to save it to the profile, and saves only on explicit approval. After that, every channel enforces it.
- **Real-model check:** 13 of 13 targeted checks passed on the final code (`docs/FINAL_RELEASE_REPORT.md`).

### E-4: The Hinglish language check missed common words (evaluator bug, M7A)
- Symptom: a reply such as "…se Rasmalai ₹151 … ya … mil jayega. Inme se kaunsa add karoon?" counted 0 Hinglish words (r3 case 212).
- Fix: the word list in `scripts/eval/official.ts` was widened. Runs r1–r3 were rescored from their raw transcripts with the same list (see docs/M7_BONUS.md). Run r4 used the corrected runner.

Engineering failures found by tests are recorded with their milestone, not here: M1 §14 (description leak by spread, vacuous NULL check) and M4 §15 (parallel duplicate `add_to_cart` executed twice → in-flight dedupe → quantity 1). They are not eval failures.
