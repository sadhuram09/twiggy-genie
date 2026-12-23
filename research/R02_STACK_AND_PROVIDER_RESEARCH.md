# R02: Stack, Database and Provider Research

**Basis:** every version below comes from the npm or PyPI registry or from official docs, read on 2026-12-23. Sources are listed in `sources/R02_SOURCES.md`.

**Note on prices:** where this file gives a "cost estimate", it is arithmetic from published prices, not a measurement.

## 1. Language and runtime

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **TypeScript everywhere (Node 26 LTS)** | One language for the MCP server, API, agent (AI SDK) and UI. Zod schemas generate both MCP schemas and runtime validation. The official MCP TS SDK v2 is the reference for the `2026-07-28` protocol revision. | The TS toolchain changes fast: TypeScript 7.x is a new major, and Hono 5 was released 2026-12-08. | **Chosen** |
| Python (FastAPI 0.168.4 + `mcp` 2.4.1) and a TS UI | Strong MCP SDK. Pydantic schemas. | Two languages and two deploys. The AI SDK UI integration would need a bridge. Its legacy-version handling was not verified. | Rejected because the deadline is too tight for two codebases |

**Runtime: Node 26.15.1** ("Lithium", the Active LTS released 2026-12-17; nodejs.org dist index). The AI SDK needs Node ≥ 22. MCP Inspector 2.20.0 needs Node ≥ 22.23.4, 24.22.1 or 26.12.1. This machine has 22.23.1, so **upgrade before M3**. Fallback: 24.24.0 ("Krypton", maintenance LTS). Pin the version in `.node-version` and `engines`.

## 2. Verified package set (to pin exactly at scaffold time)

| Purpose | Package | Version | Note |
|---|---|---|---|
| MCP server | `@modelcontextprotocol/server` | 2.6.0 | v2 is stable. `createMcpHandler` serves both the legacy and modern protocol eras. |
| MCP over Hono | `@modelcontextprotocol/hono` | 2.0.2 | Peer `hono ^4.11.4`. |
| HTTP framework | `hono` | **4.13.28** (latest 4.x, 2026-12-22) | **Not 5.0.5.** Hono 5 is three weeks old and outside the adapter's peer range. |
| Node adapter | `@hono/node-server` | 2.1.13 | Peer `hono ^4 \|\| ^5`. |
| Validation | `zod` | 4.6.7 | MCP v2 needs zod ^4.2. |
| ORM and migrations | `drizzle-orm` / `drizzle-kit` | 0.45.4 / 0.31.11 | |
| Postgres driver | `postgres` (postgres.js) | 4.3.0 | Or `pg` 8.23.1. |
| Agent | `ai` | 7.1.18 | |
| Agent | `@ai-sdk/anthropic` | 4.0.127 | |
| Agent | `@ai-sdk/mcp` | 2.0.121 | |
| Agent | `@ai-sdk/react` | 4.0.214 | |
| Agent (fallback provider) | `@ai-sdk/google` | 4.0.148 | Only if the fallback spike passes. |
| UI | `react` | 19.3.1 | |
| UI | `vite` | 8.4.5 | |
| UI | `@vitejs/plugin-react` | 6.4.0 | |
| UI | `tailwindcss` | 4.3.5 | |
| Tests | `vitest` | 5.1.2 | |
| Tests | `@playwright/test` | 1.66.1 | |
| Tests | `@modelcontextprotocol/client` | 2.6.0 | For protocol tests. |
| Tests | `@modelcontextprotocol/inspector` | 2.20.0 | CLI. |
| Tooling | `typescript` | 7.1.2 | **Fallback 6.0.3** if 7.x breaks any tool (this risk is unverified). |
| Tooling | `tsx` | 4.23.16 | |

**Considered and not used**

| Package | Reason |
|---|---|
| `next` 16.5.3 | A second deploy target and server model. A Vite SPA served by the same Hono process keeps everything on one origin, one cookie and one deploy. |
| `express` 5.3.0 | Hono gives us web-standard `Request`, which `createMcpHandler(...).fetch` uses directly. |
| `prisma` 8.0.1 | Heavier codegen. Drizzle's SQL-first style makes `FOR UPDATE` and partial unique indexes explicit. |
| `better-auth` 1.7.31 | Email, password and opaque sessions are about 150 lines with `node:crypto`, and we need custom token kinds anyway. |
| `argon2` | Native build. scrypt is built into Node. |
| Embeddings / vector DB | 3,000 dishes, and every filter is structured. Keyword plus synonym matching is deterministic and explainable (no concrete need was found). |

## 3. Database

| Option | Verdict |
|---|---|
| **PostgreSQL** (row locks, partial unique indexes, CHECK constraints, jsonb, transactions) | **Chosen.** The confirmation protocol depends on `SELECT … FOR UPDATE` and unique constraints. |
| MongoDB | Possible, but multi-document transactions and uniqueness rules are less direct. No advantage here. |
| SQLite | Not durable across redeploys on ephemeral hosts. Single writer. |
| PGlite 0.6.4 (in-process) | Single connection, so it can't test concurrency. Not for production. |

**Money:** integer paise (`int`). The API shows whole rupees (`*_inr`). Dataset prices are whole rupees from 92 to 706. No floats anywhere.

**Migrations:** drizzle-kit generates SQL files, which are committed. They run at boot under `pg_advisory_lock`, before the server listens.

**Ingestion:** `npm run db:seed` does the following:
1. Verify the 6 SHA-256s from the manifest.
2. Upsert restaurants and dishes in one transaction.
3. Assert the counts (120 / 3000) and the R/D id mapping.
4. Store `description_raw`, plus `injection_flag` using the R01 detector.

