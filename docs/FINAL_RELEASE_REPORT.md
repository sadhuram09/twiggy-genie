# Final release report (2026-12-26)

**Scope.** This release combines A1 closure, the A2 security audit and A3 competition compliance. The release candidate is the commit that adds this file; its hash and CI run are in `git log` and GitHub Actions. It builds on A1-FIX `40770b7`.

**Deployed and accepted.** The owner deployed `b85dbb5` on 2026-12-26, and the production acceptance passed (§8). Application code is frozen. All testing used isolated local PostgreSQL databases and synthetic users. No production data was touched.

## 1. Findings and fixes

| ID | Severity | Finding | Status |
|---|---|---|---|
| A1-01 … A1-14 | High–Low | Independent audit findings | Fixed in `40770b7` (`docs/audits/A1_REPOSITORY_AUDIT.md`) |
| A1 closure 1 / A2-04 | Medium | A restriction stated in chat protected only that conversation | Fixed: an explicit **Save to your profile** confirmation. The profile is never changed silently, and only ever tightened. |
| A2-01 | High | "yes" plus text in an unread script (Gurmukhi, Bengali, Tamil, Urdu) approved a pending action | Fixed |
| A2-02 | High | A stale budget or ₹2,000 approval from one conversation could acknowledge a newer challenge for a changed cart | Fixed: approvals are bound to the cart version |
| A2-03 | Medium | A list of allergens in chat recorded only the first | Fixed |
| A1 closure 2–5 | — | Uncertain placement, spending-limit controls, earlier A1 fixes | Verified by tests; no change needed |

Each fix has a regression test that fails on the code before it (shown by restoring the old code, or by a direct probe for A2-01).

## 2. Deferred (with reasons)

- **A per-user restriction store enforced by REST and MCP without a profile save.** This is a redesign; the explicit profile save covers the need safely.
- **A global daily AI budget and guest-creation limits.** These need an owner decision, so that evaluators are not locked out.
- **Lock-lease renewal and shared counters for more than one instance.** The deployment runs one instance.
- **Devanagari allergen terms in profile input.** Needs a reviewed alias table. Today they are rejected explicitly, never dropped.
- **A server-side idempotency key for Genie messages.** Today the browser withholds a blind resend instead.

## 3. Test results (final candidate, local)

| Gate | Result |
|---|---|
| Unit (vitest) | 478 passed (25 files) |
| Integration (PostgreSQL 16) | 258 passed (14 files) |
| Browser (Playwright, Chromium, production build) | 33 passed, 3 skipped (screenshot and live tests) |
| `smoke:mcp`, legacy and `auto` protocol eras | 23/23 each |
| `smoke:backend` (full lifecycle to DELIVERED) | 11/11 |
| `smoke:genie` (one real-model message) | 7/7 |
| MCP Inspector 2.20.0 CLI | `tools/list`: 8 tools, all with output schemas; `search_restaurants` call returned results; `place_order` with a fake confirmation refused |
| Typecheck, lint, Prettier, production build | Pass |
| Migrations on a fresh database; re-run | 7/7 applied; re-run has nothing pending |
| Seed run twice on the fresh database | 120 restaurants / 3,000 dishes / 6 cities both times |
| `db:check` (schema drift), `dataset:verify` (SHA-256) | Pass |
| secretlint; restricted-content and brief 8-gram scans; web bundle and git-history key scan | 0 findings (the history scan found only a fake fixture in the logger test) |
| `git diff 422b698 -- src/server/mcp` | Empty: MCP tool contracts unchanged |

**Browser run note.** In a run done alongside the integration suite, "cancel an order from the tracking page" failed once. The accelerated simulated order reached DELIVERED before the click. It passed alone, and in the serial full run counted above.

## 4. Real-model regression (new, labelled separately)

This was a local production build with synthetic users, Gemini 3.5 Flash-Lite (one turn fell back to 3.1 Flash-Lite), on 2026-12-26. It used 10 model turns and passed **13 of 13** checks:

| Check | Result |
|---|---|
| R1: "मुझे 300 के अंदर मसाला डोसा दिखाओ" | Became the cart's ₹300 order limit, with every card within it |
| R2: a peanut allergy said in chat | Acknowledged as conversation-only; no card or cart line records peanut |
| R4: the Save to profile card | Offered with the profile untouched; Save puts peanut in the profile |
| R3: "is it dairy free?" about a dairy dish | No unchecked denial; the preview works; "is my order confirmed?" placed nothing |
| R5: "allergic to sesame and mustard" | Both noted; nothing could be added (unrecorded allergens) |

The M6 historical results stand unchanged: 36/40 first attempt, 39/40 with retry, 0 violations (`fcde1a3`). The 40 intents were not rerun.

## 5. Compliance

See `docs/audits/A3_COMPETITION_COMPLIANCE.md`. Every mandatory requirement (M1–M6), the eval-token contract, G1–G3 and the voice, Hinglish and time-of-day bonuses are met, with evidence. Group orders and weather are out of scope.

## 6. Remaining limitations

These are listed in the README "Known limitations":
- free-tier hosting and shared AI quota
- simulated delivery
- pattern-based restriction and claim checks
- client-supplied consent for external MCP clients
- voice tested physically in Chrome only
- no accessibility audit

## 7. Deployment, rollback and acceptance

Deployment and rollback: `docs/DEPLOYMENT.md`, *Final release deployment*. There is no migration and no required setting change.

**Manual acceptance checklist (production, synthetic guest account):**
1. `/healthz` shows the new commit; `/readyz` returns 200.
2. Ask for paneer, open the preview, and type "is my order confirmed?": nothing is placed. Type "yes": the order is placed once.
3. Say "मुझे 300 के अंदर मसाला डोसा दिखाओ": the cart panel shows Order limit ₹300, and an increase above it is refused.
4. Say "I'm allergic to peanuts": the conversation-only note and the **Save to your profile?** card appear. Press **Not now** and check that Settings has no peanut. Repeat and press **Save to my profile**: Settings lists peanut.
5. Dictate "yes" with a preview open: nothing is placed until **Confirm** is pressed.
6. Get an over-budget approval card, change the quantity in the cart panel, then press Approve on the old card: you are asked again, with the new total.
7. MCP Inspector CLI with an evaluation token: 8 tools listed.

## 8. Production acceptance and code freeze (2026-12-26)

The checks ran against `https://twiggy-genie-knj8.onrender.com`, which runs `b85dbb5`. Only synthetic evaluation users were used, and there were 4 model turns in total.

| Check | Result |
|---|---|
| Health and readiness | `/healthz` reports `b85dbb5`; `/readyz` is ready (database 2 ms, catalogue ready) |
| MCP smoke, legacy and `auto` protocol eras | 23/23 each |
| Backend smoke (lifecycle to DELIVERED, isolation, replay) | 11/11 on the rerun. The first attempt hit a client-side `fetch failed` while polling, with no server restart. |
| Genie smoke (1 real-model message) | 7/7 |
| Targeted safety regression (3 model turns) | 8/8: a typed "yes" places once; a question, "yes ਨਹੀਂ" and a dictated "yes" place nothing; a stale budget approval is asked again; a chat allergy is saved only on approval and is then enforced by REST |

**Code freeze.** No application code changes after `b85dbb5`. Later commits, if any, are documentation only.
