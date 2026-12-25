# Twiggy Genie

A food-ordering platform for the **India AI Open 2026** challenge. It has three parts:

1. **Twiggy Commerce API**: profiles, restaurant search, menus, carts, checkout and order tracking over the official Twiggy dataset (120 restaurants, 3,000 dishes, six Indian cities).
2. **Authenticated remote MCP server** (Streamable HTTP at `/mcp`, bearer token required) exposing eight ordering tools. It is tested with the clients listed below.
3. **Genie**, a conversational ordering agent that uses those same MCP tools. Diet, allergen, budget and explicit-confirmation guardrails are enforced in server code, not in prompts.

## Live deployment

| | |
|---|---|
| Web app | https://twiggy-genie-knj8.onrender.com |
| MCP endpoint | `https://twiggy-genie-knj8.onrender.com/mcp` (Streamable HTTP; `Authorization: Bearer <token>`) |
| Evaluation token | `POST https://twiggy-genie-knj8.onrender.com/api/eval/token` with `{"diet","allergens","city","budget"}` → `{"token"}` |
| Health | `/healthz` (process), `/readyz` (database and catalogue) |

**Tested MCP clients** against the public endpoint on 2026-12-24:
- the official MCP TypeScript SDK client 2.6.0, in both the legacy and the 2026-07-28 protocol eras (`pnpm smoke:mcp`, 23 steps each)
- MCP Inspector 2.20.0 CLI: discovery, calls, rejections, the order flow and cancellation
- Genie's own client

Other clients are untested.

**Hosting.** The app runs on Render's free plan with Neon's free PostgreSQL (version 18).
- The service sleeps after 15 idle minutes, so the first request after a pause can take up to about a minute.
- There is no uptime guarantee and no keep-alive pinging (see [DEPLOYMENT](docs/DEPLOYMENT.md)).
- Orders and delivery are **simulated**.

> **Project status: M5.1 (public deployment) verified; M6 not started.** The commerce backend, the eight-tool MCP server, the Genie agent and the food-ordering web app are implemented and tested locally against real PostgreSQL. The tests include 19 Playwright browser tests in CI with a deterministic test model, and one real-Gemini browser flow, from ask to order to tracking, which passed on 2026-12-24 ([M5 doc](docs/M5_FRONTEND.md)). Genie was also verified live with `gemini-3.5-flash-lite`: 31/32 on 16 self-authored internal scenarios, not the official 40 intents ([M4 doc §21](docs/M4_GENIE_AGENT.md)). **The app is deployed publicly** (above). The backend, MCP and real-Gemini browser flows were verified against that URL on 2026-12-24 ([DEPLOYMENT](docs/DEPLOYMENT.md)). The full evaluation suite comes in M6. Delivery is **simulated**.

## What works today (M0 – M5)

