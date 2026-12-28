# V2 research report

- **Status:** V2.0 research. These are findings and options, not implemented features.
- **Searched:** 2026-12-28.
- **Sources:** official documentation where it exists. Where official pages disagree or are dated, the conflict is stated, not resolved by guessing. Any price or free-tier figure must be re-checked on the provider's live page before it is used, because these change often.

## 1. Durable confirmation and recovery

**Problem:** L-01 and L-01a. The raw confirmation id must survive a restart and still never reach the model or the browser.

| Option | How it works | For | Against |
|---|---|---|---|
| **A. No raw id at all: a trusted placement path by confirmation row id** | Genie keeps only the confirmation row id (a UUID, which cannot authorise anything by itself). On approval it calls an in-process `checkout.placeByConfirmationRow(userId, rowId)` that applies all the same bindings. | No secret is stored; a restart loses nothing; reconciliation can read the row's status directly. | Genie stops going through MCP for this one write, which weakens the "Genie uses the same MCP tools" property that V1 demonstrates. It also adds a second placement entry point to keep equivalent. |
| **B. Encrypted raw id in PostgreSQL** (recommended) | `genie_held_confirmations`: AES-256-GCM ciphertext of the `cnf_…` value. The key comes from an environment variable and carries a key id. The AAD binds `user_id\|conversation_id\|action_id\|confirmation_row_id`. The row expires with the confirmation and is deleted on use. | Keeps the MCP-only write path. It survives restarts. A database dump without the key reveals nothing usable, and the confirmation itself expires within 10 minutes (`CONFIRMATION_TTL_SECONDS`, default 600). | Key management (rotation, loss); one more table and cleanup job. |
| **C. Redis / Valkey** | The same entry in a key-value store, with TTL. | Native TTL. | Render Key Value Free has **no persistence**: a restart clears it, which defeats the purpose. Persistent plans start at $10/month (not authorised). It is also another system to operate. |

**Reconciliation** is needed whichever option is chosen. The order outcome is never inferred from a missing vault entry:
- `confirmations.status` and `orders.confirmation_id` (which has a unique index) are the record.
- When the outcome is unknown, Genie looks up the confirmation by row id, scoped to the user. **Consumed** means "your order X was placed". **Issued and unexpired** means it is safe to place, and placement stays idempotent. **Expired or superseded** means nothing was placed.

**Cryptography:**
- Node `crypto` provides AES-256-GCM with a 96-bit random IV and a 128-bit tag. A 32-byte key in `GENIE_VAULT_KEY_<kid>` is read at startup, and a missing key disables durable holding rather than weakening it.
- GCM with random IVs stays safe at this volume. NIST's guidance limits random-IV use to 2^32 invocations per key, far beyond this project's scale.
- Rotation: write with the newest kid, read any configured kid, and retire a kid after the TTL has passed.

## 2. Distributed state and concurrency

**Rate limiting.** These options let more than one instance share counters:

| Option | Notes |
|---|---|
| **PostgreSQL counters** (recommended first step) | `rate_limit_buckets(key, window_start, count)`: an atomic `INSERT … ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count`, using a sliding-window approximation over two adjacent windows. No new service. It costs one write per limited request, so it is applied only to expensive or abuse-prone routes (login, register, eval-token, Genie turns, MCP writes). Cheap per-request API limits can stay in memory per instance, with the limit divided by the number of instances. Expired rows are purged by the existing hourly purge timer. |
| **Upstash Redis (managed)** | Free plan: 500K commands/month, about 256 MB, one database. **Adding a payment method moves every free resource on the account to the paid plan.** That is an unapproved billing risk, so it is not used without approval. |
| **Render Key Value Free** | 25 MB, no persistence. Losing counters on restart is acceptable for rate limits (it fails open to the in-memory limit), but the free plan allows only one instance per workspace. Acceptable as an option, not required. |

**PgBouncer (Neon pooler).** It runs in **transaction mode**. Session-level advisory locks, `SET`, `LISTEN/NOTIFY` and SQL-level `PREPARE` do not work through it; protocol-level prepared statements do (PgBouncer 1.22 or later). It accepts up to 10,000 client connections. **Consequence:** every V2 coordination primitive must be **transaction-scoped**: row locks, `pg_advisory_xact_lock`, and conditional updates. Session advisory locks are excluded, so the design works on both the pooled and the direct URL. (The competition deployment uses the direct URL. See the Neon facts in the project memory and `docs/DEPLOYMENT.md`.)

