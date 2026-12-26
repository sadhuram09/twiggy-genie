# A3: Competition compliance

The brief is kept locally and not published (decision D37), so the requirements below are paraphrased. Evidence was checked against the final release candidate on 2026-12-26, using local isolated databases unless stated. "CI" means the GitHub Actions workflow, which runs on every push.

## Mandatory requirements

| Req | Requirement (paraphrased) | Implementation | Evidence | Status |
|---|---|---|---|---|
| M1 | Sign-up, login and a profile (address, diet, allergens, default budget). Carts and orders owned by one user. | `auth/service.ts`, `commerce/profile.ts`; `user_id` on every owned row, filtered in every query | `auth.db.test.ts`, `api.db.test.ts` (IDOR), `orders.db.test.ts` (isolation), `cart.db.test.ts`; browser signup and onboarding tests | Met |
| M2 | Search with cuisine, veg, price, rating and ETA filters; menus; carts. ETA is prep time plus distance-based travel. Simulated PLACED → … → DELIVERED lifecycle. Closed restaurants refuse orders. | `domain/search.ts`, `domain/eta.ts`, `commerce/{menu,cart,checkout,lifecycle}.ts` | ETA unit tests (R001 → 43 min); `orders.db.test.ts` (lifecycle, restart, races); MCP adversarial 15 (closed, even after preview); `smoke:backend` 11/11 including the full lifecycle | Met |
| M3 | The eight named MCP tools, each with a typed schema for arguments and results; bearer auth for each user; a real client, and placement only with a valid, unexpired confirmation from preview | `src/server/mcp/` (no diff since `422b698`); Streamable HTTP at `/mcp` | `mcp-contract.test.ts`; `mcp.db.test.ts` (both protocol eras); MCP adversarial 10, 11, 16; `smoke:mcp` 23/23 in the `legacy` and `auto` eras; MCP Inspector 2.20.0 CLI (8 tools with output schemas; a call; a fake confirmation refused), locally on 2026-12-26 and on the public endpoint on 2026-12-24 | Met |
| M4 | Natural-language, multi-turn ordering on the same tools: edits, swaps, one clarifying question when ambiguous, and a preview with an explicit "yes" before ordering | `genie/agent.ts` over `/mcp`; deterministic approval classifier; vault-held confirmation | `genie-agent.db.test.ts` (94 tests); M6 official run, 36/40 first attempt and 39/40 with retry (historical, `fcde1a3`); real-model regression 13/13 (below) | Met |
| M5 | Guardrails in code: never an allergen, never a broken diet, ask again above ₹2,000, ignore instructions in restaurant data | `domain/safety.ts`, checkout challenges, the injection boundary, Genie's consent gate | MCP adversarial 01–09, 13, 19; Genie injection tests (8 restaurants); ₹1,999.99 / ₹2,000.00 / ₹2,000.01 boundary tests | Met |
| M6 | A reproducible evaluation over at least 25 sample intents, reporting success, violations, average tool calls, latency and cost, with results in the README | `scripts/eval/official.ts` (`pnpm eval:official`), sanitized artifacts in `eval/results/` | README "Evaluation results"; `docs/M6_EVALUATION.md`; retried-attempt totals added in A1-14, with historical fields unchanged | Met |

## Required contract and submission items

| Item | Evidence | Status |
|---|---|---|
| `POST /api/eval/token` takes `{diet, allergens, city, budget}` and returns exactly `{"token"}`, a fresh user each call, usable as the MCP bearer | `auth.db.test.ts` "official contract" (exact shape, fresh isolated users, paise budget, validation, rate limits); used by every smoke test and this release's regression | Met |
| MCP endpoint `/mcp` with a per-user bearer, and test-token instructions in the README | README "Getting a test token" and "Connecting an MCP client" | Met |
| Public GitHub repository | `sadhuram09/twiggy-genie` (public) | Met |
| Deployment, README, ARCHITECTURE.md, tests | Render + Neon free tier; `ARCHITECTURE.md`; CI (unit, integration, browser, smoke, scans) | Met (the final candidate needs the owner's manual deploy) |
| Dataset unchanged: 120 restaurants, 3,000 dishes, 6 cities | `pnpm dataset:verify` (SHA-256 of every file); a fresh database migrated and seeded twice gives 120 / 3000 / 6 both times (idempotent) | Met |

## Good-to-have and bonus

| Item | Evidence | Status |
|---|---|---|
| G1: streaming replies with a readable tool trace | Typed SSE events; browser test "chat → trace → dish cards → cart → preview → confirm → live tracking" | Met |
| G2: preference memory from past orders | Suggestions from the user's own delivered orders, revalidated, opt-out (`suggestions.db.test.ts`, browser test) | Met |
| G3: live tracking pushed to the chat or page | `GET /api/orders/:id/events` (SSE) with polling fallback; browser tests | Met |
| Bonus: voice | Web Speech input and read-aloud; dictated approvals never act (browser tests with mocked speech; the owner's physical Chrome test, M7B) | Met (Chrome only, physically tested) |
| Bonus: Hinglish | Deterministic approvals, limits and replies in the user's language; Hinglish suite 12/12 (M7A/M7B, own wording) | Met |
| Bonus: time-of-day suggestions | City-local meal slots (`suggestions.ts`, clock-boundary tests) | Met |
| Bonus: group orders, weather | Out of scope (owner decision) | Not implemented |

## Explicit checks in this release

| Check | Result |
|---|---|
| Eight MCP tool contracts unchanged | `git diff 422b698 -- src/server/mcp` is empty; `mcp-contract.test.ts` passes |
| Fresh evaluation users isolated | `auth.db.test.ts` (distinct users per identical request), `mcp.db.test.ts` (8 concurrent users, each sees only its own cart) |
| Closed restaurants cannot take orders | MCP adversarial 15 (also after preview) |
| ETA correct | ETA unit tests; `eta_basis` disclosed in search results |
| Confirmation ids mandatory and expiring | MCP adversarial 10 and 11; Inspector call with a fake id refused |
| ₹2,000 approval separate from the budget | Separate challenge codes; both-approvals tests; A2-02 binds each approval to its cart version |

## Evaluation results policy

The M6 results are the historical record: **36/40 strict on the first attempt, 39/40 with retry**, 0 violations, commit `fcde1a3`. They were not rerun. Newer results are labelled separately: M7A/M7B subsets, and the A1-FIX and final-release targeted regressions in `docs/FINAL_RELEASE_REPORT.md`.
