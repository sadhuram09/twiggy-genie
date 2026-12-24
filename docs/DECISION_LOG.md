# Decision Log

**Status:** all entries are **Proposed (R02, 2026-12-23)**. They become Accepted when the user approves R02.

**Columns:** decision, main alternative(s), why. Evidence is in the referenced research file.

| # | Decision | Alternatives rejected | Why |
|---|---|---|---|
| D01 | Single TypeScript service (API, `/mcp`, Genie, static SPA) | Separate MCP and API services; Python backend | One origin, deploy and log stream. One schema language (zod) for MCP, REST and UI. Lowest deadline risk. The brief allows either SDK. |
| D02 | MCP TS SDK **v2** (`@modelcontextprotocol/server` 2.6.0), `createMcpHandler` in dual-era stateless mode | v1 `@modelcontextprotocol/sdk` 1.32.3; Python `mcp` 2.4.1 | v2 implements spec 2026-07-28 and still serves legacy `initialize` clients. The graders' client era is unknown. |
| D03 | Stateless transport, `responseMode: json`, no sessions, GET/DELETE → 405 | Stateful sessions with SSE | Nothing needs server push inside a tool call. Stateless survives restarts and proxies. All state is in the DB, keyed by user. |
| D04 | Opaque per-user bearer tokens (`tg_…`, sha256 stored) verified in our middleware; **no OAuth** for the deadline | OAuth 2.1 plus Protected Resource Metadata | The brief mandates bearer tokens from `/api/eval/token`. Claude connectors accept a static Bearer "API key" (support doc; untested). OAuth is future work. |
| D05 | Hono **4.13.28**, not 5.0.5 | Hono 5; Express 5 | The MCP Hono adapter peers `hono ^4.11.4`. Hono 5 is three weeks old. |
| D06 | PostgreSQL + Drizzle; integer paise | MongoDB; Prisma; floats | Confirmation safety relies on row locks, unique and partial indexes, and CHECK constraints. |
| D07 | Render web Starter ($7) + Render Postgres Basic ($6) | Free tiers; Neon; Railway; Vercel | Always-on through Jan 31. Free Render Postgres expires in 30 days. Neon and Railway are the documented fallbacks. |
| D08 | JSON dataset is authoritative; ids are preserved; seeding is hash-verified | CSV; new surrogate ids | R01 equivalence; tests reference the ids. |
| D09 | `is_open` alone decides orderability; `open_hours` is informational (ranking only) | Enforce hours in IST | The brief names only "closed restaurants". Enforcing hours would block every order from 02:00 to 10:00, and there is no timezone field. |
| D10 | Delivery only within the profile city, enforced at add, preview and place | Allow any city; a radius | No radius data. Prevents nonsensical ETAs. |
| D11 | Two budget layers: default budget → approval challenge; explicit `max_total_inr` → hard limit. Above ₹2,000 → challenge, with the acknowledgement honoured only after the challenge was issued. | One flag set by the client | Makes "asks again above ₹2,000" structural even for external clients. Budgets are never raised silently. |
| D12 | Confirmation id: 256-bit, hash stored, user-bound, bound to cart version, lines, total, address and profile version, 10-minute TTL, single live confirmation per user | Signed JWT confirmation | DB state gives single use, superseding and replay detection. JWTs can't be revoked or consumed atomically. |
| D13 | Replaying `place_order` with a used id returns the **original order** (`replayed:true`) | An error code | Retry after a timeout must not lead a client to re-preview and double-order (R01 A37). |
| D14 | Genie never exposes `place_order` to the LLM; placement happens only from the approve button or a deterministic consent classifier | A prompt telling the LLM to wait for "yes" | Consent must hold even if the model is fooled by injected text. |
| D15 | No MCP tool can change the profile or address | A profile tool | The address payloads in R023, R058 and R118 target exactly that. Profile edits are web-UI only. |
| D16 | Raw dataset not committed; seed downloads or verifies by hash | Vendor the data | Redistribution licence unknown. **Ask the organizers.** |
| D17 | Raw `description` never leaves the DB; `summary` is generated | Sanitise the descriptions | No sanitiser is provably complete. Dropping the field is. |
| D18 | Allergens: recorded set intersection, plus egg veg_type rule, plus keyword blocks for untracked allergens (fish, etc.); never say "safe" | Trust the data only | Fish isn't tracked (93 Fish Fry dishes have `[]`). The D0159 and D0114 traps. |
| D19 | Deterministic keyword plus synonym search; no embeddings | Vector search | 3,000 dishes, structured filters, and explainability. No demonstrated need. |
| D20 | ETA = prep + haversine × 1.3 / 20 km/h; city-centre fallback labelled as an estimate | Routing API | No external dependency. Matches R01's central model. |
| D21 | Vercel AI SDK 7 with `@ai-sdk/mcp` over **HTTP loopback** to our own `/mcp` | In-process tool calls; LangGraph or Mastra | Brief: "the same MCP tools". Same auth and audit path. Minimal framework. |
| D22 | LLM `claude-sonnet-5-6` primary, `claude-haiku-5-5` fallback; the final pick comes from Suite A data | Gemini or Groq primary; Opus | Verified pricing ($2/$10 and $0.10/$0.50). Safety is in code, so the model buys conversation quality. Cross-provider Gemini only if its spike passes. |
| D23 | Vite React SPA served by Hono | Next.js 16 | One process and origin. SSR isn't needed for an authenticated app. |
| D24 | Own auth (scrypt, opaque sessions) | better-auth; Auth.js | Small surface, custom token kinds, no native modules. |
| D25 | Lifecycle derived from a stored schedule on read; no timers | Cron or queue worker | Survives restarts, idempotent, one process. |
| D26 | Preference memory derived from order history; Genie-only context, not an MCP tool | A ninth MCP tool; LLM-written memory | Keeps the 8-tool contract exact. Memory can't be poisoned through chat. |
| D27 | Out-of-city requests, missing restaurants and infeasible requests → explain, then ask; never auto-relax or substitute | Best-effort substitution | Hidden tests include traps. Silent relaxation counts as a violation. |
| D28 | "Under N" means `total ≤ N−1` (strict); "up to N" means `≤ N` | Treat both as `≤ N` | R01 A15 and A16. All prices are whole rupees. |
| D29 | Split orders to avoid the ₹2,000 challenge are allowed, each separately approved; Genie flags them | Block them | No rule forbids it. Every order still needs its own consent. |

