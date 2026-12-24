# Deployment Guide

> **Status (M5): not deployed.** Creating the hosting accounts requires the owner's personal Render and Neon sign-in, which this environment does not have. Everything else is prepared: `render.yaml` (free plan), the build/migrate/seed chain and the verification checklist below. Availability through 2027-01-31 is **not claimed** until it has been deployed and observed.

## Topology (free staging, owner-approved: no paid plans, no card)

| Component | Service |
|---|---|
| App | One Render **Free** web service. It serves the SPA, REST API, `/mcp` and Genie from one Node process. |
| Database | One **Neon Free** PostgreSQL project, in a region near the Render service, e.g. AWS Singapore for both. |
| Workers | None. The order lifecycle is derived from stored timestamps. |

### Free-tier terms checked on 2026-12-24 (re-check before relying on them)

| | Limit | Effect on Twiggy Genie |
|---|---|---|
| Render Free web service | 750 instance-hours a month per workspace, enough for one service. Sleeps after 15 minutes without inbound traffic; the first request then waits about 30–60 s. | A judge's first request after idle is slow. Nothing is lost: all state is in PostgreSQL. |
| Neon Free | 100 CU-hours a month per project. Compute scales to zero after 5 minutes idle. 1 GB storage. | The catalogue plus demo users use far less than 1 GB. The server's timers query the database only while Render is awake. |

**Do not add a keep-alive pinger.** It would keep both services awake around the clock: about 744 h × 0.25 CU ≈ 186 CU-hours. That exceeds Neon's 100, and Neon suspends the project until the next month. `/healthz` never touches the database.

Render's free web services have no pre-deploy command. So the build runs the migrations and the idempotent catalogue seed, and `DATABASE_URL` is available at build time.

## Settings (`render.yaml`)

| Setting | Value |
|---|---|
| Build command | `corepack enable pnpm && pnpm install --frozen-lockfile && pnpm dataset:fetch && pnpm build && pnpm db:migrate && pnpm db:seed` |
| Start command | `NODE_ENV=production node --enable-source-maps dist/server/main.js` |
| Health check | `/healthz` is liveness. `/readyz` is database plus catalogue readiness. |
| Node | `NODE_VERSION=24.24.0` |

Don't set `NODE_ENV=production` as an environment variable. The build would then skip devDependencies (TypeScript, Vite).

| Variable | Value |
|---|---|
| `DATABASE_URL` | **Secret.** Neon's **direct** connection string, the one `neon env pull` writes as `DATABASE_URL_UNPOOLED`. Keep `sslmode=require`. For `*.neon.tech` hosts the app upgrades it to `verify-full`, so the certificate and hostname are checked; postgres.js treats plain `require` as encrypt-only. The app also removes the libpq-only `channel_binding` parameter. |
| `PUBLIC_URL` | Not needed on Render: it defaults to `RENDER_EXTERNAL_URL`, the service's real HTTPS origin. Set it only for a custom domain. |
| `GOOGLE_GENERATIVE_AI_API_KEY` | **Secret.** Free-tier Gemini API key. Without it Genie reports "not configured"; MCP and the shop still work. |
| `GENIE_MODEL` / `GENIE_FALLBACK_MODEL` | `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` (M4.1 findings) |
| `TRUST_PROXY` | `true`. Rate limits key on the client address. `CLIENT_IP_HEADER` (for example `cf-connecting-ip`) is set only after the `proxy headers` startup log line shows that the edge header is present. |
| `AUTH_HASH_CONCURRENCY` | `1`, for the 512 MB instance |
| `ACCOUNTS_PER_DAY` | Default 5000: new accounts per day in total, across eval tokens and registrations. Bounds storage abuse. |
| `LOG_LEVEL`, `COREPACK_ENABLE_DOWNLOAD_PROMPT` | `info`, `0` |

Optional: `MCP_ALLOWED_ORIGINS`, `MCP_TIMEOUT_MS`, and the `GENIE_*` limits in `docs/DEVELOPMENT.md`.

## Owner steps (about 15 minutes, personal accounts only)

1. **Neon.** Sign up with a personal account, Free plan, no card. Create the project in AWS Asia Pacific (Singapore). The deployed project runs PostgreSQL 18; CI tests on 18 and local development on 16, and a catalogue comparison of the migrated schemas shows no differences. Copy the **direct** connection string: turn *Connection pooling* off, so the host has no `-pooler`. The migration lock needs a session connection.
2. **Render.** Sign up with the personal GitHub account `sadhuram09`. Choose *New → Blueprint*, pick `sadhuram09/twiggy-genie` and apply `render.yaml`. Confirm the plan shows **Free**, and don't add a card.
3. **Secrets.** Enter `DATABASE_URL` and `GOOGLE_GENERATIVE_AI_API_KEY` when the Blueprint asks for them.
4. **Deploy.** Choose *Manual Deploy → Deploy latest commit* (`autoDeploy` is off). The build log must show the migrate summary and a seed summary with 120 restaurants and 3000 dishes.
5. **Verify** with `BASE=https://<service>.onrender.com`:
   ```sh
   curl -fsS $BASE/healthz
   curl -fsS $BASE/readyz            # "database":{"status":"ok"}, "catalog":{"status":"ready"}
   curl -fsS $BASE/ | grep -q 'id="root"'
   TOKEN=$(curl -fsS -X POST $BASE/api/eval/token -H 'content-type: application/json' \
     -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
   npx @modelcontextprotocol/inspector@2.20.0 --cli $BASE/mcp --transport http \
     --header "Authorization: Bearer $TOKEN" --method tools/list       # 8 tools
   BASE_URL=$BASE pnpm -s smoke:backend && BASE_URL=$BASE pnpm -s smoke:mcp
   LIVE_BASE_URL=$BASE pnpm test:e2e:live                              # real-Gemini browser flow
   ```
   Then check in a browser: HTTPS homepage, the guest quick start, a Genie chat, checkout with on-screen confirmation, and tracking.
6. **Watch it.** Re-check `/readyz` and the Neon CU-hour usage a few times before 2027-01-31.

## Migrations and data

- `pnpm db:migrate` applies the committed drizzle SQL under an advisory lock. Migrations are additive.
- `pnpm dataset:fetch` downloads the official archive and verifies every SHA-256. Nothing is committed.
- `pnpm db:seed` loads it in one transaction, checks 120 / 3000 / 6, and is safe to repeat.
- To roll back, redeploy the previous commit.

## Paid alternative (not authorised)

An always-on Render Starter instance with a paid database would remove cold starts (about $7 + $6 per month at R02 prices). It is **not** purchased and needs explicit owner approval.
