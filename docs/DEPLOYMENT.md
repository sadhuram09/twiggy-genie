# Deployment Guide

> **Final release (2026-12-26): commit `b85dbb5` deployed by the owner and accepted. Application code is frozen.**
> - The production checks passed: `/healthz` reports `b85dbb5`, and `/readyz` is ready (database 2 ms, catalogue ready).
> - Production acceptance results are below and in `docs/FINAL_RELEASE_REPORT.md` §8.
> - Rollback target: `422b698`.

### Final production acceptance (2026-12-26, commit `b85dbb5`, synthetic users only)

| Check | Result |
|---|---|
| `/healthz`, `/readyz` | 200. `commit: b85dbb5`. Ready; uptime continuous through all checks. |
| `pnpm smoke:mcp`, legacy and `auto` eras | pass, 23/23 each |
| `pnpm smoke:backend` | PASS 11/11, including the lifecycle to DELIVERED, cross-user isolation and the idempotent replay. The first attempt stopped at step 9 with a client-side `fetch failed` while polling; the server did not restart (uptime kept rising, same commit), and the rerun passed. |
| `pnpm smoke:genie` | pass, 7/7 (one real-model message) |
| Targeted safety regression | 8/8 (3 model turns). Review order → typed "yes" places exactly one order. "is my order confirmed?" places nothing, and the old preview is then refused (409). "yes ਨਹੀਂ" places nothing. A dictated "yes" places nothing and shows the preview again. A stale budget approval from another conversation is asked again, with nothing ordered. A chat-stated peanut allergy is offered for saving, and the profile changes only on approval; then REST refuses a peanut dish (422 `ALLERGEN_CONFLICT`). |

> **Status (M7B closed, 2026-12-26): commit `422b698` deployed.** `/healthz` reports `422b698` and `/readyz` is ready. The owner's targeted physical retests in Chrome passed (docs/M7_BONUS.md §B).
>
> **Earlier status (M7B, 2026-12-26):** commit `cccd78c` deployed and verified remotely. Since 2026-12-26 the server connects as the least-privilege `twiggy_app` role, and the build migrates and seeds as the owner** (results below).
>
> **Earlier status (M7B, 2026-12-25):** commit `b5520e5` deployed and verified remotely.
>
> **Earlier status (M5.1, 2026-12-24): deployed and verified remotely.** The app is live at https://twiggy-genie-knj8.onrender.com (Render Free, Singapore) with Neon Free PostgreSQL 18 (Singapore). Uptime is **not guaranteed**: the free tiers sleep, have monthly quotas and offer no SLA (see below).

### M7B post-switch verification (2026-12-26, production commit `cccd78c`, runtime role `twiggy_app`)

The owner switched the Render credentials, then used *Save, rebuild, and deploy*. All checks ran against the public URL, or as read-only SQL queries made as the owner (`default_transaction_read_only=on`). Only synthetic accounts were used.

