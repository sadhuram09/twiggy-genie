# Twiggy Genie

A food-ordering platform for the **India AI Open 2026** challenge. It has three parts:

1. **Twiggy Commerce API**: profiles, restaurant search, menus, carts, checkout and order tracking over the official Twiggy dataset (120 restaurants, 3,000 dishes, six Indian cities).
2. **Authenticated remote MCP server** (Streamable HTTP at `/mcp`) exposing eight ordering tools to any MCP client.
3. **Genie**, a conversational ordering agent that uses those same MCP tools. Diet, allergen, budget and explicit-confirmation guardrails are enforced in server code, not in prompts.

> **Project status: M2 (authentication, commerce API and transactional checkout).** The commerce backend is implemented and tested against real PostgreSQL. **Not implemented yet:** MCP tools (M3), Genie (M4), the food-app UI (M5) and the evaluation suite (M6). Delivery is **simulated**. This README does not claim any deployment, evaluation score or client compatibility that hasn't been demonstrated.

## What works today (M0 – M2)

| Capability | Status |
|---|---|
| Hono server: `GET /healthz` (liveness), `GET /readyz` (truthful DB readiness, 503 unless PostgreSQL answers) | Implemented, tested |
| React placeholder page served by the same process in production (shows live service status only) | Implemented, tested |
| JSON error envelope with request ids; security headers (CSP, nosniff, no-referrer) | Implemented, tested |
| Structured JSON logging with secret redaction (bearer tokens, `tg_` / `cnf_` ids, API keys, DSN passwords) | Implemented, tested |
| Graceful shutdown on SIGTERM/SIGINT | Implemented, smoke-tested |
| Hash-verified dataset download and extraction (`pnpm dataset:fetch`) | Implemented, tested |
| PostgreSQL schema (15 tables) with versioned Drizzle migrations; DB-level money, quantity, ownership, single-restaurant-cart and immutable-order-snapshot constraints | Implemented, tested on PostgreSQL 16 |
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
| CI: typecheck, lint, format, migration drift check, unit and PostgreSQL integration tests, double seed, build, smoke tests, dataset checksum | Configured |

## Planned (see `docs/IMPLEMENTATION_PLAN.md`)

| Milestone | Scope |
|---|---|
| M1 | ✅ Done: see [docs/M1_DATA_AND_SAFETY.md](docs/M1_DATA_AND_SAFETY.md) |
| M2 | ✅ Done (awaiting approval): see [docs/M2_COMMERCE_AND_CHECKOUT.md](docs/M2_COMMERCE_AND_CHECKOUT.md) |
| M3 | MCP server: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`; verified with MCP Inspector |
| M4 | Genie agent with a code-enforced consent gate and streaming tool trace |
| M5 | Food-app UI: chat, cards, cart, approval, live tracking |
| M6 | Evaluation suites (all 40 official intents, plus adversarial and reliability scenarios) |

## Getting a test token

```bash
curl -s -X POST https://<deployment>/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# → {"token":"tg_…"}  (a fresh, isolated user each call)
```

The token works as `Authorization: Bearer …` for the REST API now, and for `/mcp` from M3. No deployment URL is listed yet, because none has been verified.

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
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Local setup, commands, testing |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Render deployment, environment variables, migrations, ingestion |
| [research/](research/) | R01 dataset audit and R02 technical research (contracts, security, evaluation strategy) |

## Evaluation results

None yet. Results will be generated from committed run artifacts in M6. No numbers are reported before then.

## Licence

All rights reserved for now (competition submission). The Twiggy dataset belongs to its owners and is not redistributed here.
