# V2 security model (proposed)

- **Status:** design. The V1 controls listed under "Unchanged" are implemented and verified (A2 audit). Everything else is **proposed**.
- **Rule:** no V2 change may weaken a V1 control. Each new mechanism has an explicit failure mode, and a mechanism whose configuration is missing degrades to the V1 behaviour, never to something weaker.

## 1. Assets

| Asset | Where it lives | Protection |
|---|---|---|
| Passwords | `users` (scrypt, N=2^17) | Unchanged |
| Bearer tokens (`tg_`, kinds eval/mcp/session/genie) | `auth_tokens` (SHA-256 hash), with expiry and revocation | Unchanged. OAuth tokens become a new kind, stored the same way. |
| Raw confirmation ids (`cnf_`) | V1: process memory. **V2: AES-256-GCM ciphertext in `genie_held_confirmations`.** | Never in model context, browser, logs or spans. Encrypted at rest, with AAD binding. |
| Vault keys `GENIE_VAULT_KEY_<kid>` | Environment variables only | Never logged, committed or printed. Rotation by key id. |
| Allergen, diet and address data | `profiles`, `addresses`, the proposed `order_restrictions` | Logs carry no profile values. Span attributes carry no values. |
| Model API keys | Environment variables | Unchanged. The free quota is shared, so evaluation plans account for production's use of it. |

## 2. Trust boundaries

1. **Browser → server:**
   - Cookie session: httpOnly, Secure in production, SameSite=Lax.
   - CSRF: Origin and Sec-Fetch-Site checks.
   - CSP and security headers.
   - Unchanged in V2. The consent page (V2.9) uses the same cookie and CSRF rules.
2. **MCP client → `/mcp`:**
   - V1: a bearer token.
   - V2 adds OAuth access tokens bound to the audience `/mcp` (RFC 8707) and scopes.
   - **Assumption:** the client may be hostile. It cannot approve diet or allergen conflicts, raise the spending limit or relax restrictions. In server consent mode it cannot place an order without a human's approval in the browser.
3. **Model → tools:**
   - The model is untrusted output.
   - It never sees raw confirmation ids.
   - It cannot raise the limit (`SPENDING_LIMIT_LOCKED`), approve conflicts or relax restrictions.
   - Tool descriptions and results are data.
4. **Server → PostgreSQL:** the runtime role `twiggy_app`, with migrations run under a separate owner role (V1). New tables give `twiggy_app` only the privileges it needs, for example no `TRUNCATE`.
5. **Server → providers:** prompts contain restrictions and cart contents, so data minimisation applies (WS3 trimmed context). Content capture in telemetry stays off.

## 3. New mechanisms: threats and controls

### 3.1 Durable held confirmations

| Threat | Control |
|---|---|
| A database dump leaks raw confirmation ids | Ciphertext only; the key is not in the database. A confirmation expires within at most 1 h (configuration maximum; default 10 min). |
| A row is swapped between users or conversations | GCM AAD binds `user_id\|conversation_id\|action_id\|confirmation_row_id`, so decryption fails. |
| Replay after use | `take` deletes the row in the same transaction as the read. Placement is idempotent for each confirmation anyway. |
| The key is lost | Held previews become undecryptable, and the user re-previews. No order is affected, because reconciliation reads `confirmations` and `orders`. |
| The key is missing at startup | **V2.2 as built:** production refuses to start unless `GENIE_VAULT=memory` is set explicitly (a rollback that only loses pending approvals on restart); malformed keys always stop startup. Never store plaintext. The order-outcome check runs either way. |
| An IV is reused | 96-bit random IV for every encryption, far fewer than 2^32 encryptions per key, rotation by key id. |

### 3.2 Idempotency keys

| Threat | Control |
|---|---|
| Another user's key is used to read their stored response | The PK includes `user_id`, so lookups are always scoped to the authenticated user. |
| A key is reused with a changed body | The request hash is compared, so a different body returns 422. |
| Stored responses leak secrets | Only final assistant text and an event summary are stored. Confirmation ids are never stored (they were never in responses). |
| Table growth or abuse | 24 h TTL, purged hourly. The keys count against the existing per-user limits. |