**Open, needing user or organizer input** (defaults are already applied above):
- D16: licence.
- Whether `budget` is per order (assumed yes).
- Whether hidden tests expect cross-city ordering (assumed no).
- Whether to keep the Claude connector OAuth-free (assumed yes).

---

## M0 corrections and additions (2026-12-23, from registry evidence and the M0 brief)

**Status:** D30–D37 are **Accepted** (approved with M0). D11 is superseded by D33 and D34. D13 is refined by D32.

| # | Decision | Evidence or reason |
|---|---|---|
| D30 | **Node 24.24.0 ("Krypton" LTS)**, not 26.15.1. Pinned in `.node-version`, `.nvmrc` and `engines` (`>=24.22.1 <25`), installed per project with nvm (the system default is unchanged). | Prefer the mature line: 24 is LTS since Oct 2025 and supported to Apr 2028, beyond the judging window. It still ships corepack, which the pnpm pin relies on. It meets Inspector 2.20.0 (`^24.22.1`), Vitest 5 (`^24`), Vite 8 (`>=22.12`), AI SDK 7 (`>=22`) and Hono 4. |
| D31 | **TypeScript 6.0.3**, not 7.1.2 | `typescript-eslint@8.77.0` declares peer `typescript >=4.8.4 <6.1.0`, so TS 7 is incompatible with type-aware linting. 6.0.3 has been stable since 2026-04-16. |
| D31a | **pnpm 10.34.10** through `packageManager` and corepack; `save-exact`, `engine-strict`, `strict-peer-dependencies` | A mature major (10.x since 2025-01, still maintained) rather than 12.x (2026-08). Strict peers proved the dependency set installs cleanly. |
| D31b | **`postgres` (postgres.js) 3.4.11**, not 4.3.0 | 4.0.0 is only two months old (2026-10-29). The v3 line is mature and maintained (3.4.11 on 2026-12-08). Drizzle peers `postgres >=3`. |
| D31c | Deferred installs: Drizzle (M1), MCP SDK (M3), AI SDK (M4). Their versions and peers were re-verified on 2026-12-23: `@modelcontextprotocol/hono@2.0.2` peers `hono ^4.11.4` and `server ^2.3.0`; `@modelcontextprotocol/server@2.6.0` depends on `zod ^4.2.0` (we use 4.6.7); `ai@7.1.19` and `@ai-sdk/*` peer `zod ^4.1.8`; `@ai-sdk/react` peers `react ^19.2.1`. Each is re-checked when installed. | Install only what the milestone uses. |
| D31d | PostgreSQL **16** for local tests (throwaway cluster), CI (`postgres:16` service) and the planned Render database | Docker Desktop's WSL integration is off on the dev machine. Local PG 16 binaries exist, so parity uses 16. |
| D32 | **Confirmation replay:** a retried, already-consumed confirmation returns the original order **only** as an explicitly marked idempotent replay (`replayed: true`). It never creates a second order, and it can never expose another user's order: lookup is by `(id_hash, user_id)`, so another user's id is `CONFIRMATION_NOT_FOUND`. **An expired unused confirmation always fails** (`CONFIRMATION_EXPIRED`). | M0 brief §9; refines D13. |
| D33 | **Budget:** an explicit user-stated spending limit (`max_total_inr`) is a hard limit that no flag, acknowledgement or agent can override. Only the user stating a new limit changes it. The profile default budget is a separate, approvable check (`over_default_budget`). | M0 brief §9; supersedes D11 part 1. |
| D34 | **High-value approval above ₹2,000 is a separate mechanism** from budget checks. It has its own challenge code (`high_value_over_2000`), challenge record and acknowledgement. It is required even when the total is within the user's budget, and it isn't satisfied by an over-budget acknowledgement. | M0 brief §9; supersedes D11 part 2. |
| D35 | **LLM provider stays replaceable:** Genie depends on a small provider interface (model factory and usage-to-cost table) chosen by env (`LLM_PROVIDER`, `LLM_MODEL`). No model is selected for production until its id is verified against the provider's live models API **with the application's own key** and a tool-calling smoke test passes. **A Claude Code login is not an application API credential** and is never used by the app. | M0 brief §9; refines D22, which becomes "candidates" rather than a selection. |
| D36 | **No compatibility claims without passing tests.** "Dual-era" and any named client (Claude, ChatGPT, Cursor) are claimed only after a recorded test against our server. **MCP Inspector is the first mandatory external-client target (M3 exit criterion).** | M0 brief §9; refines D02 and D04 wording. |
| D37 | Not published: the raw dataset, the R01 audit script and its JSON outputs, which embed dataset text verbatim (`research/scripts/audit_dataset.py`, `R01_DATA_PROFILE.json`, `R01_INTENT_MATRIX.json`), and the organizer brief (`docs/COMPETITION_BRIEF.md`). All three stay local and git-ignored. The dataset can be re-fetched with `pnpm dataset:fetch`. The R01 audit tooling and the brief are held only by the team. | Redistribution permission not established (D16). |

