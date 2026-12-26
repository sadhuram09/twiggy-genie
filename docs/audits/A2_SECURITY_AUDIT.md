# A2: Security audit and remediation

**Scope.** An adversarial review of the implementation at `40770b7` and the final release candidate (see `git log`). Method:
- Read the code paths listed below.
- Ran the existing adversarial suites.
- Probed each suspected weakness with a test or a direct call before changing anything.

All testing used isolated local databases and synthetic users. **Nothing was run against production.**

## Findings fixed

| ID | Severity | Finding | Fix | Test (fails before) |
|---|---|---|---|---|
| A2-01 | High | **Approval bypass with other scripts.** The approval tokenizer dropped letters it did not read. "yes ਨਹੀਂ" (Gurmukhi "no"), "yes আমি নিশ্চিত নই" (Bengali "I'm not sure") and "ok لا" were classified as approval for a pending order, cancellation or cart replacement. | Any letter outside Latin and Devanagari makes the reply ambiguous: it never approves. | `genie.test.ts`: 5 cases × 4 action kinds |
| A2-02 | High | **Stale budget or ₹2,000 approval reused.** An approval card left open in one conversation could acknowledge the newer challenge that another conversation (or tab, or MCP client) obtained for a changed cart. | Approvals record the cart version. Genie checks it before acknowledging and checks the priced result after. A changed order is re-priced without acknowledgements and asked again. | `genie-agent.db.test.ts` "A1 closure: an old budget approval never authorises a newer challenge" |
| A2-03 | Medium | **Allergen lists read only in part.** In chat-stated restrictions, "allergic to mustard and sesame and shellfish" recorded only the first allergen. This affected enforcement within the conversation. | List-aware cues: commas, and, or, aur, और. | `restrictions.test.ts`: 5 list cases |
| A2-04 | Medium | **Chat restrictions bypassable on other channels** (A1 closure item 1). | An explicit save-to-profile confirmation; it never changes the profile silently. | 3 integration tests |

## Verified, no change needed

Each area below was examined in code and is covered by passing tests:
- **Authentication and sessions.**
  - Tokens are 256-bit opaque values stored as SHA-256, with kinds, expiry and revocation. Login uses scrypt at N=2^17, with rate limits.
  - The session cookie is httpOnly, `Secure` in production and SameSite=Lax.
  - A bad `Authorization` header never falls back to the cookie.
  - Tests: `auth.db.test.ts` (19), `mcp.db.test.ts`.
- **Authorization and isolation.**
  - Identity always comes from the token or session.
  - Every query filters by the authenticated user: carts, orders, profiles, addresses, conversations, confirmations and approval challenges. Other users' ids return 404.
  - Tests: `orders.db.test.ts` (IDOR), `api.db.test.ts` (address IDOR), `cart.db.test.ts`, `checkout.db.test.ts` (other users' confirmation ids), and `genie-agent.db.test.ts` "keeps users isolated".
- **CSRF, CORS, CSP and headers.**
  - Cookie-authenticated unsafe requests require a same-site Origin and `Sec-Fetch-Site`, plus a JSON content type.
  - Bearer requests carry no ambient credentials, and no CORS is granted.
  - CSP is `default-src 'self'`, with `frame-ancestors 'none'`, `object-src 'none'`, nosniff and `Referrer-Policy: no-referrer`.
  - Test: `auth.db.test.ts` (CSRF).
- **SQL injection and XSS.**
  - All SQL goes through Drizzle or postgres.js parameters. The only `sql.raw` is a constant in the schema.
  - React escapes output, and there is no `dangerouslySetInnerHTML`.
  - Raw restaurant descriptions never leave the server.
- **Prompt injection.**
  - The injected descriptions of all 8 flagged restaurants never reach the model, the UI or MCP output.
  - Model text never approves anything. The model gets 7 tools and no `place_order`, acknowledgement or replace flags. Its claims to have placed an order are corrected.
  - Tests: injection-boundary suites, `genie-boundary.db.test.ts`, MCP adversarial 13.
- **Hidden tools and fabricated approvals.** A model call to `place_order` places nothing. Confirmation ids stay in the server vault, and the browser gets only action handles.
- **Allergen and diet enforcement on every mutation path.**
  - Enforced at add, substitute, preview (re-evaluates every line) and place (re-checks in its transaction). A profile change invalidates confirmations.
  - Diet and allergen violations are never approval-based.
  - Tests: MCP adversarial 01–06, 19; untracked allergens such as fish block.
- **Budget, ₹2,000 and confirmations.**
  - The default-budget and ₹2,000 challenges are separate (exact boundary tests).
  - Confirmations are single-use, expire, go stale with the cart version, and their placement is idempotent.
  - Tests: MCP adversarial 09–11 and 16 (8 concurrent placements → one order), `checkout.db.test.ts`.
- **Malformed MCP input.**
  - Strict schemas, JSON-RPC errors for malformed bodies, unknown tools and wrong media types, a 64 KiB body limit and a 30 s timeout.
  - Tests: `mcp.db.test.ts`, MCP adversarial 17.
- **Rate limits and exhaustion.**
  - Eval tokens per IP and globally; login and registration; MCP per token; Genie turns per user per hour (messages, Review order and actions).
  - Concurrent model turns are capped. Message size, conversation count and retention are bounded. A provider failure degrades to a recoverable message.
- **Secrets.**
  - The logger redacts keys and values (`tg_`, `cnf_`, API keys, DSN passwords), and the access log records paths only.
  - The web bundle contains no keys or database URLs.
  - A git-history scan for key and DSN patterns found only a fake fixture in the logger test.
  - `secretlint` runs in CI.
- **Least privilege.** Production runs as `twiggy_app`, with row DML only, no DDL (`scripts/db/app-role.sql`, verified in M7B). The new profile save uses the same table privileges as the existing profile update.
- **Voice approvals.** A dictated "yes" never acts; the card is shown again. This rests on a client-set flag: it protects honest users, not against a modified client (documented).
- **Races and interrupted requests.**
  - Row locks and versioned carts; turn leases are bound to their owner.
  - Lost replies are reconciled through idempotent confirmations (A1-06/08).

## Residual risks (accepted, documented)

- **Client-supplied consent.** An external MCP client supplies its own acknowledgement flags and confirmation step. The server binds them to issued challenges, but cannot prove a human gave them.
- **Pattern-based text checks.** Restriction detection and the allergen-claim gate are pattern-based and can miss unusual phrasing. The profile and the catalogue checks remain the enforcement of record.
- **Per-process limits.** The in-memory rate-limit windows and concurrency cap reset on restart and are per process. The deployment runs a single instance.
- **No global daily AI budget.** One active user can use up the shared free-tier quota; Genie then degrades to a message, and MCP and REST are unaffected.
- **Git history.** Early commits contain redacted-later restricted text (decision D37). History was not rewritten, per the owner's instruction.
