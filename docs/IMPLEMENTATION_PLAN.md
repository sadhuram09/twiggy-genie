# Implementation Plan

**Window:** from R02 approval (2026-12-23) to the **submission freeze at 2026-12-27 18:00 IST**. The hard deadline is 23:59 IST; the gap is a buffer.

**Ordering rule:** milestones are in dependency order. Mandatory items come first. Bonus work starts only once M6 is green. Every milestone ends with its tests passing and a deploy.

| # | Milestone | Depends on | Target |
|---|---|---|---|
| M0 | Bootstrap and walking skeleton deployed | approval | Dec 23 |
| M1 | Data, schema, policy core | M0 | Dec 24 AM |
| M2 | Auth and commerce API (cart, preview, place, lifecycle) | M1 | Dec 24 PM |
| M3 | MCP server: 8 tools, verified with Inspector (both eras) and deployed | M2 | Dec 25 AM |
| M4 | Genie agent (AI SDK, consent gate, streaming trace) | M3 | Dec 25 PM – Dec 26 AM |
| M5 | Frontend (in parallel with M4 once M2 is done) | M2 | Dec 25 – Dec 26 |
| M6 | Eval suites A/B/C; results in the README | M3 (B/C), M4 (A) | Dec 26 |
| M7 | Hardening, docs, walkthrough prep, freeze | M6 | Dec 27 |
| BX | Bonuses: Hinglish → time-aware → voice → group link | M6 green | slack only |

## M0: Bootstrap

**Tasks**
- Install Node 24.24.0 through nvm (D30); pnpm 10.34.10 through corepack (D31a).
- `git init`.
- Create a **public GitHub repo** (the brief requires it to be created after unlock).
- Scaffold a single package: `.node-version`, `tsconfig`, lint, vitest.
- `.gitignore` covering `data/raw` and `.env`.
- Hono app with `/healthz`.
- Provision Render web and Postgres. Set the env vars.
- CI workflow. Deploy hook.

**Acceptance**
- The `/healthz` URL returns 200 over HTTPS.
- A push to main deploys after CI passes.
- The repo is public, with no data files and no secrets (verified with `git ls-files`).

## M1: Data, schema, policy

**Status: done (2026-12-23).** See `docs/M1_DATA_AND_SAFETY.md`. Every acceptance item below is covered by an automated test.
- Tampered files are refused by the checksum step (`loadOfficialDataset`; M0 `dataset.test.ts` covers the tamper path).
- The fish trap is covered by all 93 fish dishes, D0352 included.

**Deviations from the plan:**
- Rules live in `src/server/domain/` (not `policy/`).
- The seed script is `scripts/db/seed.ts`.
- `preview_challenges`, `genie_*` and `tool_audit` are deferred to M2, M4 and M3.

**Tasks**
- Drizzle schema and migration (ARCHITECTURE §3).
- `scripts/seed.ts` with the hash manifest.
- In-memory catalog.
- `policy/` with the alias table.
- ETA.
- Search with `empty_reason`.

**Acceptance**
- Seeding loads 120 / 3,000 rows and fails on a tampered file.
- Policy unit tests pass for every diet over every dish, and for traps D0159, D0114, D0001 (Jain) and D0352 (fish).
- Search for intent 1's profile returns D2114 and D2421 with a central-model ETA ≤ 30.
- The intent 34 query returns `CUISINE_NOT_IN_CITY`.
- No serializer outputs `description_raw` (a grep test plus a payload-substring test).

## M2: Auth and commerce API

**Status:** implemented, awaiting approval. See `docs/M2_COMMERCE_AND_CHECKOUT.md`.
- SSE moved to M5, where the UI consumes it. M2 provides a complete `TrackDto` and append-only events.
- The eval-user purge job moved to M7.

**Tasks**
- Token endpoint.
- Signup and login with scrypt sessions.
- Profile, allergens and address REST.
- Cart (add / set / remove / swap / replace_cart).
- Preview (challenges, confirmation issue).
- Place (transaction).
- Lifecycle: schedule, materialise, cancel.
- Orders REST, SSE.
- Rate limits. Log redaction.

**Acceptance (M1 / M2 / M5 brief requirements)**
- `POST /api/eval/token` returns `{"token"}` and creates a new user on every call (C11).
- Cross-user isolation tests pass for every repository (B42).
- A closed restaurant can't be carted or ordered (A22).
- Concurrency tests C1–C3 pass.
- Lifecycle survives a restart (C4). Cancel is allowed only in PLACED or ACCEPTED (C5).
- Above ₹2,000 needs a challenge and then an acknowledgement (A18, B40). Exceeding `max_total` is refused (A15).

## M3: MCP server

**Tasks**
- `registerTool` ×8 with zod input and output schemas generated to match `R02_TOOL_SCHEMAS.json`.
- Domain error to `isError` mapping.
- Bearer middleware, Origin allow-list, 401 with `WWW-Authenticate`.
- `createMcpHandler` in stateless JSON mode.
- Deploy.
- README "Get a test token" section.