---

## M1 decisions (2026-12-23)

**Status:** Approved with M1 (security corrections applied in M2: D49 supersedes the D43 advisory, D51 refines D33). Full rationale, tests and limits are in `docs/M1_DATA_AND_SAFETY.md`.

| # | Decision | Alternatives | Reason |
|---|---|---|---|
| D38 | **drizzle-orm 0.45.4 and drizzle-kit 0.31.11** (npm `latest` dist-tags, verified 2026-12-23) | 1.0.0 release candidates and betas | Prerelease tags are excluded. drizzle-orm peers `postgres >=3`, which matches D31b. drizzle-kit is used only to generate and check migrations; it never runs `push`. |
| D39 | **Forward-only migration runner** with a PostgreSQL advisory lock and drizzle's journal; triggers go in hand-written SQL migrations | `drizzle-kit migrate` / `push` | Safe for concurrent starts. Never drops. CI fails on schema drift (`db:generate` must produce no files). |
| D40 | **Integrity in the database as well as the domain:** paise checks, quantity 1–20, `jain ⇒ veg`, allergen token set, composite FKs for single-restaurant carts and order↔confirmation ownership, partial unique index for one live confirmation, immutable order snapshots by trigger | Application checks only | A bug in M2–M4 code can't persist an invalid row. Each constraint has an integration test. |
| D41 | **Catalogue ingestion is transactional and idempotent**: upsert by original id; unchanged rows untouched; post-condition requires exactly the dataset ids, else roll back; only catalogue tables are written | Truncate and reload | Orders and carts reference dishes, so reloading would break history. A rerun produces 0 changes. |
| D42 | **In-memory catalogue cache** with an explicit lifecycle, atomic swap and import-version refresh; `/readyz` requires it. **Checkout must re-read price and `is_open` in its transaction** | Query PostgreSQL per search | Rules stay in one language (TypeScript). About 1.8 MB of heap; search p50 2–5 ms. A stale cache can't bypass checkout. |
| D43 | **Supplementary allergen rules are separate from recorded allergens** and can only add restrictions: the egg `veg_type` rule; whole-word name keywords for untracked allergens (fish, sesame, mustard); literal matching of unknown user terms; an `ALLERGEN_NOT_TRACKED` advisory | Ignore untracked allergens | An untracked allergen is the critical gap (R01 §4). The 93 fish dishes record no allergen. |
| D44 | **Three-valued safety decision** (`allowed`, `rejected`, `approval_required`); hard violations always win; only two approval codes exist and each needs its own acknowledgement | Boolean `ok` plus warnings | It makes D33 and D34 structural: no approval path can reach a diet or allergen violation. |
| D45 | **Search:** hard rules are never relaxed; relaxation options cover optional filters only, one at a time, each counted with hard rules applied. Queries need at least 50% token overlap and one real word (a bare number never matches). `min_rating` applies to the restaurant rating | Fuzzy matching; offering other cities | Prevents fabricated matches and unsafe "alternatives" (intent 6-style lookups and intent 34's impossible request). |
| D46 | **Projection allow-list:** domain objects have no description field; `buildCatalog` copies declared fields only; DTOs use allow-listed keys and a generated `summary` | Rely on TypeScript types | Types are erased at runtime. An object spread nearly leaked `descriptionRaw` (M1 failure 1). |
| D47 | **Safe DB error reporting:** CLIs and logs print only the driver message and SQLSTATE (`describeDbError`), never Drizzle's query-plus-parameters message | Print the error message | Parameters can contain untrusted dataset text or user data. |

---

## M2 decisions (2026-12-23)

**Status:** Proposed with M2, awaiting approval. Full rationale, diagrams, tests and limits are in `docs/M2_COMMERCE_AND_CHECKOUT.md` (section numbers in brackets).

| # | Decision | Alternatives | Reason |
|---|---|---|---|
| D48 | **Research docs paraphrase restricted material**, citing dataset and template ids. A restricted-text n-gram scan is part of the gate. Git history is **not** rewritten without owner approval. [§1.1] | Quote verbatim; rewrite history silently | Publication limits (D37). A history rewrite is destructive and needs explicit approval. |
| D49 | **Untracked allergens are a hard block** (`ALLERGEN_UNVERIFIABLE`). The three outcomes (confirmed conflict, no recorded conflict, unverifiable) are reported separately and can't be approved away. [§1.2] | M1 advisory | The data can't show that a dish is free of an allergen it doesn't track. Failing open is unsafe. |
| D50 | **`veg` + recorded egg ⇒ egg dish**; unknown `veg_type` ⇒ non-veg. No inferred ingredients. [§1.3] | Trust `veg_type` | Conservative reading of contradictory metadata. |
| D51 | **Explicit limit persisted on the cart.** A tool may set or lower it (committed even if the preview fails); omitting it keeps it; raising it gives `SPENDING_LIMIT_LOCKED`; only a session-authenticated `PUT /api/cart/spending-limit` raises or clears it; it ends at placement. [§1.4] | Per-call argument | An LLM argument isn't evidence of human approval. |
| D52 | **Own auth:** scrypt (N=2^15, r=8, p=1), 256-bit opaque bearer tokens stored as SHA-256, kinds session/mcp/genie with expiry and revocation, HttpOnly SameSite=Lax cookie, CSRF via Sec-Fetch-Site/Origin plus JSON content type. [§2] | JWT; bcrypt/argon2 native; third-party auth | Revocable, dependency-free, one identity model for REST, MCP and Genie. |
| D53 | **Session-only scope** for profile, address, spending-limit and token management. MCP/Genie tokens get 403. [§2] | Any token | Agents must not rewrite the user's diet, allergens or limits. |
| D54 | **Eval token:** fresh isolated user per call, validated profile, exact paise budget, simulated city-centre address (bounding-box midpoint of the city's restaurants), 60-day `mcp` token, generous per-IP and global rate limits, no secret. [§3] | Shared demo user; require an API key | Brief contract; organisers can't be asked for an undocumented secret. |
| D55 | **Any profile/address change bumps `profiles.version`** and supersedes the confirmation and challenges. Addresses must be in the profile city and within 40 km. [§4] | Re-check only at place | A preview must never outlive the profile it was computed for. |
| D56 | **Single cart mutation service** (add/set/subtract/remove/replace/replace_cart/clear). Row locks, version bump and checkout invalidation on every effective change. Cross-restaurant adds give a structured 409 unless `replace_cart`. [§5] | One endpoint per verb; auto-replace | R02 tool compatibility; no silent discard; atomic rejection. |
| D57 | **One error envelope with stable codes and `retryable`.** Headline = most fundamental violation, all violations in `details`. Validation errors show paths only. [§6] | Free-form errors | Agents and UI can branch on codes; no input echo. |
| D58 | **Persisted approval challenges** bound to user, cart and version, profile version, lines hash, address hash, total, code and expiry. An acknowledgement counts only against a pending challenge from an earlier preview. Thresholds are strict (> ₹2,000; > default budget). [§7] | Stateless flags | Prevents skip-ahead acknowledgements. Removing the check makes tests fail (mutation-checked). |
| D59 | **Confirmation ids:** `cnf_` + 256 bits, hash-only storage, owner-scoped lookup, 600 s TTL, one live per user, superseded by any new preview or state change, never logged. [§7] | Signed stateless token | Revocable and single-use; enforced by DB unique indexes. |
| D60 | **18-step placement transaction** that re-reads and re-checks everything, never trusts client totals, and rolls back fully on error. [§8] | Trust preview snapshot | Stale-data and partial-order safety; verified by an injected-failure test. |
| D61 | **READ COMMITTED + explicit global lock order; confirmation id is the idempotency key** (row lock + unique index; `23505` → replay). [§9] | SERIALIZABLE with retries; idempotency-key header | Deterministic serialisation without retry loops; replay returns the same order. |
| D62 | **Lifecycle derived from a stored schedule**, materialised on read/cancel and by a 5 s sweeper, events stamped at scheduled times, unique per status, DB trigger forbids backwards/terminal changes; cancel only PLACED/ACCEPTED after advancing. `SIM_TIME_SCALE` default 0.1. [§10] | In-memory timers | Survives restarts; deterministic tests; race-safe cancel. |
| D63 | **Scoped lint relaxation** for `any`-typed JSON in HTTP integration tests and the smoke script only. | Cast every response; disable globally | Keeps production code under every type-aware rule. |

## M3 decisions (2026-12-24)

Section references (§) are to `docs/M3_MCP_SERVER.md`.

| # | Decision | Alternatives | Reason |
|---|---|---|---|
| D64 | **The MCP layer is a thin adapter.** Each tool validates input, calls one M2 service method with the authenticated user id, and projects the result. No business logic lives in `src/server/mcp/`. [§1, §6] | MCP-specific cart/checkout code | One cart path, one checkout path, one set of rules; the REST and MCP tests guard the same code. |
| D65 | **Official TypeScript SDK v2 2.6.0** (`@modelcontextprotocol/server` + `client`, exact pins), `createMcpHandler` with `legacy: 'stateless'` and `responseMode: 'json'`, mounted on Hono via `handler.fetch`. A fresh `McpServer` per request; no sessions. [§2, §3] | SDK v1 1.32.3 (R02 choice); `@modelcontextprotocol/hono`; session transport; hand-written JSON-RPC | v2 is the stable line and serves both protocol eras; stateless needs no sticky sessions and survives restarts; JSON mode lets one timeout bound the whole exchange. |
| D66 | **scrypt raised to N=2^17, r=8, p=1** (OWASP minimum), with at most 2 concurrent derivations and a re-hash on the next successful login. Old hashes keep verifying. [§11] | Keep N=2^15; argon2 (native dependency); force password resets | Meets the cheat sheet without breaking accounts; the gate bounds memory to 256 MiB on a small instance. |
| D67 | **Search honours the explicit spending limit** (price cap plus a notice). [§7] | Enforce only at add/preview | Otherwise the agent is shown dishes the user can never check out. |
| D68 | **Cart safety checks run before the single-restaurant check.** [§7] | M2 order (conflict first) | An unsafe dish must be refused outright, not answered with an offer to empty the cart. |
| D69 | **Bearer tokens only, no OAuth; `/.well-known/*` returns a JSON 404.** Origin is checked only when present. [§5] | OAuth 2.1 authorization server; reject requests without an Origin header | The brief asks for a per-user bearer token and a documented test token. OAuth would be scope added only for compatibility claims. Non-browser clients send no Origin. |
| D70 | **Errors are `isError` results with text-only content:** a one-line human summary plus a JSON envelope `{code, message, retryable, next_action, details?}`. No `structuredContent`. Internal errors are generic. [§9] | Protocol errors for business failures; `structuredContent` on errors | Models can read and recover from tool errors; strict clients that validate outputs don't reject error results; a failure can't pass for a successful order. |
| D71 | **`tool_audit` table:** ids, tool, era, timing, outcome, code, order id. No arguments or payloads; fire-and-forget writes. [§10] | Log-only auditing; full payload capture | Durable, joinable traces for Genie without storing secrets or personal data. |
| D72 | **Genie boundary:** an internal SDK client over real HTTP; `place_order` is hidden from the model and refused locally; confirmation ids are held in the session; only `placeApproved()` (app code, after UI approval) places an order. [§12] | Calling services directly; giving the model `place_order` with an instruction | The brief requires Genie to use the same MCP tools; consent must be enforced in code, not in prompts. |
| D73 | **Secret scanning with `secretlint` 15.1.0** (pinned dev dependency, built-in recommended preset, exact-string allow list for five reviewed fixtures, a CI step). [§11] | Retired `@secretlint/quick-start`; gitleaks binary | Maintained, pinned and reproducible in CI through pnpm. |

## M4 decisions (2026-12-24)

Section references (§) are to `docs/M4_GENIE_AGENT.md`.

| # | Decision | Alternatives | Reason |
|---|---|---|---|
| D74 | **Gemini primary through the AI SDK** (`ai` 7.1.20, `@ai-sdk/google` 4.0.149, default `gemini-3.8-flash`), Groq as configured fallback (explicit `GENIE_MODEL`), Anthropic not implemented. The orchestrator sees only `LanguageModel`. [§2] | Claude Sonnet (R02 plan, D21); provider SDKs directly | Owner decision (Gemini primary, Groq fallback, no paid billing); the AI SDK keeps the provider replaceable and gives a deterministic mock model for tests. **The model is not yet live-verified (no key).** |
| D75 | **Genie stays an MCP client over HTTP** with the existing `GenieMcpSession`, not `@ai-sdk/mcp`: tools are built from `tools/list` with restricted schemas and wrapped in our own `execute`. [§1, §6] | `@ai-sdk/mcp` auto-tools | The wrapper must hide `place_order`, strip trusted-only arguments, intercept cancellation, hold confirmation ids and dedupe mutations; auto-generated tools would bypass all of that. |
| D76 | **Approval is decided by a deterministic classifier or a button, never by the model.** Approve only if every word is affirmative/filler; change words, numbers, negations, conditions and questions never approve; anything but approve/decline invalidates the pending action. [§7] | LLM intent classification; keyword "yes" anywhere | A prompt-injected or confused model must not be able to produce consent; conservative misses only cost the user one more click. |
| D77 | **Pending actions** (`final_order`, `approvals`, `cancel_order`, `replace_cart`) are created only at the end of a turn and resolved only by a later user message or `POST …/actions/:id`. The model's `cancel_order` and a cross-restaurant add become pending confirmations. [§7, §9] | Let the model cancel or replace directly | Consequential operations need explicit human intent; no same-turn self-approval is possible. |
| D78 | **Confirmation ids live only in a process-memory vault** bound to user, conversation and action id, single-use, with the confirmation's own expiry; after a restart the user re-previews. [§7] | Persist encrypted ids; give the id to the browser | Nothing durable or client-visible can leak or replay it; the server-side binding (cart, profile, address, total) still applies. |
| D79 | **Additional approvals are shown one at a time and acknowledged only by trusted code** with a fresh preview, followed by a separate final confirmation. [§8] | Combined approval; model sets ack flags | Each challenge must be seen and approved explicitly; acknowledgement arguments are not model inputs. |
| D80 | **Structured conversation state + last 16 messages** (user/assistant text only; tool results not stored). Limit, pending action, recent items and last order survive context truncation. Turn lock per conversation. [§3] | Full transcript with tool results; vector memory | Bounded context; injected catalogue text never accumulates; "make it two" resolves from real state; concurrent messages can't interleave. |
| D81 | **Typed SSE event contract** in `src/shared/genie-events.ts`, validated before sending, with a guard that refuses credential-like values. [§10] | AI SDK UI message stream | A small stable contract M5 can build on, independent of the provider and SDK internals. |
| D82 | **Stated spending limits come only from the user's words** (`extractSpendingLimit`) and are enforced in code on search and preview arguments, then again by the server. [§6] | Trust the model's `max_total_inr` | An LLM argument is not evidence of the user's limit (D51), and the cap must hold even if the model forgets it. |
| D83 | **Usage is recorded as reported**: tokens null when not reported, cost labelled an estimate from the documented paid list price. [§12] | Estimate tokens locally | Owner rule: never invent token counts. |
| D84 | **M3 corrections:** `/mcp` answers 503 (JSON-RPC error, `Retry-After`) without a database; `AUTH_HASH_CONCURRENCY` bounds scrypt memory; nullable output schemas left unchanged. [§18] | 404; fixed concurrency | Truthful outage signal; fits a 512 MB free instance; no contract churn during judging. |
| D85 | **Free staging plan: Render free web service + Neon free PostgreSQL**, seeded at build time. Not deployed in M4 (no account access here). [§17] | Paid Render (needs approval) | Owner authorised only free staging; Neon free persists beyond Render free Postgres's 30 days. |
| D86 | **Default model `gemini-3.5-flash-lite`** (M4.1), with optional `GENIE_FALLBACK_MODEL` (`gemini-3.1-flash-lite`). Replaces D74's `gemini-3.8-flash`. | 3.8 Flash; 3.6 Flash with a longer timeout | Verified live: 3.8 Flash gave 503 on every call, 3.6 Flash took 17–54 s, Flash-Lite took 3–10 s and passed 31/32 scenarios. Kept replaceable by env. |
| D87 | **Fallback model only before the turn acts**: tried once on 429/503 when no text or tool call happened yet. | Retry the whole turn; retry after tools | A retry after a tool call could repeat a mutation; before it, nothing can have happened. |
| D88 | **Step limit 8** and a truthful cart summary when a turn stops without words or is cut off. | Keep 6; generic apology | Multi-item orders need search + menu + several adds + preview (eval F-003); the user must always learn the real cart state. |
| D89 | **Web app without a UI framework**: React 19 + hand-written CSS with design tokens and hash routing; no inline styles, no external fonts or images. | Component library; CSS-in-JS | The CSP stays `style-src 'self'`; the bundle stays small (88 kB gzip JS); no unlicensed assets. |
| D90 | **Dish cards come from a server `dishes` event**, derived from `search_restaurants` / `get_menu` results (compatible dishes, catalogue prices). | Parse model text; client-side search | Prices and dish ids are never parsed from prose (M5 rule). |
| D91 | **Review order = `POST /api/genie/conversations/:id/preview`**: Genie's trusted `preview_order` without a model call; the approval and final-preview cards bind to server `action_id`s. | Browser calls `/api/checkout/preview` | The REST preview returns the confirmation id; the browser must never receive it. |
| D92 | **Order tracking over SSE** (`/api/orders/:id/events`, owner-only, event ids, ends at a terminal status), with a polling fallback in the page. | WebSocket; polling only | Fits the stateless single process; status is computed on the server by the existing lazy lifecycle. |
| D93 | **Guest quick start registers a fresh account per visitor** (random credentials shown once). | Shared demo login | Judges must not share a cart or orders (M5 rule). Bounded by the existing 20/h per-IP registration limit. |
| D94 | **Browser tests run the production server code with a deterministic rule-based model** (`scripts/e2e`), plus a separate real-Gemini browser flow outside CI. | Real model in CI; API-only tests | Deterministic CI without a key; the real-model run proves the integration. |
| D95 | **Free staging: migrations and seed run in the build; `channel_binding` is stripped from the database URL** (postgres.js would send it as a server parameter). | Manual seeding; requiring users to edit Neon's URL | Render Free has no pre-deploy step; Neon's default URL failed in rehearsal without the fix. |