### 3.3 Leases and limits

- **Lease token:** a random UUID compared in SQL. **Epoch:** increases with every acquisition. A stale turn cannot commit state or emit a card.
- **Shared limiter failures:** auth routes **fail closed**, and reads **fall back** to the in-memory limiter. Limits are never weakened silently, and client IP extraction stays `CLIENT_IP_HEADER=cf-connecting-ip` (as decided in V1). V1 keeps raw IPs only in in-memory limiter keys. Because V2 would persist those keys in `rate_limit_buckets`, it stores HMAC-SHA-256(IP) instead (new in V2), and never logs IPs.

### 3.4 Restrictions (WS4)

- **Tightening** (adding an allergen, making the diet stricter) may come from chat or MCP.
- **Relaxing** requires a session token on REST. It is refused for kinds `mcp`, `genie`, `eval`, `oauth`, and is never a model tool.
- **Conflicts** stay hard refusals (`ALLERGEN_CONFLICT`, `DIET_CONFLICT`) that an approval cannot override.
- **Wording:** "recorded allergen information", never "safe" or "free from". The catalogue records only what was declared.

### 3.5 MCP OAuth (WS5)

- **PKCE:** S256 required. `plain` is refused.
- **Redirect URIs:** exact matching. For CIMD clients, the metadata document is fetched over HTTPS with a size limit and timeout, and private and loopback addresses are blocked (SSRF control), except loopback redirect URIs for native clients as the spec allows.
- **Tokens:**
  - Access tokens last 15 minutes. Refresh tokens rotate, and reuse detection revokes the whole family.
  - Tokens are bound to the audience (`resource` = canonical `/mcp` URL), and a token for another audience is refused.
- **Scopes:**
  - `catalog:read`, `cart:write`, `orders:write`.
  - `place_order` needs `orders:write`, and a missing scope gets 403 `insufficient_scope`.
- **Errors:** the verifier throws the SDK's `OAuthError` (an invalid token gets 401, never 500).
- **V1 bearer tokens** keep working with today's semantics (all eight tools), and can be revoked as today.

### 3.6 URL-mode consent (WS5)

- **Request:** the consent request is bound to the confirmation row id and the user, and expires with the confirmation.
- **Consent page:**
  - It needs a cookie session for the same user, has CSRF protection and renders the server's own preview, never client-supplied text.
  - It sets `X-Frame-Options: DENY` (or `frame-ancestors 'none'`).
- **Elicitation response:** "accept" from the client only means the URL was opened. Placement checks the server-side consent record.
- **Limit (stated, not hidden):** it proves that an authenticated browser session of the account approved this exact preview. It does not prove which person was at the keyboard.

### 3.7 Telemetry

- **Span processor:** it drops attributes matching the logger's redaction patterns (`tg_`, `cnf_`, API keys, DSN passwords).
- **No content:** no request or response bodies, no prompts or completions (`gen_ai` content capture off).
- **User ids:** HMAC with a server secret.
- **Export:** exporting to any third party is off by default and needs owner approval (V2-D13).

## 4. Unchanged V1 controls (must keep passing)

- No approval of diet or allergen conflicts. The explicit spending limit is raised only with a session.
- A voice transcript never confirms an order. The microphone never starts automatically. Conditional affirmations are not approvals. Other scripts map to `other`.
- No raw confirmation id reaches the browser or the model. No bearer token is kept in `localStorage`.
- Identity comes from the token, never from a user id in the request body.
- A cart is never cleared silently when switching restaurants.
- A stale approval is never used (A2-02), and restrictions reach other channels only through an explicit save (A1 closure).

## 5. Security testing in V2

- **Regression:** every A1, A2 and A3 test stays in the suite.
- **Fuzzing:** idempotency-key and lease races (concurrent requests), Unicode inputs for approvals and restrictions, OAuth negative cases (a missing PKCE, a wrong `resource`, an expired or rotated refresh token, a mismatched redirect).
- **Scans:** secretlint, the restricted-content scan and the 8-gram brief scan on every documentation and code change.
- **Review:** an independent security review (A4) before any V2 release.