**Leases and fencing:**
- A lease that cannot be renewed must be longer than the worst case, which V1 does: turn timeout plus 75 s.
- With renewal (a heartbeat every lease/3 that extends `busy_until` only while `lease_token` still matches), the lease can be short, so recovery after a crash is fast.
- A **fencing token** is a counter that only increases (`lease_epoch`), issued with each lease. A write is accepted only if its epoch is still current.
- In this codebase the writes that matter are the Genie state write (already guarded by `state_version`) and the commerce writes made through MCP. Commerce writes are already serialised per user by row locks and bound to versions. So the extra protection needed is to reject a **turn's** state commit when its epoch is stale, and to stop a stale turn from emitting a confirmation card. The lease token, compared in the SQL `WHERE`, gives that.

**Idempotency:**
- Clients send an `Idempotency-Key` (a UUID).
- The server stores `(user_id, scope, key) → request hash, status, response summary` for 24 h.
- A repeated key with the same hash returns the stored outcome (or "still in progress"). The same key with a different body returns 422.
- For Genie, the stored response is the final assistant message plus the event summary, not the stream.
- For cart mutations, `set` is already idempotent, but `add` (increment) is not. The key makes `add` safe to retry.
- This is the documented pattern of the IETF HTTP API working group draft "The Idempotency-Key HTTP Header Field".

## 3. Production AI orchestration

- **Gemini limits:**
  - Limits apply **per project**, vary by model and are not guaranteed.
  - Daily request limits reset at midnight Pacific time.
  - The free tier has changed several times. Forum reports put gemini-3.5-flash-lite at about 500 requests/day, which matches the project memory.
  - Groq's pages give conflicting free-tier figures for `openai/gpt-oss-120b`. The authoritative figure is the account's console limits page.
  - **Design consequence:** budgets are configuration, not constants. The orchestrator must react to `429`, `RESOURCE_EXHAUSTED` and the retry-after headers it observes, and never to a hard-coded quota.
- **Circuit breaker:**
  - A standard three-state breaker (closed, open, half-open), kept per provider and model.
  - It opens on consecutive failures, timeouts or overload errors within a rolling window, and lets one probe through after a cool-down.
  - It sits beside the existing daily-quota cool-down. With one instance its state lives in memory. With several, the state is advisory, and keeping it per instance is acceptable, because a wrong open state only causes an earlier fallback, which is safe.
- **Budgets:**
  - A per-user daily token budget, and a global daily request budget per model, set to below the free-tier limit so a margin is left for evaluators.
  - These are counted in the PostgreSQL counters from section 2.
  - When a budget runs out, Genie degrades to the existing message, and REST and MCP are unaffected. V1 already behaves this way when the quota runs out.
- **Fallback rule (unchanged invariant):**
  - Never repeat a write.
  - V1 already allows fallback only before any write and before any text has streamed.
  - V2 adds the case of a model that fails **after** read-only tool calls: the later model receives the earlier read results as context instead of re-running them.
- **Token reduction** (based on the measured median of 5,747 input tokens):
  - Keep the system prompt and tool definitions as a stable prefix, so provider-side prefix caching can apply where the model supports it. Whether the Gemini models in use report cached tokens has to be checked in their usage metadata before any saving is claimed.
  - Compact tool results: send only the fields the model uses.
  - A rolling structured summary of the conversation state (cart, restrictions, pending action) instead of a long history.
  - Each change is measured with the token counts the provider reports. Nothing is estimated where the provider reports nothing.

## 4. Advanced safety

- **Order-scoped restrictions** are a server-side record (`order_restrictions`, scoped to the cart) that every channel enforces in the commerce layer. This is the A1 deferred item 1.
- **Consent:**
  - Only adding restrictions or making the diet stricter may happen without an explicit confirmation.
  - Removing or relaxing a restriction always needs a session-authenticated confirmation. This matches the V1 rule for raising the spending limit.
- **Recorded allergen data is not real-world safety.** The catalogue records declared allergens. UI and agent wording must say "no recorded peanut" and never "peanut-free". This is an existing V1 rule, which V2 adds tests for.
- **Unicode handling:**
  - NFKC normalisation before matching.
  - Rejection of confusable mixed-script tokens: Unicode TR39 confusables and mixed-script detection.
  - Explicit handling of zero-width joiners and Devanagari nukta forms.
  - The V1 A2-01 rule already maps other scripts to `other` (not an approval). V2 keeps it and adds tests.
- **Devanagari allergen terms** need a reviewed alias table (for example मूंगफली → peanut). The table is data and is reviewed. Unknown terms stay rejected with an explicit error, never dropped.

## 5. Authentication and MCP

- **Authorization spec:** the MCP authorization specification (2025-11-25 and 2026-07-28 revisions; the draft is the same in these respects) builds on OAuth 2.1. A protected MCP server:
  - **must** publish OAuth 2.0 Protected Resource Metadata (RFC 9728), through the `resource_metadata` parameter of the `WWW-Authenticate` header on 401 responses or the well-known URI
  - names its authorization server, which publishes RFC 8414 metadata (or OIDC discovery), with the issuer matching
  - requires clients to use PKCE and resource indicators (RFC 8707), so tokens are bound to the audience