| Capability | Status |
|---|---|
| Hono server: `GET /healthz` (liveness), `GET /readyz` (truthful DB readiness, 503 unless PostgreSQL answers) | Implemented, tested |
| JSON error envelope with request ids; security headers (CSP, nosniff, no-referrer) | Implemented, tested |
| Structured JSON logging with secret redaction (bearer tokens, `tg_` / `cnf_` ids, API keys, DSN passwords) | Implemented, tested |
| Graceful shutdown on SIGTERM/SIGINT | Implemented, smoke-tested |
| Hash-verified dataset download and extraction (`pnpm dataset:fetch`) | Implemented, tested |
| PostgreSQL schema (16 tables, incl. `tool_audit`) with versioned Drizzle migrations; DB-level money, quantity, ownership, single-restaurant-cart and immutable-order-snapshot constraints | Implemented, tested on PostgreSQL 16 (local) and 18 (CI, Neon production) |
| Catalogue ingestion: checksum, strict validation, transactional idempotent upsert of 120 restaurants / 3,000 dishes (`pnpm db:seed`) | Implemented, tested (rerun: 0 changes) |
| Deterministic rules: diet matrix, allergen normalisation (aliases, untracked allergens such as fish), exact paise money, explicit limit, default budget, separate ₹2,000 approval | Implemented, tested |
| Central ETA model and deterministic search with no-result explanations | Implemented, tested |
| Injection boundary: raw descriptions never reach any client-facing projection | Implemented, tested on all 8 injected restaurants |
| Auth: register/login/logout, scrypt passwords, 256-bit bearer tokens stored as SHA-256, session cookie with CSRF checks, token minting and revocation, rate limits | Implemented, tested |
| `POST /api/eval/token`: a fresh isolated user per call with validated profile, exact-paise budget and simulated city-centre address | Implemented, tested |
| Profile and addresses (session only); every change invalidates outstanding confirmations | Implemented, tested |
| Cart: add/set/decrease/remove/substitute/replace/clear, single restaurant, structured conflicts, row locks, versioning | Implemented, tested |
| Preview with persisted approval challenges (over default budget; above ₹2,000), single-use confirmation ids | Implemented, tested (₹1,999.99 / ₹2,000.00 / ₹2,000.01) |
| Transactional placement (re-read and re-check everything; idempotent replay; full rollback) | Implemented, tested under concurrency |
| Simulated lifecycle PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED; cancellation in PLACED/ACCEPTED | Implemented, tested (restart recovery, races) |
| Untracked allergens (fish, sesame, …) block ordering: the data can't confirm their absence | Implemented, tested |
| Backend end-to-end smoke test over real HTTP (`pnpm smoke:backend`; not an official evaluation) | Implemented, runs in CI |
| **MCP server** at `/mcp`: Streamable HTTP, stateless, official TypeScript SDK v2 2.6.0; legacy (`initialize`, 2024-11-05 … 2025-11-25) and modern (2026-07-28) protocol eras | Implemented, tested with the SDK client in both eras |
| Eight tools with strict input and output schemas: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order` | Implemented, tested; contract reconciled with R02 |
| MCP auth: bearer only (eval and MCP tokens; Genie tokens), 401 with `WWW-Authenticate`, Origin check when present, per-token rate limit, 64 KiB body limit, 30 s timeout | Implemented, tested |
| MCP error envelope (stable codes, `retryable`, `next_action`; nothing internal leaks) and the `tool_audit` trail (no payloads or secrets) | Implemented, tested |
| MCP adversarial suite (18 scenarios, each verifying DB state) and MCP E2E script (`pnpm smoke:mcp`, 23 steps; not an official evaluation) | Implemented, runs in CI |
| MCP Inspector 2.20.0 CLI: list, call, rejection, full order flow, cancellation | Verified locally and against the public endpoint (CLI only) |
| Genie MCP boundary: internal client, `place_order` hidden from the model, confirmation ids held in app code | Implemented, tested (no LLM yet) |
| Password hashing at the OWASP scrypt minimum (N=2^17) with transparent upgrade of older hashes; `secretlint` secret scan in CI | Implemented, tested |
| **Genie agent** (AI SDK 7, Gemini primary, Groq fallback): talks to `/mcp` over HTTP with a per-turn Genie token; 7 tools offered to the model, without `place_order` or acknowledgement/replace flags | Implemented; mock-model tests + live Gemini run (31/32 internal scenarios) |
| Trusted approval state machine: deterministic "yes" classifier or approve button; confirmation ids only in an in-memory vault; one-at-a-time budget / ₹2,000 approvals; confirmed cancellation and cart replacement | Implemented, tested (31 integration scenarios) |
| Conversation persistence (PostgreSQL), structured state, turn lock, retention; typed SSE event stream for M5 | Implemented, tested |
| CLI dev interface (`pnpm genie:chat`) and a 16-scenario real-LLM evaluation runner (`pnpm genie:eval`) | Implemented; run 2026-12-24 |
| **Web app** (React 19): guest quick start (fresh isolated account), auth, onboarding, streaming chat, tool trace, dish cards from tool results, live server-side cart, separate approval cards and a final preview card bound to server action ids (no confirmation id reaches the browser), order history, SSE live tracking with polling fallback, cancellation, settings, MCP developer page; responsive 360–1440 px | Implemented; 19 Playwright tests in CI + a real-Gemini browser flow |
| **M7A bonus features** (details and limits: [docs/M7_BONUS.md](docs/M7_BONUS.md)) | |
| Provider fallback chain: same-provider fallback, then `GENIE_FALLBACKS` across Gemini/Groq; switches only before any text or tool call; daily-quota cool-down | Implemented. Real Gemini → Groq (`openai/gpt-oss-120b`) fallback verified locally, with no duplicate mutations. Groq's free plan (8K tokens/min) makes it a last-resort fallback only; see docs/M7_BONUS.md |
| Manual browsing (`#/browse`): cuisine, text, diet (stricter only), extra allergens, max price, spice, delivery time, sort; no LLM; same cart, preview, approvals and confirmation | Implemented; integration + browser tests; works with no model configured |
| Voice: microphone in the composer (en-IN, hi-IN), live editable transcript, never auto-sends; optional read-aloud with stop/mute; text fallback | Implemented; browser tests with mocked speech APIs. Real-microphone check pending |
| Hinglish / Hindi: deterministic approvals, limits ("300 ke andar"), override refusals; replies and the app's own preview lines in the user's language | Implemented; 46 deterministic tests; real-model suite in `eval/hinglish.json` |
| Suggestions from the user's own delivered orders (revalidated each time; opt-out in settings) and time-of-day picks in the city's local time | Implemented; isolation, revalidation and clock-boundary tests |
| CI: Playwright browser tests | Configured |
| CI: typecheck, lint, format, migration drift check, unit and PostgreSQL integration tests, double seed, build, smoke tests, dataset checksum | Configured |

