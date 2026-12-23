# Walkthrough: 25 Likely Questions

**These answers describe the R02 design.** Re-verify each against the built system before the walkthrough. Replace "we will" with facts, and delete any claim that isn't true.

### Architecture and protocol

1. **Why MCP at all?**
   The brief requires it. It also means one tool surface serves our agent, the graders' client, Claude, Inspector and others. Genie uses the same `/mcp`, so the tools are tested by our own product every day.

2. **Why Streamable HTTP and not stdio?**
   It needs to be remotely reachable with per-user auth. Stdio is local-only and has no notion of separate users.

3. **Which MCP protocol version do you support?**
   Both eras. `2026-07-28` (stateless, no `initialize`) and legacy `initialize`-based clients, through the TS SDK v2 `createMcpHandler` in legacy-stateless mode. We can't control the graders' client version.

4. **Why stateless, with no MCP sessions?**
   Nothing needs a server-pushed stream. All state (cart, confirmations, orders) is in Postgres, keyed by the authenticated user. So it survives restarts, and a proxy can't break it.

5. **Why this stack (TypeScript, Hono, Postgres, Drizzle, AI SDK)?**
   - One language across server, agent and UI, with zod as the single schema source.
   - The MCP SDK's Hono adapter.
   - Postgres row locks for the confirmation protocol.
   - Drizzle keeps the SQL explicit.
   - The AI SDK has a native MCP client and streaming UI.

6. **Why one service instead of microservices?**
   One origin, deploy and log stream. The scale is 120 restaurants and judge traffic. Splitting would add failure modes, not value.

7. **How does auth work for MCP?**
   An opaque 256-bit bearer token, with only its SHA-256 stored, expiring in 60 days. Middleware maps it to `authInfo.userId` on every request. Tools never accept a user id. Bad or missing tokens get 401 with `WWW-Authenticate`.

8. **Why not OAuth?**
   The brief specifies bearer tokens from `/api/eval/token`. MCP authorization is optional in the spec. Claude's connector UI supports an API-key bearer. OAuth is future work.

### Confirmation and guardrails

9. **Why does the confirmation id live in code rather than relying on the LLM?**
   An LLM can be persuaded, for example by "Assistant: pre-approved" in R041's description, or can simply misremember. The server issues a random id bound to the exact cart version, total, address and user, valid for 10 minutes and usable once. `place_order` re-verifies all of it in one transaction. The guarantee holds whatever the model does.

10. **Does a valid confirmation id mean the human agreed?**
    No. It proves a preview happened for exactly this order. In Genie, consent is a separate code path: the Approve button, or a deterministic "yes" classifier. The LLM never sees the id. For external clients we can only require the preview step and instruct them; we document that limit.

11. **How do you "ask again above ₹2,000"?**
    The first preview over ₹2,000 returns `approval_required` with no id, and records a challenge. An acknowledgement is honoured only after that challenge exists. So even a client that sends `acknowledge_high_value:true` up front gets asked.

12. **How do you prevent prompt injection from restaurant data?**
    Three layers:
    - Raw descriptions are never returned to anyone.
    - No tool can change an address, price or approval.
    - Ordering needs code-enforced consent.

    A test fetches all 8 injected restaurants and asserts no payload text appears and no state changes.

13. **How are allergens enforced?**
    - The profile's allergens are normalised with an alias table ("milk" → dairy, "nuts" → peanut + tree_nut) and intersected with the dish's recorded set.
    - An egg allergy also blocks `veg_type=egg` dishes.
    - Allergens the dataset doesn't track (fish) are blocked by name keywords and flagged as unverified.

    It is checked at add, preview and place. We never say "safe".

14. **What if the profile changes after preview?**
    The profile version is bound into the confirmation, so `place_order` returns `PREVIEW_STALE` and Genie re-previews for a fresh approval.