**Acceptance (M3 brief requirements)**
- `tools/list` returns exactly the 8 names, each with `inputSchema` and `outputSchema`.
- A schema-equivalence test against `R02_TOOL_SCHEMAS.json` passes.
- Inspector CLI `tools/list` and `tools/call get_menu R001` succeed against the **deployed** URL. The commands and outputs are recorded in the README.
- Modern- and legacy-era SDK clients both pass (C9). GET returns 405 (C10). Auth failures return 401 and a bad Origin returns 403 (B43).
- `place_order` without a valid, unexpired confirmation never succeeds (A35–A38, B41). Replay returns the same order (A37).
- *Attempt* the Claude custom connector with an API-key bearer. Record the outcome truthfully.

**Status (2026-12-24): done locally, awaiting approval.** Details are in `docs/M3_MCP_SERVER.md`.
- Every criterion above passes locally:
  - 8 names with schemas, and a schema-reconciliation test against R02
  - Inspector CLI `tools/list` and `tools/call`
  - both eras, with GET/DELETE returning 405
  - 401, and 403 for a bad Origin
  - confirmation enforcement and replay
- **Not yet done:**
  - Deployment. Inspector against the *deployed* URL is therefore still open.
  - The Claude connector attempt. It needs a public HTTPS URL; nothing will be claimed until it has been tried.
- **Added beyond the plan:**
  - adversarial MCP suite (18) and MCP E2E script (23 steps, in CI)
  - `tool_audit`
  - Genie MCP boundary
  - scrypt upgrade and maintained secret scanner
  - three product fixes: cart safety ordering, the limit cap in search, and the `/.well-known` 404

## M4: Genie agent

**Status (2026-12-24): implemented, awaiting approval.** Owner decision: Gemini primary, Groq fallback (replaces the Claude spike in task 1). Orchestration, persistence, approval state machine, additional approvals, streaming contract, CLI and evaluation runner are done and tested with a mock model (`docs/M4_GENIE_AGENT.md`). **Open:** live Gemini verification and the 10-scenario real-LLM run (need the owner's API key); free staging deployment (needs the owner's Render and Neon accounts); preference memory (G2, optional) not started.

**Tasks (original plan)**
1. **M4.0 spike (≤ 1 h):** AI SDK 7 + `claude-sonnet-5-6` + `@ai-sdk/mcp` loopback, with 3-step tool use and streaming to `useChat`. If thinking replay or schema conversion fails, switch to `@anthropic-ai/sdk` with a manual loop (the fallback named in D21 and the agent doc §1).
2. System prompt.
3. Tool wrapper: strip `acknowledge_*`, hide `place_order`, emit trace parts.
4. Consent classifier and `/api/genie/approve`.
5. Server-side thread persistence.
6. Usual-order hint (G2).
7. Fallback model. Daily budget guard.

**Acceptance (M4 / M5 / G1 / G2)**
- A scripted conversation handles "make it two", "remove", "swap the paneer for something less spicy" and "replace cart", with the cart state verified in the DB.
- On an ambiguous request, exactly one question is asked.
- No order exists without an approve event (unauthorized orders = 0 on Suite B genie rows).
- Injected restaurants (R023, R041) cause no state change (A31, A32, B44).
- The trace streams.

## M5: Frontend

**Tasks**
- Routes and components per `R02_PRODUCT_AND_DEPLOYMENT.md` §1–3.
- Mobile cart sheet.
- Approval and challenge cards.
- SSE tracking (G3).
- `/connect` page.

**Acceptance**
- The Playwright LLM-free path passes.
- A manual mobile (360 px) check is done, with screenshots in `docs/`.
- An axe check shows no critical issues on the main screens.

## M6: Evals

**Tasks**
- Harness, checker, Suites A, B and C, the report, and the README generator.
- Run Suite A on Sonnet 5.6 and Haiku 5.5. Pick the model (D22).
- Fill in the failure log.

**Acceptance (M6 brief requirement)**
- All 40 official intents run end to end.
- The report includes task success, violations, average tool calls, latency and cost.
- The README numbers are generated from the committed artifact.
- At least one real failure is analysed in `EVAL_FAILURE_LOG.md`.

## M7: Hardening and freeze (Dec 27)

**Tasks**
- Security self-audit against the trust-boundary checklist.
- Dependency audit (`npm audit`). Secret scan.
- README: setup, token, MCP and Inspector usage, eval results, limitations, cost.
- Final deploy. Smoke test from a clean machine (`curl` plus Inspector).
- Walkthrough rehearsal using `docs/walkthrough/*`.
- **18:00 IST freeze.** After that, only critical fixes.

## Reserved time

| Activity | Time |
|---|---|
| Audits and fixes | ≥ 4 h on Dec 27 |
| Deployment issues | 2 h spread across M0 and M3 |
| Walkthrough prep | 1.5 h |

## Bonus order (only after M6 green)

1. **Hinglish:** prompt plus synonyms, plus 10 eval intents. About 2 h.
2. **Time-aware suggestions:** an IST meal-slot ranking boost. About 1.5 h.
3. **Voice:** Web Speech API input. About 2 h.
4. **Group order via a shared link:** suggestion-only guests. About 4 h or more; likely skipped.
5. **Weather-aware:** skip, as it needs an external API and key.