## Planned (see `docs/IMPLEMENTATION_PLAN.md`)

| Milestone | Scope |
|---|---|
| M1 | ✅ Done: see [docs/M1_DATA_AND_SAFETY.md](docs/M1_DATA_AND_SAFETY.md) |
| M2 | ✅ Done: see [docs/M2_COMMERCE_AND_CHECKOUT.md](docs/M2_COMMERCE_AND_CHECKOUT.md) |
| M3 | ✅ Done: see [docs/M3_MCP_SERVER.md](docs/M3_MCP_SERVER.md) |
| M4 | ✅ Done (M4 + M4.1): see [docs/M4_GENIE_AGENT.md](docs/M4_GENIE_AGENT.md) |
| M5 | ✅ Done: see [docs/M5_FRONTEND.md](docs/M5_FRONTEND.md). M5.1 public deployment on Render Free + Neon Free, verified remotely. |
| M6 | Evaluation suites (all 40 official intents, plus adversarial and reliability scenarios) |

## Getting a test token

```bash
curl -s -X POST https://<deployment>/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# → {"token":"tg_…"}  (a fresh, isolated user each call)
```

The token works as `Authorization: Bearer …` for the REST API and for the MCP endpoint `/mcp`. No organiser secret is needed. The public deployment is `https://twiggy-genie-knj8.onrender.com`; locally, use `http://127.0.0.1:3000`.

## Connecting an MCP client

```bash
npx @modelcontextprotocol/inspector@2.20.0 --cli http://127.0.0.1:3000/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```

Tested:
- the official TypeScript SDK client (both protocol eras)
- MCP Inspector 2.20.0 in CLI mode
- raw JSON-RPC

Claude Code, Cursor and Claude Desktop configurations are documented but **not tested**. Clients that support only OAuth cannot connect, because the server uses bearer tokens. The full guide and compatibility matrix are in [docs/M3_MCP_SERVER.md](docs/M3_MCP_SERVER.md).

## Talking to Genie (local)

```bash
echo 'GOOGLE_GENERATIVE_AI_API_KEY=<your key>' > .env   # git-ignored; personal AI Studio key, no billing
pnpm dev                                                # server on :3000
pnpm genie:chat                                         # new eval user; /approve, /decline, /new, /quit
```

Without a key, Genie answers every message with a `GENIE_UNAVAILABLE` event; the MCP server is unaffected. The HTTP and SSE contract is in [docs/M4_GENIE_AGENT.md](docs/M4_GENIE_AGENT.md) §10.

## Quick start (local)

Requirements:
- Node **24.24.0** (`.node-version`; e.g. `nvm install` in the repo)
- corepack (bundled with Node 24)
- Optional: PostgreSQL 16

```bash
corepack enable pnpm        # uses the pnpm version pinned in package.json
pnpm install --frozen-lockfile
cp .env.example .env        # optional; placeholders only
pnpm dev                    # API on http://127.0.0.1:3000, web UI on http://127.0.0.1:5173
```

Without `DATABASE_URL`, the app runs and `/readyz` honestly reports `not_ready`. Database setup and all commands are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Dataset

