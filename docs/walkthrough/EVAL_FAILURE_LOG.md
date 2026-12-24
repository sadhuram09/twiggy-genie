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


Engineering failures found by tests are recorded with their milestone, not here: M1 §14 (description leak by spread, vacuous NULL check) and M4 §15 (parallel duplicate `add_to_cart` executed twice → in-flight dedupe → quantity 1). They are not eval failures.
