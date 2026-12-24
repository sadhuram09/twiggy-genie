# Deployment Guide

> **Status:** not deployed. This repository provisions nothing by itself. `render.yaml` is a reference Blueprint that a human must apply. The paid plans named below have **not** been purchased.

## Target topology (decision D07)

| Component | Plan |
|---|---|
| App host | One Render **web service** (Node). It serves the SPA, REST API and (later) `/mcp` and Genie from one process. |
| Database | One **PostgreSQL 16** database, Render Postgres in the same region (or the documented fallback, Neon). |
| Workers | None: no workers, queues, Redis or cron. The order lifecycle is derived from stored timestamps. |

**Always-on requirement:** the deployment must answer hidden tests and stay reachable until **2027-01-31**.
- Render's free web services spin down when idle, and free Render Postgres expires after 30 days. So judging needs the Starter web service and a paid database (about $7 + $6 per month at R02 prices).
- **This purchase needs explicit owner approval.**

## Build and start

| Setting | Value |
|---|---|
| Build command | `corepack enable pnpm && pnpm install --frozen-lockfile && pnpm build` |
| Start command | `NODE_ENV=production node --enable-source-maps dist/server/main.js` |
| Health check path | `/healthz` (liveness; never touches the database) |
| Node version | Taken from `.node-version` (24.24.0) |

**Don't set `NODE_ENV=production` as a service environment variable.** It would make the build skip devDependencies (TypeScript, Vite). The start command sets it instead.

`/readyz` is the dependency readiness probe: 200 only when PostgreSQL answers `SELECT 1`. Use it for uptime monitoring and post-deploy smoke checks.

## Environment variables

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | Yes, for readiness | `postgres://…` connection string from the database's internal URL. Mark it as a secret (`sync: false`). |
| `PUBLIC_URL` | Recommended | `https://<service>.onrender.com`. Used for Origin checks from M2. |
| `MCP_ALLOWED_ORIGINS` | No | Extra browser origins for `/mcp` (comma-separated). Non-browser MCP clients send no `Origin` and are unaffected. |
| `MCP_TIMEOUT_MS` | No | Per-request bound for `/mcp`, default 30000 |
| `TRUST_PROXY` | On Render | `true` (one proxy hop) |
| `AUTH_HASH_CONCURRENCY` | No | `1` on a 512 MB instance (default 2) |
| `GOOGLE_GENERATIVE_AI_API_KEY` | For Genie | Secret. Without it Genie reports "not configured"; MCP is unaffected |
| `GENIE_*` | No | See `docs/DEVELOPMENT.md` (Genie section) |
| `LOG_LEVEL` | No | `info` by default |
| `PORT` | No | Render injects it; the app reads it |
| `HOST` | No | Defaults to `0.0.0.0` in production |
| `COREPACK_ENABLE_DOWNLOAD_PROMPT` | Build | `0`, so corepack doesn't prompt |

Future variables are listed in `.env.example`: session secret, eval-token switch, LLM provider and key. **The LLM key must be an application API key from the provider's console. A Claude Code subscription or login isn't an API credential** (D35).

## What the owner must do (one time, when approved)

1. Create the PostgreSQL 16 database in a region close to Indian users, if offered.
2. Create the web service from this repository (or apply `render.yaml`) with the build and start commands above.
3. Set `DATABASE_URL` (internal URL) and `PUBLIC_URL` as environment secrets.
4. Deploy, then verify:
   - `curl -fsS https://<service>/healthz`
   - `curl -s https://<service>/readyz`, which must show `"database":{"status":"ok"}`

`autoDeploy` is off in `render.yaml`. Enable deploys from `main` only after CI is green, or use a deploy hook from CI.

## Database migrations (from M1)

Migrations are drizzle-kit SQL files committed under the repository. They are applied by `pnpm db:migrate` (a release/build step; the server does not migrate on start), guarded by a PostgreSQL advisory lock, so concurrent runners can't race. Rollback: deploy the previous commit. Migrations are written to be additive during the judging window.

## Dataset ingestion (from M1)

1. `pnpm dataset:fetch` downloads the official archive and verifies every SHA-256. It refuses to overwrite a modified file.
2. `pnpm db:seed` (M1) loads restaurants and dishes in one transaction and asserts the counts (120 / 3,000). It is idempotent.

On Render this will run as part of the release steps, documented when M1 lands.

## Free staging (M4 plan; not yet deployed)

The owner authorised free staging only (no paid plan, no card). Steps, caveats and verification are in `docs/M4_GENIE_AGENT.md` §17: Neon free PostgreSQL plus a Render **Free** web service whose build command also runs `pnpm dataset:fetch && pnpm db:migrate && pnpm db:seed`. Render free instances sleep when idle, so availability for hidden tests is **not claimed** until observed.

## Fallbacks (R02 research)

| Component | Fallback |
|---|---|
| Host | Railway Hobby, with the same build and start commands |
| Database | Neon Free; mind its compute-hour limits. `/healthz` deliberately doesn't touch the database, so health checks don't keep it awake. |
