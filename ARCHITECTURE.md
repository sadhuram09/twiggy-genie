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

**Current code layout (M0):**

```
src/server/        main.ts (entry, graceful shutdown) · app.ts (routes, middleware) · config.ts (env validation)
                   logger.ts (JSON + redaction) · http/errors.ts · db/client.ts (pool + readiness ping)
src/web/           React placeholder page (Vite)
scripts/dataset/   manifest.json · dataset.ts · fetch-dataset.ts (hash-verified acquisition)
tests/unit/        app, config, logger, dataset
tests/integration/ readiness against real PostgreSQL (TEST_DATABASE_URL)
research/          R01 audit, R02 research (design inputs)
docs/              architecture, decisions, plan, traceability, development, deployment, walkthrough
```

**Planned modules** (created when their milestone starts):

| Module | Milestone |
|---|---|
| `src/server/{catalog,policy,commerce}` | M1–M2 |
| `src/server/auth` | M2 |
| `src/server/mcp` | M3 |
| `src/server/genie` | M4 |
| `src/shared` | M1+ |
| `tests/e2e` | M5 |
| `eval/` | M6 |
