# Architecture

The canonical architecture document is **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

**In short:**
- One TypeScript (Node 24) service serves:
  - the React app
  - the commerce REST API
  - the Streamable HTTP MCP endpoint (`/mcp`)
  - Genie's streaming chat
  - order-status streaming
- State lives in PostgreSQL, accessed through Drizzle.
- Domain logic is independent of HTTP and of the LLM.
- Every commerce mutation passes through one deterministic safety-rules module.
- Genie talks to the real `/mcp` endpoint as an ordinary authenticated client.

**Supporting documents**
- [docs/DECISION_LOG.md](docs/DECISION_LOG.md): why each choice was made
- [research/R02_MCP_AND_TOOL_CONTRACTS.md](research/R02_MCP_AND_TOOL_CONTRACTS.md) and [research/R02_TOOL_SCHEMAS.json](research/R02_TOOL_SCHEMAS.json): tool contracts
- [research/R02_SECURITY_AND_CONFIRMATION.md](research/R02_SECURITY_AND_CONFIRMATION.md): guardrails and the confirmation protocol

**Current code layout (M1):**

```
src/server/
  main.ts                   entry: config, pool, catalogue load/refresh, graceful shutdown
  app.ts                    routes, middleware; /readyz = database + catalogue
  config.ts · logger.ts · http/errors.ts
  db/      schema.ts (Drizzle tables, constraints) · client.ts (pool + ORM) · migrate.ts · errors.ts
  catalog/ dataset.ts (strict record validation) · ingest.ts (transactional upsert) ·
           service.ts (in-memory cache lifecycle) · injection.ts (audit detector)
  domain/  types · money · diet · allergens · eta · catalog · safety · search · projections
           (pure: no HTTP, no LLM, no database)
drizzle/            versioned SQL migrations (0000 generated, 0001 triggers)
scripts/dataset/    manifest.json · dataset.ts · fetch-dataset.ts · official.ts (verified loader)
scripts/db/         migrate.ts (db:migrate, db:status) · seed.ts (db:seed)
scripts/bench/      catalog-bench.ts
src/web/            React placeholder page (Vite)
tests/unit/         app, config, logger, dataset, domain/*, catalog/*, dataset-real/* (runtime-read dataset)
tests/integration/  readiness, migrations, constraints, ingestion (real PostgreSQL, TEST_DATABASE_URL)
docs/               architecture, M1 data & safety, decisions, plan, traceability, walkthrough
```

**Planned modules** (created when their milestone starts):

| Module | Milestone |
|---|---|
| `src/server/{catalog,domain}` | M1 (done) |
| `src/server/commerce` | M2 |
| `src/server/auth` | M2 |
| `src/server/mcp` | M3 |
| `src/server/genie` | M4 |
| `src/shared` | M1+ |
| `tests/e2e` | M5 |
| `eval/` | M6 |