| Check | Result |
|---|---|
| `/healthz`, `/readyz` | 200. `commit: cccd78c`. Database ok (2 ms), catalogue ready. Uptime was continuous throughout the checks below (457 s when last read), with no restarts. |
| Runtime role | `pg_stat_activity`: every application connection (`postgres.js`, 2 to 3 idle) is `twiggy_app`, and no application connection uses `neondb_owner`. |
| `twiggy_app` privileges | Not superuser, no CREATEDB, no CREATEROLE, no BYPASSRLS, no INHERIT, member of no role. Has SELECT, INSERT, UPDATE and DELETE on all 18 tables, and no TRUNCATE, REFERENCES or TRIGGER. Has USAGE on the 4 sequences. As `twiggy_app`, creating a table, truncating `orders` and creating a role were each refused. |
| Credential separation | `twiggy_app` has no access to the `drizzle` schema, where the migration journal lives, and cannot create in the database. The rebuild's `db:migrate` succeeded, so it must have used `MIGRATION_DATABASE_URL` (the owner). The seed then recorded catalogue import #12 (05:53 UTC). All 19 tables, including the migration journal, are still owned by `neondb_owner`. |
| Migrations | 7 of 7 applied. |
| Catalogue | 120 restaurants and 3000 dishes, none orphaned. The latest import's `dataset_sha256` equals the pinned zip hash in `scripts/dataset/manifest.json`, and the seed reported 3120 rows unchanged. |
| Model chain (authenticated, synthetic evaluation token) | `GET /api/genie/status` lists `google:gemini-3.5-flash-lite` → `google:gemini-3.1-flash-lite` → `groq:openai/gpt-oss-120b`, with `skipped: []`. Without a token the endpoint returns 401. |
| `pnpm smoke:mcp` | pass, 23 steps (legacy era): includes a refused bogus confirmation, an idempotent replay, and another user blocked from the order. |
| `pnpm smoke:genie` | pass, 7 steps (real model). |
| `pnpm smoke:backend` | PASS, 11 steps: preview → place → tracking through PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY and DELIVERED. Another user gets 404 for the order and cannot use the confirmation, and the idempotent replay is verified. |
| `tests/e2e-live/production-m7.spec.ts` | 2 passed (4.3 min). (1) The manual path from browse through reviewed checkout to tracking until **Delivered**, then the history and time-of-day picks and settings persistence. (2) Hinglish ordering with the real model: "haan, lekin agar sasta ho tabhi" placed nothing, and only the on-screen confirmation placed the order. |
| Permission errors | None surfaced: every flow above, including token issue, carts, orders, status events, Genie messages and tool audit, completed under `twiggy_app`. Render's log was not available to this check; the owner can search it for `permission denied` (see step 3 below). |

### M7B release verification (2026-12-25, production commit `b5520e5`)

| Check | Result |
|---|---|
| `/healthz`, `/readyz` | 200. `commit: b5520e5`. Database ok, catalogue ready. |
| `pnpm smoke:mcp` (legacy era) | pass, 23 steps |
| `tests/e2e-live/production-m7.spec.ts`, manual path (no model) | Passed in 3.6 min on a fresh guest account (veg, peanut allergy). Steps: manual browse (≤ ₹300, sorted by price, no peanut) → add → *Review order* → on-screen confirm → live tracking until **Delivered**. Then the order-history pick with its reason ("You ordered this once before …"), the time-of-day slot matching the IST hour, and the settings toggle persisting across a reload, with suggestions then off. |
| `tests/e2e-live/production-m7.spec.ts`, real model | Passed in 29.8 s. Hinglish request "300 ke andar paneer…" → dishes ≤ ₹300 → preview. "haan, lekin agar sasta ho tabhi" placed **nothing** (no orders via the API). Only the on-screen confirmation placed the order. |
| Model chain | `GET /api/genie/status` reports `models` from the M7B hardening commit on. Before that, the chain shows only in the startup log line `genie model chain`. |

### Remote verification (2026-12-24, against the public HTTPS URL)

| Check | Result |
|---|---|
| `/`, `/healthz`, `/readyz` | 200. Readiness reports database ok and catalogue ready. Security headers present (CSP, HSTS, nosniff, no-referrer, frame-ancestors none). |
| `pnpm smoke:backend` | PASS, 11 steps. Includes the full simulated lifecycle at production speed (PLACED → DELIVERED), cross-user isolation and idempotent replay. |
| `pnpm smoke:mcp`, legacy and 2026-07-28 eras | pass, 23 steps each. Covers all 8 tools, missing or invalid confirmation, replay, cross-user isolation, cancellation, budget and ₹2,000 approvals (independent), allergen, diet and closed-restaurant rejection, the hard spending limit, and a stale confirmation after a cart change. |
| MCP Inspector 2.20.0 CLI | 8 tools with input and output schemas. Verified: search, a peanut dish rejected (`ALLERGEN_CONFLICT`, not retryable), SDK argument validation, add → preview → place → track, a malformed and an unknown confirmation id, cancel, and cancelling again is idempotent. |
| Confirmation expiry | A preview, then `place_order` 671 s later by server time: `CONFIRMATION_EXPIRED`, and no order was created (`track_order`: no orders). |
| Bearer and Origin | No token: 401 with `WWW-Authenticate: Bearer`. Invalid token: 401. Valid token with a foreign `Origin`: 403. |
| `POST /api/eval/token` | 201 `{token}`. Invalid city or non-JSON body: 400 `VALIDATION_ERROR`. |
| Real-Gemini browser flow (`pnpm test:e2e:live`) | Passed in 47.5 s: streaming, MCP trace, dish cards, cart quantity 2, preview, confirmation, order, live tracking. Dish names and prices in the model's reply matched the catalogue. |
| Exposure | Paths such as `.env`, `.git/config`, the dataset files and source files all return the SPA shell (byte-identical to `/`), never the file. No debug routes. The JS, CSS and source map contain no keys, database host or password; the map lists only `src/web` files, which are public in the repository. |
| Latency | Cold start after more than 15 minutes idle: 17.8 s for the first request. Warm: 0.17–0.43 s for `/healthz`, `/readyz` and `/`; 0.22 s for an eval token. |