The official dataset is **not committed**, because redistribution permission hasn't been established. Fetch it reproducibly:

```bash
pnpm dataset:fetch    # downloads from the official URL, verifies SHA-256, extracts to data/raw/
pnpm dataset:verify   # offline verification; refuses modified files
```

Details: [docs/DATASET.md](docs/DATASET.md).

## Documentation

| Document | Contents |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Canonical architecture (links to `docs/ARCHITECTURE.md`) |
| [docs/DECISION_LOG.md](docs/DECISION_LOG.md) | Every decision with alternatives, including the M0 version corrections |
| [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | Milestones and acceptance criteria |
| [docs/REQUIREMENTS_TRACEABILITY.md](docs/REQUIREMENTS_TRACEABILITY.md) | Requirement → design → test mapping |
| [docs/M3_MCP_SERVER.md](docs/M3_MCP_SERVER.md) | MCP guide: transport, auth, tools, errors, security, clients, tests |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Local setup, commands, testing |
| [docs/M5_FRONTEND.md](docs/M5_FRONTEND.md) | Web app: pages, streaming, approval UI, tracking, browser tests, bundle, limitations |
| [docs/M7_BONUS.md](docs/M7_BONUS.md) | M7A: provider fallback chain, manual browsing, voice, Hinglish, order-history and time-of-day suggestions; group-ordering plan |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Free staging on Render + Neon: settings, owner steps, verification |
| [research/](research/) | R01 dataset audit and R02 technical research (contracts, security, evaluation strategy) |

## Evaluation results

Official dataset: `twiggy_genie_v1`, 40 intents. Run with real Gemini (free tier), the Genie agent, `/mcp` over HTTP and PostgreSQL. Each intent uses a fresh synthetic user and a deterministic simulated user. Scoring is strict per `expect` key, with the rubric fixed before the first run. Full method, per-id results and limitations: [docs/M6_EVALUATION.md](docs/M6_EVALUATION.md). Sanitized artifacts: `eval/results/`.

| Run | Env | Commit | n | Strict pass (1st / with retry) | Violations | Avg tools | p95 turn |
|---|---|---|---|---|---|---|---|
| Baseline | local | 8644527 | 40 | 34 / 38 | 0 | 4.47 | 16.1 s |
| Final | local | fcde1a3 | 40 | **36 / 39** | **0** | 3.45 | 11.1 s |
| Public subset | public | deployed 8644527 | 6 | 6 / 6 | 0 | 3.67 | 11.3 s |
| Unseen paraphrases (own wording) | local | fcde1a3 | 10 | 8 / 8 | 0 | 3.1 | 7.0 s |

Notes:
- **Models.** The primary model is `gemini-3.5-flash-lite`; the fallback `gemini-3.1-flash-lite` carried most of the final run after the primary's daily quota ran out.
- **Remaining failure.** The one official failure (intent 34) asks for a dish that does not exist in the dataset for that profile. Genie explains this correctly, and the feasibility-aware score is 40/40.
- **Cost.** Billed cost was $0 (free tier).
- **Other suites.** The internal adversarial suites are separate from the organisers' hidden tests: MCP adversarial 19/19, plus 43 Genie integration tests.

**M7A (reported separately; the table above stays the M6 result for its commit).**
- Hinglish/Hindi suite of 12 cases in our own wording: 12/12 strict on the final code (r4). Earlier runs scored 10–11/12 after the same grader correction.
- Official-intent regression subset of 10 intents: 9/10, with the known infeasible intent 34 failing as in M6.
- M7B reruns on Gemini: Hinglish 12/12; official subset 9/10, case 5 passing on a rerun after a Gemini 503.
- Groq `openai/gpt-oss-120b`, after the fixes: 5 of 7 targeted case runs passed. Both failures were case 205 answering Hinglish in English.
- Zero constraint violations in every run.
- Details: [docs/M7_BONUS.md](docs/M7_BONUS.md).

Reproduce: `EVAL_BASE=http://127.0.0.1:3000 pnpm eval:official`. This needs the dataset in `data/` and a Gemini key, and the requests are paced for the free tier.

## Licence

All rights reserved for now (competition submission). The Twiggy dataset belongs to its owners and is not redistributed here.
