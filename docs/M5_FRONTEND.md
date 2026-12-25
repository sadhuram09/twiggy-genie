# M5: Production Frontend, Live Tracking and Staging

The food-ordering web app in `src/web`. It is React 19 and Vite 8, served by the same Node process as the API and `/mcp`. There is no UI framework, no external fonts and no inline styles; the CSP stays `style-src 'self'`.

## Pages

| Route | Contents |
|---|---|
| Welcome | Preferences form (city, diet and default budget are marked required or optional; allergens), **guest quick start**, email register and sign-in. Shows an expired-session notice. |
| `#/chat/:id` | Sidebar (conversations, navigation), Genie chat, live cart panel |
| `#/orders`, `#/orders/:id` | Order history; order detail with live tracking and cancellation |
| `#/settings` | Food preferences, delivery addresses, sign out everywhere |
| `#/developers` | MCP endpoint, the 8 tools, MCP token create, list and revoke, Inspector and eval-token commands, tested compatibility |

**Layouts:**
- **Desktop (≥ 1024 px):** three columns.
- **Tablet:** sidebar and cart become drawers.
- **Mobile (< 768 px):** full-width chat, a persistent cart bar that opens the cart drawer, and a composer that respects the safe area.

## How the UI keeps the server's guarantees

| Concern | Implementation |
|---|---|
| Auth | Uses the existing httpOnly session cookie. No token is ever stored in `localStorage`. Requests are JSON and same-origin, so the CSRF rules are unchanged. A 401 on a request outside the login form returns to sign-in with an "expired" notice. |
| Guest quick start | Calls `POST /api/auth/register` with a random email and password, shown once. Each visitor gets a **new isolated account**; no demo login is shared. |
| Chat | `POST /api/genie/conversations/:id/messages` streams typed SSE events (`src/shared/genie-events.ts`), parsed over `fetch`. **Stop** aborts the stream. **Try again** appears only when nothing reached Genie, or when the provider error is retryable and no tool ran. |
| Dish cards | Built only from the new `dishes` event. The server derives it from `search_restaurants` and `get_menu` tool results: compatible dishes and catalogue prices only. Missing ratings or ETAs are not shown. Cards have no images. Prices and dish ids are **never** parsed from model text. **Add** calls `POST /api/cart/items`; a restaurant conflict asks before replacing the cart. |
| Tool trace | Built from `tool-started`, `tool-completed` and `tool-failed` events: label, status, duration, summary, tool name and redacted arguments (strings cut to 80 characters; `cnf_`/`tg_` values removed). Reasoning is never shown. |
| Cart | Always the server's `CartDto`, re-fetched after every change. Server errors are shown, then the authoritative cart. The UI never computes a total. It shows the hard order limit, the limit stated in this chat (from conversation state), and default-budget use, with warnings and incompatible lines. |
| Review order | `POST /api/genie/conversations/:id/preview` (new) runs `preview_order` through Genie's trusted path without the model. The browser receives the preview and an `action_id`, **never a confirmation id**. |
| Approvals | Over-budget and above-₹2,000 approval cards come first, one card per approval, then the final preview card. Each button calls `POST …/actions/:actionId` (approve or decline). Diet and allergen rules have no approve button. |
| Stale previews | A card is live only while its `action_id` is the conversation's pending action. Any cart change, new message, decision or `NO_PENDING_ACTION` makes it inactive. Buttons are disabled while a decision is in flight. |
| Tracking | `GET /api/orders/:id/events` (new SSE). It is owner-only (404 otherwise), sends `track` events with ids so a reconnect can resume with `Last-Event-ID`, and ends at DELIVERED or CANCELLED. After repeated errors the page falls back to polling `GET /track`. The timeline shows only server status. |
| Order again | Shows restaurants from real order history. Choosing one only asks Genie, which re-checks menus and rules; nothing is reordered automatically. |
| Errors | Rate limits, overload, network, expired session, conflicts and stopped streams get short, specific messages. Raw provider errors are never shown. |

## Tests

- **Integration (Vitest, PostgreSQL):**
  - dish cards match catalogue prices
  - tracking SSE: owner-only, with event ids
  - the review-order path makes no model call; the over-budget approval precedes the final preview; owner-only
  - a silent model after a refusal is given the server's reason