Seeding is idempotent.

**Local development:** Postgres 17 in Docker (Docker Desktop is available through WSL). It is also used by CI's integration tests through a GitHub Actions service container.

## 4. Hosting

| Option | Verified facts | Verdict |
|---|---|---|
| **Render web service "Starter"** | $7/mo, 0.5 CPU / 512 MB. No spin-down on paid plans. TLS. WebSockets on all tiers. Health checks. Free tier spins down after 15 min idle, with about a 1-minute cold start. | **Primary app host.** Always-on is needed for the hidden tests and the Jan 31 window. |
| **Render Postgres "Basic"** | From $6/mo (256 MB). Free Postgres expires after 30 days, so it can't be used (it would die before Jan 31). | **Primary DB.** Same provider and region as the app; no compute-hour budget. |
| Neon Free | 100 CU-hours/project/mo, 1 GB. Scales to zero after 5 min and resumes in "a few hundred ms". No overage billing; it stops at the limit. | **DB fallback.** Fine if the app doesn't keep it awake (the health check must not touch the DB). The risk is hitting the CU limit during heavy evals. |
| Railway Hobby | $5/mo including $5 usage. Always on. (Seen in web-search results only; the official page couldn't be fetched.) | **Host fallback.** Same Docker or Node build. |
| Vercel / Netlify (serverless) | Not researched in depth. In-process rate limits, the lifecycle "clock" and SSE fit poorly with function timeouts. | Rejected for the API. A UI-only static deploy is unnecessary. |

**Estimated cost through Jan 31:** about $13/mo (Render web plus Postgres) for about 1.3 months, so roughly **$15–$30**. Proration is unverified, so this is an upper estimate. LLM costs are in §5.

**Uptime caveat:** no provider guarantees uptime at this tier. Mitigations:
- external uptime monitoring of `/healthz`
- a fallback deploy recipe tested once on Railway
- a documented `pg_dump` / restore procedure

## 5. LLM provider for Genie

**Hidden tests use the organizers' own MCP client.** Our LLM affects Genie (Agent quality, 20 pts) and our eval numbers, not the MCP score.

| Model | ID | $/MTok in / out | Cache read | Documented traits | Notes |
|---|---|---|---|---|---|
| **Claude Sonnet 5.6** | `claude-sonnet-5-6` | 2 / 10 | 0.10 | "Fast"; adaptive thinking always on; default effort `medium`; 1M ctx | Current Sonnet. Sonnet 5.5 is now listed as legacy. |
| Claude Haiku 5.5 | `claude-haiku-5-5` | 0.10 / 0.50 (≤ 100K prompt) | 0.01 | "Fastest"; adaptive thinking; default effort `medium` | 20× cheaper. |
| Claude Opus 5.5 / 5.6 | `claude-opus-5-5` / `-5-6` | 4 / 20 | 0.20 | "Moderate" latency | Quality reference only. |
| Gemini 3.8 Flash | `gemini-3.8-flash` | 0.75 / 3.75 until 2026-12-31, then 1.50 / 7.50 | | Tool-calling not stated on the pricing page | Free tier allows training on data: **don't use it with user data**. |
| Gemini 3 Flash Preview | `gemini-3-flash-preview` | 0.50 / 3.00 | | Preview status | |
| Groq `openai/gpt-oss-120b` | | 0.33 / 0.71 | | Tool support not stated on the page fetched | Fast inference. Unverified for our schemas. |

**Cost estimate per Genie task** (not measured). Assumptions:
- about 6 model steps per task
- about 6K input tokens per step (≈ 3.5K of it system prompt and tool schemas, cacheable)
- about 400 output tokens per step, including thinking

Results:

| Model | Uncached | With caching |
|---|---|---|
| Sonnet 5.6 | ≈ $0.07 + $0.024 ≈ **$0.09** per task | ≈ $0.05 |
| Haiku 5.5 | ≈ **$0.005** per task | |

A 40-intent Suite A run would cost about $2–4 on Sonnet and about $0.20 on Haiku. That is cheap enough to run both models.

**Recommendation**
- **Primary:** `claude-sonnet-5-6` through `@ai-sdk/anthropic`, at effort `low`/`medium`, tuned by eval.
  - Reason: multi-turn edits, clarifying questions and refusal explanations decide the 20 agent points. Safety lives in code, so the model's job is conversation quality.
- **Fallback:** `claude-haiku-5-5`, the same provider and code path; one env var switches to it. Also the cost-mode candidate. **Choose between the two with Suite A numbers on Dec 26.**
- **Optional cross-provider fallback:** Gemini 3 Flash through `@ai-sdk/google`. Only if a 30-minute spike passes all 8 tool schemas (strict JSON Schema features such as `anyOf` with null and `pattern` can fail on some providers; this is unverified).

**Claude API facts that matter**

| Fact | Consequence |
|---|---|
| No free tier; the minimum credit purchase is $5. | |
| Sonnet 5.5 and Opus 5.5 reject forced `tool_choice: any/tool` (Sonnet 5.6 not checked). | Design for `auto` only. |
| Adaptive thinking is always on for Sonnet 5.6. | Spike M4.0 must confirm that AI SDK 7 passes thinking blocks back correctly across tool steps. If it fails, use `@anthropic-ai/sdk` 1.25.0 with a manual loop. |

**Spend controls**
- an Anthropic Console spend limit
- `LLM_DAILY_BUDGET_USD`, enforced from `usage` per response
- a per-user message rate limit
