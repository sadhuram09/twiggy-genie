# R02 Sources

**Access date:** 2026-12-23 for every entry.

**Status labels**
- **V**: verified from the source itself.
- **S**: seen only in search-engine results, because the official page couldn't be fetched.
- **F**: fetch failed; nothing was claimed from it.

## Competition and data

| Source | Status | Used for |
|---|---|---|
| `docs/COMPETITION_BRIEF.md` (local, provided by user) | V | Authoritative requirements, scoring, hidden-test description |
| `data/raw/twiggy_genie_v1/*` and the R01 audit (`python3 -I research/scripts/audit_dataset.py --check` → exit 0) | V | Dataset facts |
| `https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832421911-twiggy_genie_v1.zip` | V | Public zip, 87,361 bytes. SHA-256 `c05d33d4…5ce5c68f` matches our local copy. |

## MCP protocol and SDKs

| Source | Status | Used for |
|---|---|---|
| modelcontextprotocol.io specification, revision 2026-07-28: overview, lifecycle and versioning, transports (Streamable HTTP), server/tools, authorization, security best practices | V | Modern vs. legacy eras; `server/discover`; headers; codes -32020 / -32022; POST-only; 405 on GET/DELETE; Origin rule; tool result and `isError` semantics; `structuredContent` with `outputSchema`; auth on every request; no token in the query string |
| `https://ts.sdk.modelcontextprotocol.io/v2/` (pages: serving/http, authorization, legacy-clients, migration) | V | `createMcpHandler`, `legacy: 'stateless'` default, `responseMode`, `requireBearerAuth`, `authInfo` passing, host and origin validation helpers |
| npm registry `/latest` for `@modelcontextprotocol/server` 2.6.0, `/client` 2.6.0, `/core` 2.6.0, `/hono` 2.0.2 (peer hono ^4.11.4), `/node` 2.1.3, `/express` 2.0.3, `/sdk` 1.32.3 | V | Versions and peers |
| npm `@modelcontextprotocol/inspector` 2.20.0 and its README | V | CLI and web usage; Node ≥ 22.23.4, 24.22.1 or 26.12.1; plaintext secrets file without a keychain |
| PyPI `mcp` 2.4.1 (2026-12-23), `fastapi` 0.168.4, `sqlalchemy` 2.1.10 | V | Python alternative |

## Clients

| Source | Status | Used for |
|---|---|---|
| support.claude.com article 11175166 (custom connectors, remote MCP) | V | Auth options: OAuth, API key sent as `Authorization: Bearer` or a custom header, or none. HTTPS on 443. Calls come from Anthropic's cloud. Plan availability. |
| support.claude.com article 11503834 | F (timeout) | — |
| OpenAI help page on custom MCP servers in ChatGPT | V (partial) | Public HTTPS with Streamable HTTP. **Auth methods not stated.** |
| `cursor.com/docs/context/mcp` | F (308 redirect to a different domain, not followed) | — Cursor compatibility is **unverified** |

## Agent and LLM

| Source | Status | Used for |
|---|---|---|
| ai-sdk.dev docs (MCP client, tools, streaming) | V | `createMCPClient` HTTP transport for both eras; close in `onFinish`; retries off by default; annotations are not approvals |
| npm: `ai` 7.1.18, `@ai-sdk/mcp` 2.0.121, `@ai-sdk/anthropic` 4.0.127, `@ai-sdk/google` 4.0.148, `@ai-sdk/groq` 4.0.101, `@ai-sdk/openai` 4.0.143, `@ai-sdk/react` 4.0.214, `@openrouter/ai-sdk-provider` 3.1.0, `@anthropic-ai/sdk` 1.25.0 | V | Versions |
| `https://platform.claude.com/docs/en/about-claude/pricing` | V | Sonnet 5.6 $2/$10, Haiku 5.5 $0.10/$0.50 (≤ 100K prompt), Opus 5.5 and 5.6 $4/$20, cache multipliers, no free tier ($5 minimum credit) |
| `https://platform.claude.com/docs/en/models/haiku-5-5/overview` | V | Haiku 5.5 id, 1M context, "Fastest", adaptive thinking, default effort medium; comparison row for Sonnet 5.6 ("Fast", adaptive always on) |
| platform.claude.com docs search | V | Sonnet 5.6 exists; Sonnet 5.5 is listed as legacy |
| Bundled claude-api skill notes (cached 2026-11-03) | V (secondary) | Opus 5.5 and Sonnet 5.5 reject forced `tool_choice`. **Sonnet 5.6 behaviour on this is unverified.** |
| aistudio.google.com/docs/pricing (redirected from ai.google.dev) | V | Gemini prices; free-tier data used to improve products. **Tool-calling support not stated there.** |
| console.groq.com/docs/models | V | Groq model ids and prices. Tool use not stated on that page. |

## Web, database and tooling (npm `/latest` unless noted)

| Package | Version | Note |
|---|---|---|
| hono | 5.0.5 | 5.0.0 released 2026-12-08; latest 4.x is 4.13.28 (2026-12-22) |
| @hono/node-server | 2.1.13 | peer `hono ^4 \|\| ^5` |
| next | 16.5.3 | |
| react | 19.3.1 | |
| vite | 8.4.5 | |
| @vitejs/plugin-react | 6.4.0 | |
| tailwindcss | 4.3.5 | |
| express | 5.3.0 | |
| drizzle-orm | 0.45.4 | |
| drizzle-kit | 0.31.11 | |
| prisma | 8.0.1 | |
| pg | 8.23.1 | |
| postgres | 4.3.0 | |
| zod | 4.6.7 | |
| better-auth | 1.7.31 | |
| argon2 | 0.45.3 | |
| @electric-sql/pglite | 0.6.4 | |
| vitest | 5.1.2 | |
| @playwright/test | 1.66.1 | |
| typescript | 7.1.2 | latest 6.x is 6.0.3 |
| tsx | 4.23.16 | |
| Node.js | 26.15.1 | nodejs.org/dist/index.json: "Lithium" LTS, 2026-12-17; 24.24.0 "Krypton"; 22.24.0 "Jod" |

**Local environment:** Node 22.23.1, npm 10.9.8, Docker (Docker Desktop through WSL) and `psql` present.

## Hosting

| Source | Status | Used for |
|---|---|---|
| render.com/pricing and Render docs (free tier) | V | Web Starter $7 (0.5 CPU / 512 MB), Standard $25. Free web spins down after 15 min (~1 min cold start), 750 h. Free Postgres expires after 30 days (+14-day grace). Paid Postgres from $6. TLS, WebSockets and health checks. |
| neon.com pricing | S (fetch failed) | Free: 100 CU-hours/project/mo, 1 GB, scale-to-zero after 5 min, no overage. Launch: $0.106/CU-h, $0.35/GB-mo. |
| railway.com pricing | S (fetch failed) | Hobby $5/mo including $5 usage; always on |

## Not verified, and therefore not claimed

- Claude connector working with *our* server end to end; to be tested in M3.
- ChatGPT, Cursor and Gemini MCP client compatibility.
- Python SDK legacy-era specifics.
- Render proration and backup details.
- Uptime-monitor free-tier terms.
- AI SDK 7 thinking-block replay with Sonnet 5.6; spike M4.0.
- Gemini tool calling with our schemas.
- Inspector `--header` CLI flag spelling.
