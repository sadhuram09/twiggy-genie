# R02: Product Experience and Deployment

**Status:** proposed. Nothing in this document is built or deployed yet.

## 1. Screens

The app is a Vite and React SPA, served by the API process on the same origin.

| Route | Purpose | Key elements |
|---|---|---|
| `/signup`, `/login` | Email and password | Inline validation. A friendly error that doesn't reveal whether the email exists. |
| `/onboarding` → `/profile` | Diet, allergens, city, default budget, address | Diet as 4 large toggles (Veg, Jain, Eggetarian, Non-veg) with the familiar green, brown and red marks. Allergen chips for the 7 tracked tokens plus "Other", with an "untracked" notice. City select (6). Optional address with a "Use my location" pin. |
| `/` (Genie) | Main ordering screen | Chat stream. Restaurant and dish cards inline. Desktop has a sticky cart panel on the right; mobile has a cart bottom sheet with a count badge. |
| `/restaurants/:id` | Browse without chat | The menu. Incompatible dishes are greyed with the reason ("contains peanut", "not Jain"). Closed restaurants show a banner. |
| `/orders`, `/orders/:id` | History and live tracking | Stepper: Placed → Accepted → Preparing → Out for delivery → Delivered, updated over SSE. A Cancel button while cancellable. |
| `/connect` | Developer page | How to mint an MCP token (curl), the endpoint URL, Inspector and Claude connector steps, and a "copy token" option for your own account |

## 2. Components that make it feel like a food app

- **DishCard**
  - veg, egg or non-veg mark (shape and colour, for colour-blind users)
  - spice shown as chillis (0–5), price ₹, rating ★, prep and ETA
  - "No recorded: peanut" chips, advisory chips
  - Add, and a stepper
- **RestaurantCard**: cuisine, rating, ETA range "~43 min (estimate)", Open or Closed badge, and the top 3 matching dishes.
- **PreviewCard**
  - line items, subtotal, ₹0 fees, total, address basis, ETA
  - an expiry countdown
  - **Approve order** (primary) and **Edit cart** buttons
  - focus moves to the card when it appears
- **ChallengeCard** (amber): "₹2,058 is above ₹2,000" or "above your ₹500 budget". A separate **Yes, I approve ₹2,058** button.
- **ToolTrace (G1)**
  - a collapsible "How Genie did this" list of tool name, short args, result summary, ms and status
  - streamed live as data parts
  - errors in red with the code
- **Live tracking (G3)**: SSE `GET /api/orders/:id/events`. The server polls the DB every 2 s and emits only on change. The client reconnects with `Last-Event-ID`.

## 3. States and accessibility

**Loading**
- skeleton cards
- a "Genie is thinking…" indicator with an `aria-live="polite"` region for streamed text
- tool steps appear as they run

**Errors**
- inline and recoverable: "Couldn't reach the kitchen, retry"
- when the LLM fails, cart and checkout keep working through buttons

**Empty states** explain why, e.g. "No Chinese dish without soy: every Chinese dish in this dataset lists soy", with suggestion chips.

**Accessibility (WCAG 2.1 AA target)**
- semantic buttons and labels
- visible focus
- 4.5:1 contrast
- `prefers-reduced-motion`
- touch targets ≥ 44 px
- veg marks never rely on colour alone

**Mobile first:** a 360 px baseline, a sticky input bar, and a bottom sheet for the cart.

## 4. Deployment topology

```
GitHub (public repo, created after approval) ── Actions CI ──► Render deploy hook (main only, after CI passes)

Render web service "twiggy-genie" (Starter, Node 26, region Singapore if offered, otherwise nearest Asia)
  node dist/server.js
   ├─ /api/*          REST (cookie sessions), /api/eval/token, /api/chat (SSE stream)
   ├─ /mcp            Streamable HTTP (bearer)
   ├─ /healthz        liveness (no DB)  ← Render health check
   ├─ /readyz         DB ping (manual and uptime monitor)
   └─ /*              static SPA (dist/web), immutable asset caching
        │ private network
Render Postgres Basic (same region), daily backups as the plan provides (unverified), plus a manual pg_dump before the deadline
External: Anthropic API (Genie), optional Gemini (fallback)
```

**Why one service:**
- one origin, so no CORS and simple cookies
- one deploy, and one log stream
- the in-memory catalog and rate limits stay consistent

**Scaling limit:** a single instance. Horizontal scaling would need a shared rate-limit store; at judging traffic this isn't needed.

## 5. Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection (TLS required in production) |
| `PUBLIC_URL` | e.g. `https://twiggy-genie.onrender.com`. Used for Origin checks and cookie settings. |
| `SESSION_SECRET` | 32+ bytes, HMAC for CSRF-adjacent nonces |
| `ANTHROPIC_API_KEY` | Genie primary provider (secret in Render) |
| `LLM_MODEL` / `LLM_FALLBACK_MODEL` | `claude-sonnet-5-6` / `claude-haiku-5-5` |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Optional cross-provider fallback |
| `LLM_DAILY_BUDGET_USD` | Hard stop for Genie spend (default 5) |
| `EVAL_TOKEN_ENABLED` | `true` during judging |
| `MCP_TOKEN_TTL_DAYS` | Default 60 |
| `CONFIRMATION_TTL_SECONDS` | Default 600 |
| `SIM_TIME_SCALE` | Lifecycle compression. Default 0.1, so a 43-minute ETA completes in about 4.3 minutes; documented in the UI. |
| `LOG_LEVEL` | `info` |

Secrets live only in Render's environment settings and a local `.env`, which is git-ignored. `.env.example` is committed.

## 6. CI/CD (GitHub Actions)

**Steps:** `npm ci` → typecheck → lint → unit tests (vitest) → integration tests (Postgres 17 service container: migrations, seed, Suites B-mcp and C) → build → Playwright smoke (signup, onboarding, browse, add, preview, approve, track) with an LLM-free path.

**On main:** after CI passes, the Render deploy hook triggers.

**After deploy:** a smoke script hits the live `/healthz`, mints a token, and runs Inspector CLI `tools/list` and `get_menu R001`.

## 7. Operations through 2027-01-31

**Monitoring:** an external monitor on `/healthz` every 5 minutes (provider to be chosen; free tiers exist but their terms weren't verified), plus Render's own health check and restarts.

**Runbooks** (in the README):
1. restart the service
2. rotate `ANTHROPIC_API_KEY`
3. restore from `pg_dump`
4. redeploy to the Railway fallback: same build and start commands, new `DATABASE_URL`, then update the README URL

**Cost guard:** Anthropic Console spend limit, `LLM_DAILY_BUDGET_USD`, and a per-user rate limit. If the budget runs out, Genie returns "Genie is resting; you can still order with the menu", and MCP is unaffected.

**After the deadline:** no feature deploys. Only fixes, each logged in the README changelog.
