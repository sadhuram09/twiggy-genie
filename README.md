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

> **Project status: final release candidate, feature-frozen.** It adds the independent-audit fixes (A1), the security audit (A2) and the compliance check (A3): [docs/FINAL_RELEASE_REPORT.md](docs/FINAL_RELEASE_REPORT.md). Production runs commit `b85dbb5` (deployed and accepted on 2026-12-26) with a least-privilege database role at runtime, and the application code is frozen. M7B is closed: the deployment was verified on 2026-12-26 and the owner's physical voice retests in Chrome passed (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and [docs/M7_BONUS.md](docs/M7_BONUS.md) §B). Implemented and tested:
> - the commerce backend
> - the eight-tool MCP server
> - the Genie agent, with a Gemini → Groq model chain
> - the web app, with manual browsing, voice, Hinglish and suggestions
>
> Official-intent results: [Evaluation results](#evaluation-results). Delivery is **simulated**. Known limitations: [below](#known-limitations).

## What works (M0 – M7B)

| Capability | Status |
|---|---|
| Hono server: `GET /healthz` (liveness), `GET /readyz` (truthful DB readiness, 503 unless PostgreSQL answers) | Implemented, tested |
| JSON error envelope with request ids; security headers (CSP, nosniff, no-referrer) | Implemented, tested |
| Structured JSON logging with secret redaction (bearer tokens, `tg_` / `cnf_` ids, API keys, DSN passwords) | Implemented, tested |
| Graceful shutdown on SIGTERM/SIGINT | Implemented, smoke-tested |
| Hash-verified dataset download and extraction (`pnpm dataset:fetch`) | Implemented, tested |
| PostgreSQL schema (18 tables, incl. `tool_audit` and Genie conversations) with versioned Drizzle migrations; DB-level money, quantity, ownership, single-restaurant-cart and immutable-order-snapshot constraints | Implemented, tested on PostgreSQL 16 (local) and 18 (CI, Neon production) |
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
| **Web app** (React 19): guest quick start (fresh isolated account), auth, onboarding, streaming chat, tool trace, dish cards from tool results, live server-side cart, separate approval cards and a final preview card bound to server action ids (no confirmation id reaches the browser), order history, SSE live tracking with polling fallback, cancellation, settings, MCP developer page; responsive 360–1440 px | Implemented; Playwright tests in CI (29 at M7B) + real-model browser flows on production |
| **M7A bonus features** (details and limits: [docs/M7_BONUS.md](docs/M7_BONUS.md)) | |
| Provider fallback chain: same-provider fallback, then `GENIE_FALLBACKS` across Gemini/Groq; switches only before any text or tool call; daily-quota cool-down | Implemented. Real Gemini → Groq (`openai/gpt-oss-120b`) fallback verified locally, with no duplicate mutations. Groq's free plan (8K tokens/min) makes it a last-resort fallback only; see docs/M7_BONUS.md |
| Manual browsing (`#/browse`): cuisine, text, diet (stricter only), extra allergens, max price, spice, delivery time, sort; no LLM; same cart, preview, approvals and confirmation | Implemented; integration + browser tests; works with no model configured |
| Voice: microphone in the composer (en-IN, hi-IN), live editable transcript, never auto-sends; optional read-aloud with stop/mute; text fallback | Implemented; browser tests with mocked speech APIs. Real-microphone results: [docs/M7_BONUS.md](docs/M7_BONUS.md) §B |
| Hinglish / Hindi: deterministic approvals, limits ("300 ke andar"), override refusals; replies and the app's own preview lines in the user's language | Implemented; deterministic tests (`tests/unit/hinglish.test.ts`); real-model suite in `eval/hinglish.json`; Hinglish order verified on production |
| Suggestions from the user's own delivered orders (revalidated each time; opt-out in settings) and time-of-day picks in the city's local time | Implemented; isolation, revalidation and clock-boundary tests |
| **Final release hardening** (A1, A2, A3; [docs/audits/](docs/audits/)): action-specific approvals (questions, emoji and unread scripts never approve); one server-side spending limit that chat can set or lower but never raise; chat-stated allergens enforced in that conversation and saved to the profile only on explicit confirmation; approvals bound to the cart version; unknown placement outcomes re-offer the same idempotent confirmation; unchecked allergen-absence claims never shown | Implemented, tested (deterministic tests that fail before each fix; targeted real-model check) |
| CI: Playwright browser tests | Configured |
| CI: typecheck, lint, format, migration drift check, unit and PostgreSQL integration tests, double seed, build, smoke tests, dataset checksum | Configured |

## Milestones

Done: M0–M5 (backend, MCP, Genie, web app, public deployment), M6 (evaluation on the 40 official intents), M7A (bonus features) and M7B (Groq verification and release hardening). The details are in the `docs/M*.md` files listed under [Documentation](#documentation). Group ordering and weather integration are out of scope.

## Getting a test token

```bash
curl -s -X POST https://<deployment>/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# → {"token":"tg_…"}  (a fresh, isolated user each call)
```

The token works as `Authorization: Bearer …` for the REST API and for the MCP endpoint `/mcp`. No organiser secret is needed. The public deployment is `https://twiggy-genie-knj8.onrender.com`; locally, use `http://127.0.0.1:3000`.

## Connecting an MCP client

```bash
TOKEN=$(curl -s -X POST https://twiggy-genie-knj8.onrender.com/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}' | jq -r .token)
npx @modelcontextprotocol/inspector@2.20.0 --cli https://twiggy-genie-knj8.onrender.com/mcp \
  --transport http --header "Authorization: Bearer $TOKEN" --method tools/list
```

Locally, replace the host with `http://127.0.0.1:3000`. The first request after an idle period can take up to a minute while the free instance wakes.

Tested:
- the official TypeScript SDK client (both protocol eras)
- MCP Inspector 2.20.0 in CLI mode
- raw JSON-RPC

Claude Code, Cursor and Claude Desktop configurations are documented but **not tested**. Clients that support only OAuth cannot connect, because the server uses bearer tokens. The full guide and compatibility matrix are in [docs/M3_MCP_SERVER.md](docs/M3_MCP_SERVER.md).

## Talking to Genie (local)

```bash
echo 'GOOGLE_GENERATIVE_AI_API_KEY=<your key>' > .env   # git-ignored; personal AI Studio key, no billing
# optional last-resort fallback (free plan, 8K tokens/min):
# echo 'GROQ_API_KEY=<key>' >> .env; export GENIE_FALLBACKS=groq:openai/gpt-oss-120b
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
| [ARCHITECTURE.md](ARCHITECTURE.md) | The system as built: deployed diagram, flows, model chain, state, trust boundaries, code layout |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | R02 design tables and per-milestone notes |
| [docs/M4_GENIE_AGENT.md](docs/M4_GENIE_AGENT.md) | Genie: agent loop, approvals, HTTP/SSE contract |
| [docs/M6_EVALUATION.md](docs/M6_EVALUATION.md) | Official 40-intent evaluation: method, rubric, per-id results (historical, commit fcde1a3) |
| [docs/walkthrough/](docs/walkthrough/) | Plain-language system explanation and the evaluation failure log |
| [docs/DECISION_LOG.md](docs/DECISION_LOG.md) | Every decision with alternatives, including the M0 version corrections |
| [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | Milestones and acceptance criteria |
| [docs/REQUIREMENTS_TRACEABILITY.md](docs/REQUIREMENTS_TRACEABILITY.md) | Requirement → design → test mapping |
| [docs/M3_MCP_SERVER.md](docs/M3_MCP_SERVER.md) | MCP guide: transport, auth, tools, errors, security, clients, tests |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Local setup, commands, testing |
| [docs/M5_FRONTEND.md](docs/M5_FRONTEND.md) | Web app: pages, streaming, approval UI, tracking, browser tests, bundle, limitations |
| [docs/M7_BONUS.md](docs/M7_BONUS.md) | M7A/M7B: provider chain and Groq verification, manual browsing, voice, Hinglish, suggestions, release hardening, newer evaluation samples |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Free staging on Render + Neon: settings, owner steps, verification, final deploy and rollback |
| [docs/FINAL_RELEASE_REPORT.md](docs/FINAL_RELEASE_REPORT.md) | Final release: findings, fixes, test results, compliance, acceptance checklist |
| [docs/audits/](docs/audits/) | A1 repository audit, A2 security audit, A3 competition compliance matrix |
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

**Final release (reported separately; the table above is unchanged).** A targeted real-model regression of 13 checks on the highest-risk changes passed 13/13 locally on 2026-12-26 with Gemini 3.5/3.1 Flash-Lite. It is not an official-intent run, and the 40 intents were not rerun. See [docs/FINAL_RELEASE_REPORT.md](docs/FINAL_RELEASE_REPORT.md).

Reproduce: `EVAL_BASE=http://127.0.0.1:3000 pnpm eval:official`. This needs the dataset in `data/` and a Gemini key, and the requests are paced for the free tier.

## Known limitations

- **Simulated delivery.** Orders, payment-free checkout and the delivery lifecycle are simulated. No real restaurant or courier is involved.
- **Free hosting.** Render Free sleeps after 15 idle minutes (cold start measured at 17.8 s, up to about a minute). There is no uptime guarantee. Neon Free allows 100 CU-hours a month.
- **AI capacity is shared and free-tier.** Gemini allows about 500 requests a day for each of the two models, and the Groq fallback 100 requests and 200K tokens a day. That is roughly 400–500 Genie turns a day across all users. When it is used up, Genie says so at once. Manual browsing, the cart, checkout, tracking and MCP all keep working.
- **Groq fallback.** `openai/gpt-oss-120b` is slower under its 8K tokens/min limit (about one ordering turn a minute). It sometimes answers Hinglish in English.
- **Provider latency and timeouts.** Free-tier models can be slow. In production, a Gemini 3.1 Flash-Lite turn with one tool call ran for 49 s and ended with the timeout message, because the turn limit is 45 s by default. Neither availability nor response time is guaranteed.
- **Results vary.** Real-model results vary between runs (Hinglish 10–12 of 12 across runs). Only the 10-intent subset was rerun after M6; the 40-intent table is the M6 result for its commit.
- **Data limits.** The catalogue does not record fish, sesame or mustard, so dishes cannot be confirmed free of them and Genie refuses those orders. There are no meal-time tags; time-of-day picks use Twiggy's own cuisine mapping.
- **Voice.**
  - Uses the browser's Web Speech API. Chrome and Edge send audio to their vendor's speech service, and Firefox has no recognition.
  - Physically tested only in Chrome, by the owner (docs/M7_BONUS.md §B).
  - A dictated "yes" never approves; the on-screen button does. This rests on a mark set by the browser: it protects honest users, not against a modified client.
- **Model wording is checked, not perfect.**
  - Genie holds its reply back one sentence. A sentence claiming a dish lacks an allergen is shown only if the catalogue backs it; otherwise it is replaced before it reaches the screen or speech. The check is pattern-based (English, Hinglish, Hindi), so other phrasings can pass. The dish cards are the authoritative allergen display, and catalogue records are not a real-world guarantee.
  - After a cart change, an over-limit note compares the subtotal with the stated limit.
  - Spice claims in swaps ("less spicy") are the model's, not enforced.
- **Restrictions said in chat.** They apply to that Genie conversation. Other channels apply them only after the user saves them to the profile, which Genie offers and never does silently. Detection is pattern-based.
- **MCP clients.** Tested: the official TypeScript SDK client (both protocol eras), MCP Inspector CLI and Genie. Clients that only support OAuth cannot connect.
- **Restarts.** A restart clears in-memory rate-limit windows and any open checkout preview; the user requests the preview again. Conversations and carts persist.
- **No accessibility audit.** No formal accessibility audit has been done.

## Licence

All rights reserved for now (competition submission). The Twiggy dataset belongs to its owners and is not redistributed here.