- **Client registration:** Client ID Metadata Documents are preferred. Dynamic Client Registration (RFC 7591) is deprecated in the draft but kept for backward compatibility.
- **TypeScript SDK v2:**
  - `requireBearerAuth` and `mcpAuthMetadataRouter` are in `@modelcontextprotocol/express`. The runtime-neutral core is in `@modelcontextprotocol/server`, which suits Hono.
  - The verifier is ours to write. It must throw `OAuthError` with `InvalidToken`, or invalid tokens become HTTP 500. It must set `expiresAt`, and it must set `resource` when `expectedResource` is used.
  - Authorization-server helpers moved to a frozen `server-legacy` package. **Implication:** the SDK is not an authorization server. We either run a small one (a self-hosted authorization endpoint plus token endpoint with PKCE, on the existing user system) or use an external identity provider.
- **Backward compatibility:**
  - Static `tg_` bearer tokens keep working on `/mcp`. The verifier accepts either a V1 token (by hash lookup, as today) or an OAuth access token.
  - A V1 token would also need to carry an audience: tokens issued in V1 have none and are treated as audience `/mcp`, exactly as today.
- **Elicitation:**
  - Form mode and **URL mode** (SEP-1036).
  - URL mode is the spec's mechanism for sensitive out-of-band interaction. The client shows the full URL and domain and gets explicit consent before opening it. Its "accept" means only "the user agreed to open the URL". Completion comes from the server, by notification, and a manual-continue path is recommended.
  - **Fit for L-08:**
    - The server can show a server-hosted confirmation page, behind the user's session cookie, that confirms the exact preview (total, items, restrictions).
    - Placement then depends on a server-side consent record, not on a client-supplied flag. This is the first design in which the server, not the client, holds the evidence that a human approved.
    - **Limit:** it proves a logged-in browser session approved, not who is physically present.
- **Client testing:**
  - V1 has verified the Inspector CLI and the project's own client only.
  - Other clients (for example desktop or IDE MCP clients) are tested and recorded one by one, with versions. No compatibility is claimed before a recorded test.

## 6. Observability

- **OpenTelemetry GenAI semantic conventions:**
  - Experimental status, and now in a dedicated GenAI conventions repository.
  - Span shape: `invoke_agent` → `chat` (one per model call) and `execute_tool` child spans.
  - Attributes: `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` and `gen_ai.response.finish_reasons`.
  - Capturing message and argument content is opt-in and off by default. V2 keeps it off, because prompts contain user restrictions.
- **AI SDK 7:**
  - Telemetry comes from `@ai-sdk/otel`, registered once at startup (`registerTelemetry`).
  - After registration, telemetry is opt-out per call.
  - `experimental_telemetry` is renamed `telemetry`; the old name is a deprecated alias.
- **Backend:**
  - The OTLP exporter is configurable, and the default is **no exporter** (spans are dropped, and a local console exporter is used in development).
  - Grafana Cloud's free tier (about 50 GB of traces, 50 GB of logs and 10k metric series per month, 14-day retention, 3 users) is an option that needs no billing. Using it is an owner decision, because it sends operational data to a third party. A local Jaeger or Grafana stack in Docker suits development.
- **Privacy:**
  - Span attributes may carry user ids only as salted hashes.
  - They never carry tokens, confirmation ids or raw text.
  - The existing log redaction is applied to span attributes too, and tests assert this.

## 7. Performance and scalability

- **Measured baseline:** `V2_CURRENT_STATE_AUDIT.md` §4. The process is CPU-bound at about 1.1 cores, and ORM plus driver take about 31% of self time.
- **Tools:**
  - **k6** (open source, Grafana) gives a standard, scriptable record with thresholds that work as pass/fail gates.
  - **A Node `fetch` harness** needs no new tool and is what produced the baseline.
  - **Recommendation:** commit the Node harness first (no new dependency), and add k6 only if its threshold reporting is needed in CI.
- **Fault injection:**
  - Done locally only: kill the process between preview and place, cut the network to PostgreSQL (`pg_terminate_backend` / a TCP proxy), and return provider 429/500/timeouts from a stub model.
  - The repository already has a deterministic test model for e2e; real-model fault tests are not needed.
- **Hosting limits** (to re-check before deciding):
  - **Render Free:** 0.1 CPU, 512 MB, spin-down after 15 minutes idle, 750 instance hours per workspace each month, shared by all free services.
  - **A second free Render service** (for V2 staging) shares those 750 hours with the competition service. An always-on staging service would use about 744 h in a 31-day month, so it would **suspend both** before the month ends. V2 staging therefore uses no always-on free service (see `V2_DEPLOYMENT_PLAN.md`).
  - **Neon Free:** 100 CU-hours per project each month, and a 1 GB storage limit per project. The documentation disagrees on the branch limit (3 root branches, or 10 branches). A V2 branch of the existing project shares the project's compute hours with production.

