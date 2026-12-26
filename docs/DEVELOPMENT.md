# Development Guide

## Toolchain

| Tool | Version | Source of truth |
|---|---|---|
| Node.js | 24.24.0 | `.node-version`, `.nvmrc`, `package.json#engines` (`>=24.22.1 <25`) |
| pnpm | 10.34.10 | `package.json#packageManager` (activated by corepack) |
| PostgreSQL | 16 (optional for M0) | CI service container; local cluster or any Postgres 16 |

**Using nvm**, which keeps your system default untouched:

```bash
nvm install            # reads .nvmrc
nvm use
corepack enable pnpm   # installs the pnpm shim for this Node version only
pnpm install --frozen-lockfile
```

## Commands

| Command | Purpose |
|---|---|
| `pnpm dev` | API (tsx watch, loads `.env` if present) and Vite dev server, in parallel. The UI at :5173 proxies `/api`, `/mcp`, `/healthz` and `/readyz` to :3000. |
| `pnpm dev:server` / `pnpm dev:web` | Each half separately |
| `pnpm typecheck` | `tsc` strict, for server/scripts/tests and for the web app |
| `pnpm lint` | ESLint with type-aware rules, zero warnings allowed |
| `pnpm format` / `pnpm format:check` | Prettier (code and config; Markdown is excluded) |
| `pnpm test` | Unit tests (no network, no database) |
| `pnpm test:integration` | Integration tests. They need `TEST_DATABASE_URL`; without it they are skipped. |
| `pnpm build` | Server to `dist/server`, web to `dist/web` |
| `pnpm start` | Production mode: `node dist/server/main.js` with `NODE_ENV=production` |
| `pnpm check` | Typecheck, lint, format check, unit tests and build (run before pushing) |
| `pnpm dataset:fetch` / `pnpm dataset:verify` | See [DATASET.md](DATASET.md) |

## Local PostgreSQL

You can use any PostgreSQL 16. Two options that need no paid services:

**Docker** (if Docker is available in your shell):

```bash
docker run --rm -d --name twiggy-pg -e POSTGRES_USER=twiggy -e POSTGRES_PASSWORD=twiggy \
  -e POSTGRES_DB=twiggy -p 5432:5432 postgres:16
```

**A throwaway cluster** from locally installed PostgreSQL 16 binaries (Debian/Ubuntu path shown):

```bash
PGBIN=/usr/lib/postgresql/16/bin
$PGBIN/initdb -D .tmp/pg -U twiggy --auth=trust
$PGBIN/pg_ctl -D .tmp/pg -o "-p 55432 -k /tmp -c listen_addresses=127.0.0.1" -l .tmp/pg.log start
createdb -h 127.0.0.1 -p 55432 -U twiggy twiggy
```

Then set this in `.env`:

```
DATABASE_URL=postgres://twiggy@127.0.0.1:55432/twiggy
```

To run the integration tests against it:

```bash
TEST_DATABASE_URL=postgres://twiggy@127.0.0.1:55432/twiggy pnpm test:integration
```

`.tmp/` is git-ignored.

## Conventions

- **Strict TypeScript** (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), ESM with `.js` import specifiers on the server.
- **Domain logic** (from M1) lives outside `http/` routes and outside the Genie orchestration. Routes and MCP tools are thin adapters.
- **Logging:** use the injected `Logger`, never `console`. Never log request bodies, headers, tokens or confirmation ids. The logger redacts known secret patterns as a backstop, not as a licence.
- **Configuration:** add an environment variable to `src/server/config.ts` (validated) and `.env.example` in the same change.
- **Honesty:** don't add placeholder endpoints that pretend to succeed. Unimplemented routes return 404.

## Database workflow (M1)

```bash
export DATABASE_URL=postgres://tgtest@127.0.0.1:55432/twiggy_dev   # any PostgreSQL 16 database
pnpm dataset:fetch          # once: download and checksum-verify the dataset (git-ignored)
pnpm db:migrate             # apply pending migrations (forward only, advisory-locked)
pnpm db:status              # applied/pending; exit 1 if anything is pending
pnpm db:seed                # verify + validate + ingest the catalogue; safe to repeat
pnpm db:seed:dry-run        # verify + validate only
TEST_DATABASE_URL=postgres://tgtest@127.0.0.1:55432/twiggy_test pnpm test:integration
```

- **Changing the schema:**
  1. Edit `src/server/db/schema.ts`.
  2. Run `pnpm db:generate` and commit the new file in `drizzle/`.
  3. Triggers and functions go in a custom migration (`pnpm exec drizzle-kit generate --custom --name <name>`).
- **Never edit a migration that has been released.** CI fails if the schema and the migrations disagree.
- Integration tests reset their database. The helper refuses any database whose name doesn't end in `_test` or `_ci`.

## Commerce API and smoke test (M2)

```bash
pnpm build
DATABASE_URL=… PORT=3000 PUBLIC_URL=http://127.0.0.1:3000 SIM_TIME_SCALE=0.01 pnpm start
BASE_URL=http://127.0.0.1:3000 pnpm smoke:backend   # real HTTP; not an official evaluation
```