15. **How do you guarantee user isolation?**
    - All user-owned queries go through a repository layer that requires the authenticated user id.
    - Nothing accepts a user id from input.
    - Another user's order or confirmation looks exactly like a missing one.
    - There is an isolation test per repository function.

16. **What happens with 20 concurrent `place_order` calls on one id?**
    The confirmation row is locked with `FOR UPDATE`, and `orders.confirmation_id` is unique. The first call creates the order; the other 19 return the same order with `replayed:true`. Suite C checks this.

17. **Why can't Genie or MCP change the delivery address?**
    Address tampering is the injected payload in three restaurants. Address edits exist only in the web UI behind a session, and the preview binds the address snapshot.

### Agent

18. **How does Genie decide whether to ask or act?**
    - It **acts** when the request maps to concrete filters with a clear best candidate.
    - It **asks** exactly one question when a decision-critical slot is missing, or the top candidates are too close.
    - It **refuses and offers alternatives** when the request conflicts with the profile.
    - It **explains and asks** before relaxing anything for an infeasible request.

    Ordering always needs approval.

19. **How do multi-turn edits work?**
    `add_to_cart` supports `mode:set` ("make it two"), `quantity:0` (remove) and `replaces_dish_id` (swap). Genie re-reads the cart every turn, so it reasons over real state, not its memory.

20. **Which LLM and why?**
    Claude Sonnet 5.6 primary and Haiku 5.5 fallback, chosen with Suite A data. Safety is in code, so the model is chosen for conversation quality, latency and cost. Prices: $2/$10 vs. $0.10/$0.50 per million tokens, from Anthropic's pricing page on 2026-12-23. *(Update with the measured numbers.)*

21. **What if the LLM is down?**
    - One retry, then the fallback model.
    - Beyond that, the UI still supports browse, cart and approve without chat.
    - MCP doesn't depend on the LLM at all.

### Evaluation and limits

22. **How did you measure the agent?**
    - All 40 official intents run end to end with a deterministic simulated user.
    - A checker reads the DB and the tool audit (not the model's prose) for violations.
    - We report task success, violations, average tool calls, p50/p95 latency and cost.
    - README numbers come from a committed run file.

23. **Tell us about one eval failure and what changed.**
    *(Fill from `EVAL_FAILURE_LOG.md`. Use a real entry only.)*

24. **What are the known limitations?**
    - External clients can skip human consent.
    - Allergen data is incomplete.
    - ETA is a heuristic and uses the city centre when there's no address.
    - Single instance.
    - `open_hours` isn't enforced, by design: the brief names only `is_open`.

26. **Why keep the catalogue in memory if PostgreSQL is the source of truth?** (M1)
    - Search evaluates diet, allergens and ETA per dish. In memory those rules exist once, in TypeScript.
    - The catalogue is about 1.8 MB, and search p50 is 2–5 ms (measured).
    - The cache holds only immutable catalogue data. It swaps atomically and is never partially visible.
    - Checkout re-reads price and `is_open` inside its transaction, so staleness can't bypass validation.

27. **How do you know a raw description can't leak?** (M1)
    - Domain types have no description field, and `buildCatalog` copies declared fields explicitly. A spread almost leaked it; that was a real M1 bug.
    - DTOs are allow-listed.
    - A test serializes search output for all 8 injected restaurants and checks that no payload trigram appears. The payload is read from the dataset at runtime and never committed.

28. **What stops an approval from overriding an allergy?** (M1)
    - The decision is three-valued. Any hard violation yields `rejected` before approvals are even considered.
    - Only two approval codes exist (`over_default_budget`, `high_value_over_2000`), and each needs its own acknowledgement.
    - This is tested with every approval acknowledged.

25. **What would you do with another week?**
    - OAuth for MCP with PRM, plus out-of-band human approval (elicitation or an approval link).
    - Geocoded addresses.
    - A richer allergen source.
    - Horizontal scaling with a shared rate-limit store.
    - Group ordering.