- **Browser (Playwright, `pnpm test:e2e`), 19 tests, run in CI.** Two more tests capture screenshots and run only when `SCREENSHOT_DIR` is set. They use the production build, the production server code (`src/server/start.ts`), seeded PostgreSQL, and a deterministic rule-based test model (`scripts/e2e/model.ts`); every tool call still goes through `/mcp`. Covered:
  - quick start, register, sign in, wrong password, expired session
  - profile save
  - stream, trace and dish cards
  - add, quantity, restaurant-conflict prompt
  - stale preview after a cart change, preview, confirm, decline
  - over-budget approval, then preview
  - a hard limit stated in chat blocks the preview
  - live tracking, cancellation, restore after reload
  - provider rate-limit error
  - MCP token shown once, revoked
  - two-user isolation
  - no horizontal overflow at 360, 390, 768, 1024 and 1440 px
  - mobile cart bar and drawer
  - the app shell never scrolls as a page
- **Real-model browser flow (`pnpm test:e2e:live`, not in CI).** Against a server running real Gemini: sign in, preferences, ask, recommendations, add, change quantity, preview requested in chat, approve, order, live tracking, status asked in chat. Passed on 2026-12-24 with `gemini-3.5-flash-lite`.
- **Screenshots.** `SCREENSHOT_DIR=… pnpm test:e2e screenshots` captures real screenshots outside the repository. They are not committed.

## Bundle (vite build)

| | M5 (2026-12-24) raw / gzip | M5.2 (2026-12-25) raw / gzip |
|---|---|---|
| JS | 287 kB / 88 kB | 291 kB / 88 kB |
| CSS | 28 kB / 6.6 kB | 31 kB / 6.9 kB |

## M5.2 polish (2026-12-25)

- **Budget.**
  - Dish cards label one portion against the profile's default budget ("Within" / "Above ₹X budget"), or against a hard limit stated in the conversation. Both values come from the server.
  - Dishes within the budget are listed first; otherwise the tool's order is kept.
  - A note says that delivery fee and taxes are added in the preview.
  - Genie's per-turn context states that the default budget is a preference, not a limit, and that it must not claim that every option fits.
  - Hard-limit enforcement is unchanged; it stays on the server.
- **Claims.**
  - The app describes a demo catalogue from the Twiggy dataset, not "real" or "live" menus.
  - MCP compatibility means clients that support Streamable HTTP with a bearer token.
  - "Safe by design" became "Rules enforced in code" (recorded allergens).
- **Checkout cards.**
  - An inactive card says why: approved (the amount only, for budget approvals), confirmed, declined, expired, invalidated by a cart change, or closed by a chat reply. The reason comes only from what the client observed; the server stays authoritative.
  - A new active card scrolls fully into view only if the user is following the conversation, and the scroll respects reduced motion.
- **Dish cards.**
  - Price and budget appear on one prominent row; rating, ETA and spice on the next.
  - Labels show the diet fit and "no recorded <allergen>" for the user's own allergens.
  - The spice meter has an accessible name, and rating and ETA have screen-reader text.
- **Orders.**
  - Orders show a short reference (`#` plus the last 6 characters); the full ID is in a disclosure with a copy button.
  - Tracking separates the real-world delivery estimate from the accelerated demo clock.
- **Layout.**
  - At 1024–1279 px the navigation on the chat page becomes a drawer, which widens the conversation.
  - The mobile onboarding is shorter, with a "Start with a guest account" jump link on the first screen.
  - Small controls get about 44 px targets on touch screens.
- **Tests.**
  - `tests/e2e/polish.spec.ts` (3): budget labels and ordering; the approved-exception wording, the short reference and the ETA facts; and the 1024 px drawer.
  - Unit tests: `web-format.test.ts` and the budget context in `genie.test.ts`.
  - The invalidation e2e test now expects the specific reason.

## Known limitations

- **Accessibility.** The UI has labelled controls, keyboard operation, visible focus, live regions and the reduced-motion setting. Touch targets are 34–48 px. Colour contrast has not been measured, and no formal WCAG audit has been done, so no conformance is claimed.
- **Restored conversations.** Messages come back as text. Traces, dish cards and the pending approval are restored as a compact "waiting for your decision" card.
- **Free staging.** It sleeps when idle (cold start about 30–60 s) and is not deployed yet. See `DEPLOYMENT.md`.
- **Excluded.** Voice, group ordering and weather are not in M5.
