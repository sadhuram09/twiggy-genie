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

**Status:** Proposed with M1, awaiting approval. Full rationale, tests and limits are in `docs/M1_DATA_AND_SAFETY.md`.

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