| Variable | Default | Meaning |
|---|---|---|
| `TRUST_PROXY` | `false` | Use the rightmost `X-Forwarded-For` hop as the client IP (set `true` on Render) |
| `SIM_TIME_SCALE` | `0.1` | Lifecycle speed factor (0 < s ≤ 1) |
| `CONFIRMATION_TTL_SECONDS` | `600` | Confirmation-id lifetime (60–3600) |
| `PUBLIC_URL` | — | Its origin is the only accepted `Origin` for cookie-authenticated writes |

**Getting a test token:**

```bash
curl -s -X POST http://127.0.0.1:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Use it as `Authorization: Bearer <token>` for `/api/*` and `/mcp`. The design and every endpoint are described in `docs/M2_COMMERCE_AND_CHECKOUT.md`.

## MCP server and smoke test (M3)

```bash
BASE_URL=http://127.0.0.1:3000 pnpm smoke:mcp                        # legacy initialize
BASE_URL=http://127.0.0.1:3000 MCP_NEGOTIATION=auto pnpm smoke:mcp   # modern 2026-07-28
pnpm scan:secrets                                                    # secretlint, recommended rules
```

| Variable | Default | Meaning |
|---|---|---|
| `MCP_ALLOWED_ORIGINS` | empty | Extra browser origins allowed to call `/mcp` (comma-separated, e.g. a local Inspector UI). `PUBLIC_URL`'s origin is always allowed; requests without `Origin` are allowed but still need a token |
| `MCP_TIMEOUT_MS` | `30000` | Upper bound for one `/mcp` request (1000–120000) |

The scrypt cost (N=2^17) makes each password test take about a second; the password test group has a 60 s timeout. The transport, auth, tools, errors, security review, client setup and test inventory are in `docs/M3_MCP_SERVER.md`.

## Genie agent (M4)

```bash
echo 'GOOGLE_GENERATIVE_AI_API_KEY=<personal AI Studio key>' >> .env   # git-ignored
pnpm dev
pnpm genie:chat                                      # CLI against GENIE_BASE (default http://127.0.0.1:3000)
GENIE_BASE=http://127.0.0.1:3000 pnpm genie:eval     # 10 real-LLM scenarios, max 30 turns
BASE_URL=http://127.0.0.1:3000 pnpm smoke:genie      # no LLM needed
```

| Variable | Default | Meaning |
|---|---|---|
| `GOOGLE_GENERATIVE_AI_API_KEY` | unset | Gemini key (primary provider). Read only by `@ai-sdk/google`; never logged |
| `GROQ_API_KEY` | unset | Groq key (fallback; also set `GENIE_MODEL`) |
| `GENIE_PROVIDER` | auto | `google`, `groq` or `none`; auto picks the first key present |
| `GENIE_MODEL` | `gemini-3.5-flash-lite` (google) | Model id (verified live, M4.1) |
| `GENIE_FALLBACK_MODEL` | unset | Same-provider model tried once when the primary returns 429/503 before any text or tool call |
| `GENIE_MCP_URL` | `http://127.0.0.1:$PORT/mcp` | MCP endpoint Genie connects to |
| `GENIE_MAX_STEPS` / `GENIE_MAX_OUTPUT_TOKENS` / `GENIE_TURN_TIMEOUT_MS` | 8 / 1024 / 45000 | Per-turn bounds |
| `GENIE_MAX_CONCURRENT_TURNS` | 8 | Model turns running at once in the process; beyond it a recoverable "busy" reply (A1-09) |
| `GENIE_TURNS_PER_HOUR` | 60 | Per-user turn rate limit |
| `GENIE_RETENTION_DAYS` | 30 | Conversation retention |
| `AUTH_HASH_CONCURRENCY` | 2 | Concurrent scrypt derivations (≈128 MiB each); 1 on 512 MB hosts |

Genie tests use a scripted `MockLanguageModelV4` (`tests/helpers/mock-llm.ts`) against the real `/mcp` and PostgreSQL; they never call a provider. Real-model runs are only `pnpm genie:eval` and `pnpm genie:chat`.

## Web app and browser tests (M5)

`pnpm dev` serves the app through Vite with an API proxy. `pnpm build && pnpm start` serves the production build from one process.

```bash
# Browser tests: production build + deterministic test model + a migrated, seeded database
pnpm build
E2E_DATABASE_URL=postgres://…/twiggy_e2e pnpm test:e2e
SCREENSHOT_DIR=/private/dir E2E_DATABASE_URL=… pnpm test:e2e screenshots   # real screenshots, not committed

# Real-model browser flow against a server running with a real key (not in CI)
NODE_ENV=production PORT=3950 DATABASE_URL=… node --env-file=.env dist/server/main.js
LIVE_BASE_URL=http://127.0.0.1:3950 pnpm test:e2e:live
```

`scripts/e2e/server.ts` starts the production server code (`src/server/start.ts`) with the rule-based model in `scripts/e2e/model.ts`. It allows 500 registrations per IP per hour for the test run only; the production default stays 20. First run `pnpm exec playwright install chromium`.