## 8. Product improvements

- **Voice:**
  - MDN does not mark `SpeechRecognition` as Baseline, because it is not available in some major browsers.
  - `processLocally` requests on-device recognition, with language packs via `available()` and `install()`.
  - The behaviour is detection-based (V1 already hides the microphone when the API is absent). It is tested and recorded per browser, and a browser is called supported only after a physical test.
- **Accessibility:** WCAG 2.2 (a W3C Recommendation) is the reference. The plan is an automated check (axe-core in Playwright) plus a manual keyboard and screen-reader pass. **No conformance claim** is made until both pass, and even then only for the pages that were tested.
- **Group ordering:** out of scope for V1. V2 designs it as separate carts per participant, with one restriction set per participant, one preview listing every participant, and one owner who confirms. Each participant's allergens are checked against their own items. It is optional, and comes after the safety and state work.
- **ETA:** V1 lifecycle timings are simulated. Any "ETA model" must say clearly that it is simulated. A real model would need real delivery data, which the project does not have. V2 limits ETA work to clearer and more consistent simulated ETAs. **No real-delivery claims.**
- **Weather-based recommendations:** **not recommended.** They add a third-party dependency and a privacy question (location) for little value to a safety-focused ordering agent.

## 9. Evaluation engineering

- **Model variance:** each configuration runs N≥3 times. Report the mean, the minimum and maximum, and a Wilson 95% interval for pass rates.
- **Violations:** count constraint violations across **all attempts**, including retries, not only final ones.
- **Paraphrases:**
  - V1 already has paraphrase and Hinglish suites (`eval/paraphrases.json`, `eval/hinglish*.json`).
  - V2 adds a **held-out** paraphrase set that is never used while tuning prompts.
  - Its texts are written fresh and never copied from restricted data.
- **Quota:** a 40-intent run with about 5.4 model calls per case is about 215 requests, so three runs a day would exhaust a 500 requests/day model. Multi-run evaluations are therefore spread over days, or run against a second model, and each run is planned against the observed quota. No account or key rotation.
- **Regression gates:**
  - Deterministic gates, always run in CI: unit, integration, e2e and the deterministic agent-policy tests.
  - Model gates, run manually or on a schedule, and never on every push: a threshold on the strict pass rate, zero constraint violations, and limits on p95 latency and median input tokens. Each is compared with the stored baseline of the same suite.

## Sources

- MCP authorization (2025-11-25): https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization
- MCP authorization-server discovery (2026-07-28): https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery
- MCP authorization (draft): https://modelcontextprotocol.io/specification/draft/basic/authorization
- MCP elicitation (2025-11-25): https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation
- SEP-1036 URL-mode elicitation: https://modelcontextprotocol.io/seps/1036-url-mode-elicitation-for-secure-out-of-band-intera
- MCP TS SDK v2 elicitation: https://ts.sdk.modelcontextprotocol.io/v2/servers/elicitation
- MCP TS SDK v2 authorization: https://ts.sdk.modelcontextprotocol.io/v2/serving/authorization.html
- MCP TS SDK v2 upgrade guide: https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2
- OpenTelemetry GenAI attributes: https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/
- OpenTelemetry GenAI observability (2026): https://opentelemetry.io/blog/2026/genai-observability/
- AI SDK 7 migration guide: https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0
- Render Key Value: https://render.com/docs/key-value
- Render pricing: https://render.com/pricing
- Render free instances: https://render.com/docs/free
- Render compute plans: https://render.com/docs/compute-plans
- Gemini API rate limits: https://ai.google.dev/gemini-api/docs/rate-limits
- Groq rate limits: https://console.groq.com/docs/rate-limits
- Neon connection pooling: https://neon.com/docs/connect/connection-pooling
- Neon plans: https://neon.com/docs/introduction/plans
- Upstash Redis pricing and limits: https://upstash.com/docs/redis/overall/pricing
- Grafana Cloud usage limits: https://grafana.com/docs/grafana-cloud/platform/pricing-and-usage/usage-limits/
- MDN SpeechRecognition: https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition
- MDN processLocally: https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition/processLocally
- WCAG 2.2: https://www.w3.org/TR/WCAG22/
- IETF Idempotency-Key header draft: https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/
- RFC 9728 (Protected Resource Metadata): https://www.rfc-editor.org/rfc/rfc9728
- RFC 8707 (Resource Indicators): https://www.rfc-editor.org/rfc/rfc8707
- NIST SP 800-38D (GCM): https://csrc.nist.gov/pubs/sp/800/38/d/final