## Final release deployment (owner, manual)

1. In the Render dashboard, open the service, choose **Manual Deploy → Deploy a specific commit**, and enter the release-candidate commit from `docs/FINAL_RELEASE_REPORT.md`.
   - The build runs `db:migrate` (7 of 7 already applied, so it is a no-op) and the idempotent seed, both as `MIGRATION_DATABASE_URL`.
   - The runtime stays on `twiggy_app`.
   - No environment variable must change.
2. Check that `GET /healthz` reports the new commit and that `GET /readyz` returns 200.
3. Run the smoke tests against the public URL. Only synthetic users are created.

   ```bash
   BASE_URL=https://twiggy-genie-knj8.onrender.com pnpm smoke:mcp
   BASE_URL=https://twiggy-genie-knj8.onrender.com MCP_NEGOTIATION=auto pnpm smoke:mcp
   BASE_URL=https://twiggy-genie-knj8.onrender.com LIFECYCLE_TIMEOUT_S=480 pnpm smoke:backend
   BASE_URL=https://twiggy-genie-knj8.onrender.com pnpm smoke:genie   # one real-model message
   ```
4. Do the manual acceptance checklist in `docs/FINAL_RELEASE_REPORT.md`.
5. **Rollback:** use **Manual Deploy → Deploy a specific commit** with `422b698`.
   - There was no schema change, so the database needs nothing.
   - Conversations saved by the new version stay readable by `422b698`: the new state fields are optional, and unknown ones are ignored when parsed.
   - A pending **Save to your profile** card left open at rollback time fails to parse in `422b698` and that conversation's state resets. Carts, orders and profiles are unaffected.
   - After a rollback, restrictions said only in chat are no longer applied in those conversations, because `422b698` has no such field. Restrictions saved to profiles stay enforced everywhere.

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
| `GROQ_API_KEY` | **Secret** (optional). Personal Groq key, free plan, no billing. |
| `GENIE_FALLBACKS` | `groq:openai/gpt-oss-120b`: last-resort fallback after both Gemini models, verified in M7B (docs/M7_BONUS.md). An entry whose key is missing is skipped and listed in `GET /api/genie/status`. |
| `MIGRATION_DATABASE_URL` | **Secret** (optional). Owner connection string for the build's `db:migrate` and `db:seed`. Set it only when `DATABASE_URL` uses the least-privilege role below. **Production (since 2026-12-26):** `MIGRATION_DATABASE_URL` holds the `neondb_owner` URL and `DATABASE_URL` the `twiggy_app` URL, both direct (non-pooled) connections. |
| `TRUST_PROXY` | `true`. Rate limits key on the client address. `CLIENT_IP_HEADER` (for example `cf-connecting-ip`) is set only after the `proxy headers` startup log line shows that the edge header is present **and** the edge refuses or overwrites a client-sent value (verified; see below). |
| `AUTH_HASH_CONCURRENCY` | `1`, for the 512 MB instance |
| `ACCOUNTS_PER_DAY` | Default 5000: new accounts per day in total, across eval tokens and registrations. Bounds storage abuse. |
| `LOG_LEVEL`, `COREPACK_ENABLE_DOWNLOAD_PROMPT` | `info`, `0` |

Optional: `MCP_ALLOWED_ORIGINS`, `MCP_TIMEOUT_MS`, and the `GENIE_*` limits in `docs/DEVELOPMENT.md`.

## Least-privilege runtime role (M7B; applied in production on 2026-12-26)

Without this role, the app connects as `neondb_owner`. That role owns every table and has CREATEROLE, CREATEDB and BYPASSRLS. The running server only reads and writes rows, so it can use a role that cannot change the schema:

