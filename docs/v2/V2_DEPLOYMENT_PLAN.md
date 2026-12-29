# V2 deployment plan

- **Status:** plan. No V2 service, database branch or paid resource exists.
- **Hard constraint:** the competition deployment (Render Free service from `main`, Neon project `dry-union-14660371`, runtime role `twiggy_app`) must stay as it is and available through **2027-01-31**. V2 never deploys to it, migrates it or load-tests it before then.

## 1. Environments

| Environment | Code | Database | Model keys | Cost | Status |
|---|---|---|---|---|---|
| **Competition (production)** | `main` @ `b85dbb5` (docs `b68157a`) | Neon production branch | production keys | $0 | live; frozen |
| **V2 local** | `v2/develop` | local PostgreSQL 16 (`.tmp/pg`, databases `twiggy_*_test`, `twiggy_bench_test`) | none by default; the deterministic test model | $0 | in use |
| **V2 local, real model** | `v2/develop` | local `twiggy_eval` | the local key (it **shares its quota with production**) | $0 | used sparingly, planned per §5 |
| **V2 preview (optional)** | `v2/develop` | a separate free database, **only with owner approval** | a separate key, only with owner approval | $0 | not created |

**Why there is no V2 preview service by default** (V2-D15, V2-D16):
- Render Free gives 750 instance hours per workspace each month, shared by every free service. An always-on second service would suspend the competition service before the month ends.
- A Neon branch in the competition project shares its 100 CU-hours each month.
- Creating another Neon project is not allowed.

**If a preview is approved:**
- A temporary Render free service with auto-deploy off, deployed manually from `v2/develop`.
- It is suspended after each test window, and its hours are checked on the Render billing page beforehand.
- Its database is a separate one the owner chooses.

## 2. Git and CI

- **Branches:** V2 commits go to `v2/develop` only. Nothing is merged into `main` before 2027-01-31 without explicit approval.
- **Tag:** `v1.0.0` marks `b85dbb5` (created locally). Pushing the tag is a separate decision for the owner.
- **CI:** CI runs on pushes to `main` and on pull requests (`.github/workflows/ci.yml`). V2 work is checked by opening a **draft PR `v2/develop` → `main`** that is not merged. This runs CI without deploying anything, because Render deploys from `main` manually. As an alternative, `v2/**` can be added to the workflow's `push` branches; that change is itself a V2 commit.
- **Releases:** each V2 phase ends with a reviewed commit on `v2/develop`, CI green and a phase report.

## 3. Migrations

- **Additive only during V2** (new tables and nullable columns, then backfill). Every V2 migration must be safe to apply to a database still used by V1 code: V1 ignores the new tables and columns.
- **Testing:** every migration is tested on a fresh database and on a copy of the V1 schema at `b85dbb5` (migrate up and seed twice, plus `db:check`).
- **Runtime privileges:** a migration that creates a table also grants the runtime role exactly what it needs (as V1 does for `twiggy_app`).
  - *As built (V2.2, V2.3):* no migration contains a `GRANT`. New tables get exactly `SELECT, INSERT, UPDATE, DELETE` for `twiggy_app` through the default privileges set by `scripts/db/app-role.sql`. This works only when the migration runs as the role that ran that script, which is the owner role in `MIGRATION_DATABASE_URL`, as in production since M7B.
  - *Verified for `0008` (V2.3):* starting from the V1 schema at `b85dbb5`, the following was checked:
    - `app-role.sql` was applied, then the V2.3 migrations and seed were run twice;
    - the runtime role holds exactly those four privileges on `idempotency_keys` and `rate_limit_buckets`;
    - the backend, MCP and Genie smoke tests pass with the server connected as `twiggy_app`, with no permission errors;
    - the role still cannot run DDL.
- **Local runs:** never run `pnpm db:migrate` or `db:seed` locally. They read `.env`, which points at production. V2 local scripts call `scripts/db/migrate.ts` and `scripts/db/seed.ts` directly with an explicit local `DATABASE_URL` and `MIGRATION_DATABASE_URL`. V2.1 adds a guard: these scripts refuse a non-local host unless `--confirm-remote` is passed.

## 4. Configuration (new, all optional, with defaults equal to V1 behaviour)

| Setting | Default | Effect |
|---|---|---|
| `GENIE_VAULT_KEY_<kid>`, `GENIE_VAULT_ACTIVE_KID` | unset → in-memory vault | durable held confirmations |
| `IDEMPOTENCY` | `on` once V2.3 ships, `off` restores V1 | idempotency-key handling |
| `SHARED_LIMITS`, `INSTANCE_COUNT` | `off`, `1` | database-backed limiter tiers |
| `LEASE_RENEWAL`, `GENIE_LEASE_SECONDS` | `off`, V1 lease | renewable fenced leases |
| `AI_BUDGET_*` | unset → no budget (V1) | per-user and global budgets |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset → no export | telemetry export |
| `MCP_OAUTH` | `off` | OAuth resource server and authorization server |
| `MCP_CONSENT_MODE_DEFAULT` | `client` | V1 behaviour; `server` enables URL-mode consent |

## 5. Cost and quota

- **Infrastructure:** all planned infrastructure is $0. A paid plan, billing or payment method is added only with explicit owner approval. Upstash is excluded because adding a payment method converts the free resources on the account.
- **Model quota:**
  - Real-model runs are planned in requests (about 215 per official run) and spread over days.
  - The production deployment shares the local key's quota, so runs avoid hours when evaluators are likely to use it, and stop at the first `RESOURCE_EXHAUSTED`.
- **Telemetry export:** to a hosted backend (for example Grafana Cloud Free), only with owner approval.

## 6. Release path after 2027-01-31 (proposal)

1. **Freeze:** freeze a V2 release candidate on `v2/develop`. All gates in `V2_EVALUATION_STRATEGY.md` §6 must pass, plus the A4 security review.
2. **Back up:** take a Neon backup or point-in-time restore point of production first. A logical dump is taken with the owner role, and is never committed.
3. **Migrate:** apply the additive migrations to production (they are V1-compatible), then deploy V2 with every new setting at its V1-equivalent default.
4. **Enable:** turn features on one at a time (vault key, then idempotency, then shared limits and leases, then telemetry), with a smoke run and a 24 h observation after each.
5. **MCP OAuth last:** V1 tokens stay valid throughout.

## 7. Rollback

| Change | Rollback |
|---|---|
| Any feature | Turn its setting off (V1 behaviour), with no redeploy beyond a restart. |
| V2 code | Redeploy `v1.0.0` (`b85dbb5`) manually on Render. The additive migrations stay; V1 ignores them. |
| Vault key problem | Unset the key. Held previews are lost (the user re-previews), and no order is affected because reconciliation reads `confirmations` and `orders`. |
| Bad migration | It is additive, so no rollback is needed for V1. A destructive change needs a separate approved plan. |

## 8. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| A V2 action affects the competition deployment | Low | High | Separate branch; no auto-deploy; no V2 service in the shared workspace without approval; a migration guard that refuses non-local hosts |
| Shared Gemini quota exhausted by V2 evaluations | Medium | Medium | Quota planning; stop at the first quota error; deterministic tests first |
| Render free hours exhausted by a preview service | Medium if a preview exists | High | No always-on preview; suspend after each test; check hours beforehand |
| Neon compute hours consumed by a branch | Medium if a branch exists | High | Local database by default; a branch only with approval |
| Scope creep (new technology) | Medium | Medium | V2-D12; each phase tied to a verified limitation |
| Vault key leak | Low | Medium (confirmations expire within at most 1 h) | Environment only; rotation; AAD binding; scans |