1. **Create the role with SQL, not in the Neon Console.** Console roles join `neon_superuser`. Run this from a terminal of your own; nothing is printed:
   ```sh
   APP_PASSWORD=$(openssl rand -base64 33 | tr -d '/+=' | cut -c1-40)
   psql "$OWNER_URL" -v ON_ERROR_STOP=1 -v app_password="$APP_PASSWORD" -f scripts/db/app-role.sql
   ```
   Re-running the script is safe.
2. **Update Render.** Set `MIGRATION_DATABASE_URL` to the current owner URL. Set `DATABASE_URL` to the same URL with user `twiggy_app` and the new password, keeping the host, database and `sslmode`.
3. **Deploy and verify.** Use *Save, rebuild, and deploy*, so the build proves that migrations run as the owner. Then:
   - check `/readyz`
   - run the smoke tests and one browser order
   - confirm the connected role with a read-only owner query:
     ```sql
     select usename, count(*) from pg_stat_activity
     where datname = current_database() and backend_type = 'client backend'
     group by 1;
     ```
   - search the Render log for `permission denied`
4. **Rollback.** Set `DATABASE_URL` back to the value of `MIGRATION_DATABASE_URL` (the owner URL), then *Save and deploy*. Leaving the unused `twiggy_app` role in place is harmless. To drop it, run as the owner: `revoke all on all tables in schema public from twiggy_app; revoke all on all sequences in schema public from twiggy_app; alter default privileges in schema public revoke all on tables from twiggy_app; alter default privileges in schema public revoke all on sequences from twiggy_app; revoke usage on schema public from twiggy_app; revoke connect on database neondb from twiggy_app; drop role twiggy_app;`
5. **Password rotation.** Re-running the script does **not** change the password of an existing role. Instead, generate a new `APP_PASSWORD` as in step 1, then run:
   ```sh
   echo "ALTER ROLE twiggy_app PASSWORD :'app_password';" | psql "$OWNER_URL" -v ON_ERROR_STOP=1 -v app_password="$APP_PASSWORD"
   ```
   Then update `DATABASE_URL` on Render and deploy. The old password stops working at once, so a running instance fails until it is redeployed.

Applied to production on 2026-12-26 (see the post-switch verification at the top). Before that, it was verified locally (2026-12-25), and then on 2026-12-25 with the production build running locally against the production database as `twiggy_app` (MCP 23/23, Genie 7/7, backend 11/11). The local verification, with the production build running as `twiggy_app`:
- `smoke:backend` 11/11, `smoke:mcp` 23/23 and `smoke:genie` 7/7, with no permission errors
- `CREATE TABLE` and `DROP TABLE orders` are refused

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

## Client address for rate limits (verified 2026-12-25)

Production probe (commit 6710171, temporary endpoint since removed; classes only, no addresses):
- **Plain request.** `X-Forwarded-For` has 3 hops: client (public), edge (public), then a Render-internal proxy (private). `CF-Connecting-IP` and `True-Client-IP` both equal the client hop.
- **Without `CLIENT_IP_HEADER`, rate limits were keyed on the rightmost hop.** That is a private Render proxy, so per-IP limits behaved as shared limits.
- **A client-sent `CF-Connecting-IP`** (any value) is rejected by Cloudflare at the edge with HTTP 403 (error 1000). It never reaches the app, so the header cannot be spoofed through the public URL.
- **A client-sent `True-Client-IP`** was overwritten with the real client address.
- **A client-sent `X-Real-IP`** was stripped.
- **A client-sent `X-Forwarded-For`** was kept and appended to, so its left part is spoofable. The app never uses the left part.

**Decision:** set `CLIENT_IP_HEADER=cf-connecting-ip` (with `TRUST_PROXY=true`). If the header is missing, the app falls back to the rightmost hop, a shared but unspoofable key. The global limits stay as backstops: eval tokens per minute, accounts per day, and the per-user and per-token limits.

**Verification after setting it:** the first `proxy headers` log lines after startup should show `key_source: "header"` and `key_class: "public"`. They contain counts and classes only, never addresses.

`/healthz` reports the deployed commit (short `RENDER_GIT_COMMIT`).
