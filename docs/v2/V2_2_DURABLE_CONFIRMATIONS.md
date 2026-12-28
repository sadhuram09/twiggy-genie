# V2.2 Durable confirmations and order-outcome recovery

**Status:** implemented on `v2/develop`. It resolves known defects **K-01** (a wrong "nothing was ordered" reply) and **K-05** (a pending confirmation lost on restart), which were recorded in `V2_1_FAULT_INJECTION.md`.

**Scope:**
- Not deployed. The competition deployment (`v1.0.0`), `main` and the production database are unchanged.
- All measurements below are local.

## 1. Root cause

In V1, Genie kept the confirmation id of a previewed order in **process memory** (`ConfirmationVault`) between showing the preview and the user's approval. Two defects followed.

| Defect | What happened | Root cause |
|---|---|---|
| **K-05** | After a restart, pressing Confirm on a preview that was still valid failed with `PREVIEW_EXPIRED`, and the user had to preview again. | The vault lived in memory, so it was empty after a restart. |
| **K-01** | The order was committed, both replies were lost (A1-06), and the process restarted. On the next Confirm, Genie said "That order preview has expired or is no longer valid, **so nothing was ordered**" while one order existed. | Genie treated *"I no longer hold the confirmation id"* as *"no order exists"*. **No part of the code asked the database what became of the confirmation.** |

**V2.2 finding.** Further review found the same unverified claim on four other paths:
- a decline after an uncertain placement ("I have not placed the order");
- a dictated "yes" after a restart ("nothing was placed");
- a restriction block after an uncertain placement;
- the reply to `INTERNAL_ERROR` from `/mcp`, whose own message says *"do not assume the action happened or failed"*.

All of them now go through the same check (§5).

## 2. Architecture

The design has three parts:
- **Durable vault (`DurableVault`).** It keeps the confirmation id held between preview and approval in PostgreSQL, encrypted, so a pending approval survives a restart (K-05).
- **Outcome check (`CheckoutService.confirmationOutcome`).** An in-process, read-mostly query of the database. It is **the only basis on which Genie may say that nothing was ordered** (K-01). It does not depend on the vault, and it has **no switch**.
- **Confirmation reference.** The confirmation's row id is kept in conversation state (`pending.confirmation_ref`). It is not a credential, because placing an order needs the confirmation id itself, whose SHA-256 is all the database holds. With the reference, the outcome can be looked up even when the vault entry is missing, expired or unreadable.

The MCP tools are unchanged:
- All eight tool contracts stay as they were.
- `place_order` is still the only write path, and Genie still calls it over HTTP with the held confirmation id.
- The outcome check never places an order.

```
preview_order (MCP) ─► confirmation_id ─► session (memory) ─► DurableVault.put ─► genie_held_confirmations (sealed)
                                   └──► confirmationRef(user, id) ─► pending.confirmation_ref (state)
Confirm ─► DurableVault.take ─► place_order (MCP, idempotent per confirmation)
        └─ entry missing / reply lost / failure ─► confirmationOutcome(user, ref) ─► placed | pending | none
```

## 3. Data model (migration `0007_v2_2_genie_held_confirmations`)

| Column | Type | Purpose |
|---|---|---|
| `conversation_id` | uuid, **PK**, FK → `genie_conversations` (on delete cascade) | At most one held confirmation per conversation |
| `user_id` | uuid, FK → `users` (cascade), indexed | The owner |
| `action_id` | uuid | The pending action the user approves |
| `confirmation_row_id` | uuid, FK → `confirmations` (cascade) | The server-side confirmation |
| `key_id` | text, `^[A-Za-z0-9_-]{1,32}$` | The key that sealed the row |
| `iv` | bytea, exactly 12 bytes | The GCM nonce |
| `sealed` | bytea, 17–4096 bytes | Ciphertext followed by the 16-byte tag |
| `expires_at` | timestamptz, indexed | The confirmation's expiry |
| `created_at` | timestamptz | When the row was written |

**What is encrypted:**
- The held preview: the confirmation id, the local preview handle, the total, the expiry and the cart version.
- The preview card shown to the user, which includes the delivery address label.

The plaintext columns are identifiers and times only.

**Bounded storage:**
- One row per conversation, at most 50 conversations per user (V1 cap), and the row is cascaded away with its conversation.
- Rows are deleted on use (`take`), on decline or supersede (`drop`), and when replaced by a newer preview (upsert).
- The hourly housekeeping job deletes expired rows. The confirmation TTL is 10 minutes.

**State:**
- `final_order` pending actions gain an optional `confirmation_ref` (uuid).
- V1 state without it still parses. Such a pending action can only get an "unknown" outcome, never "nothing was ordered".
- The browser never receives `confirmation_ref`: the conversation API returns an allowlisted state view. The model never receives it either: the prompt uses named state fields only.

## 4. Confirmation lifecycle

1. **Preview.** `preview_order` succeeds, and the MCP session withholds the id from the model.
2. **Hold.** The agent resolves the row id (`confirmationRef`), seals the entry (`put`), and records `pending.confirmation_ref`. If the reference cannot be resolved, no approvable preview is offered.
3. **Approve.** The approval is the on-screen button or a typed "yes", never a dictated one.
   - `take` runs `DELETE … RETURNING`, so of two concurrent approvals exactly one gets the entry. The conversation lease serialises turns as well.
   - It then calls `place_order`, which is idempotent per confirmation (a unique `orders.confirmation_id`).
4. **Outcomes after Approve:**

| Situation | Behaviour |
|---|---|
| Success | `order-placed`. Nothing remains held. |
| Reply lost, and the idempotent retry's reply lost too | Outcome check without settling. **placed** → the order is reported at once (`replayed: true`). **pending** or unknown → the entry is held again and the A1-06 reply is given ("couldn't confirm … press Confirm again"). **none** → "nothing was ordered" (final, see §5). |
| Definite failure (stale cart, expired, rule violation, `INTERNAL_ERROR`) | Outcome check **with settling** before any "nothing was ordered". |

5. **Expiry.** The vault entry and the confirmation expire together. **An order that already exists stays valid and reportable after its confirmation expires.** The outcome check reads `orders` first, whatever the confirmation's status or expiry.
6. **Decline, supersede, or a dictated "yes" with no card.** The entry is dropped. A final-order decline settles the outcome, so it reports an order created earlier instead of saying "not placed".

## 5. Recovery algorithm (`confirmationOutcome(userId, ref, { settle })`)

The check runs in one `READ COMMITTED` transaction:

1. Lock the user's confirmation row: `SELECT … FOR UPDATE`, matched by id **and** user. Another user's reference matches no row.
2. Read the order whose `confirmation_id` matches, for the same user.
3. Answer:
   - An order exists → **`placed`**, with the order.
   - No confirmation row → **`none: missing`**.
   - Status `superseded` → **`none: superseded`**.
   - Status `issued`, expired, or `settle` is true → **withdraw** it (`issued` → `superseded`) → **`none: expired | withdrawn`**.
   - Otherwise → **`pending`**.

**Why the lock and the withdrawal:**
- A placement locks the same confirmation row before it creates the order, and it reads the clock before its transaction starts.
- Without the lock, the check could miss an order that is about to commit.
- Without the withdrawal, a placement that read the clock just before expiry could still commit after a "none" answer.
- Withdrawing makes every **none** final: from then on, `place_order` with that confirmation fails (`CONFIRMATION_EXPIRED`).

**Agent rule:**
- Genie says that nothing was ordered only after a **none** answer.
- If the check fails or there is no reference, it says that it could not confirm the outcome (`ORDER_OUTCOME_UNKNOWN`) and suggests tracking the latest order.
- **Genie never creates or retries an order to find out.** A further Confirm press is the user's own approval of the same idempotent confirmation.

## 6. Encryption and key management

**Algorithm:**
- AES-256-GCM with a 96-bit random IV per row and a 128-bit tag (Node `crypto`).
- The AAD is `tg-genie-vault-v1|user|conversation|action|confirmation_row|key_id|expires_at`. A row copied to another user, conversation, action or confirmation, given a later expiry, or relabelled with another key id, fails authentication.

**Configuration** (secrets, set only in the host's secret store):

```
GENIE_VAULT_KEYS=k2:<base64 of 32 random bytes>,k1:<base64 …>
GENIE_VAULT_ACTIVE_KEY_ID=k2
# GENIE_VAULT=memory   # rollback only (see §8)
```

**Validation at startup.** It fails closed:
- In production, startup is refused without keys, unless `GENIE_VAULT=memory` is set explicitly.
- Malformed keys always stop startup. That covers a key that is not 32 bytes, not base64 or constant, a duplicate id, an active id that is not listed, or a half-set configuration.
- Error messages name the key id only, never key material.
- The startup log records the active key id and the listed ids.

**Key handling:**
- Keys are never in the repository, the database, logs or events.
- CI, Playwright and the benchmark scripts generate an ephemeral random key per run (masked in CI).

**Rotation** (no downtime):
1. Generate a new key and prepend it: `GENIE_VAULT_KEYS=k2:<new>,k1:<old>`.
2. Set `GENIE_VAULT_ACTIVE_KEY_ID=k2` and deploy. New rows are sealed with k2, and k1 rows still open.
3. After at least the confirmation TTL (10 minutes) plus one purge cycle (1 hour), remove k1 and deploy.

A k1 row that survives step 3 does not open. Its approval falls back to the outcome check, so it never gives a wrong answer.

**Loss or compromise:**
- **Lost key:** held entries cannot be opened. Users press Confirm, the outcome check answers truthfully, and anything still pending is withdrawn and previewed again. No order data is lost: orders, confirmations and conversation state are not encrypted with this key.
- **Suspected compromise:** rotate immediately and remove the old key in the same deploy. Optionally run `DELETE FROM genie_held_confirmations` to withdraw all pending approvals; users preview again.
- **Exposure is bounded:** an attacker would need both a key and database read access. They would then learn confirmation ids that expire within 10 minutes and can only be used with the owning user's credentials.

## 7. Security considerations

**Ownership and binding:**
- User, conversation and action are bound by the vault query **and** by the AAD.
- The cart and profile snapshot are still bound server-side by the confirmation itself: cart version, lines hash, profile version and address hash, all re-checked in `place`.

**Explicit human approval is unchanged:**
- The on-screen button or a typed "yes" is required. A dictated "yes" only shows the card again; with the durable vault it now shows the same card after a restart.
- The model has no path to placement.

**No secret exposure:** the raw confirmation id never reaches the model, the browser, events, logs, conversation state, stored messages or the conversation API. A test covers all of these surfaces. `confirmation_ref` exists only in conversation state.

**Existing guarantees are not weakened:**
- `orders.confirmation_id` is unique and placement is idempotent.
- Limits, allergens, diet and approvals are re-evaluated at placement.
- The restriction block still prevents placement. It now asks the outcome first, so it never denies an order that already exists.

**Residual risks:**
- **V1 states:** a pending action created by V1 code has no reference, so its outcome is reported as unknown.
- **Database unavailable during recovery:** the reply is "unknown", never a guess.
- **Encryption scope:** the database host's own access is out of scope.

## 8. Migration and rollback

**Forward:**
- Migration 0007 is additive: one new table and an optional state field.
- The runtime role gets privileges through the existing default privileges (`scripts/db/app-role.sql`).
- Set the keys before deploying the V2.2 code: production refuses to start without them.

**Rollback options:**
- **Application only:** deploy the previous build. The table stays unused, and the state field is ignored by V1's parser, which keeps unknown fields out.
- **Configuration only:** `GENIE_VAULT=memory`. This brings back only K-05: pending approvals are lost on restart. It **does not** bring back K-01, because the outcome check has no switch.
- **Schema:** `DROP TABLE genie_held_confirmations;`. This is only needed after a full rollback to V1, and it is safe because the table holds only short-lived held entries.

## 9. Tests

**Unit** (`tests/unit/vault-crypto.test.ts`, 23 tests):
- round trip, fresh IV, and no plaintext in the ciphertext;
- every AAD field;
- tampering with the ciphertext, tag or IV, and truncation;
- an unknown key and a wrong key;
- rotation and retirement;
- 10 malformed-configuration cases, without key material in errors;
- the startup choice in production and development, including fail-closed and half-configured settings.

**Integration** (`tests/integration/durable-confirmations.db.test.ts`, 24 tests):

| Area | Coverage |
|---|---|
| Storage | ciphertext only; the reference equals state; one row per conversation; purge and cascade; every operation on a single connection |
| Restarts | restart before approval with 2 concurrent approvals → 1 order; restart after placement; commit then one lost reply |
| Recovery | duplicate recovery attempts → 1 order; an order reported after its confirmation and entry expired; a check that keeps failing → "unknown"; decline after an uncertain placement reports the order |
| Invalid confirmations | modified cart after preview; expired confirmation; a database rollback during placement, after which the confirmation can never place |
| Tampering | ciphertext, IV, extended expiry, unknown key id: each → nothing placed, claim backed by the database, warning logged without the id |
| Isolation | a row copied to another user and conversation; cross-user and cross-conversation take, peek and drop; the outcome check scoped to the owner; concurrent takes; a rotated key ring |
| Secret leakage | events, logs, model input, API, messages and state |

**Converted known-defect pins:**
- `fault-injection` FI-03 (K-01) is now 5 positive tests: the immediate report; a failed check followed by a restart; a restart with the memory vault; a restart with a lost key; no second order.
- `genie-agent` K-05 is now a positive test, plus a memory-vault rollback variant.

**Gate:** the whole deterministic gate passes. The results are in the V2.2 report.

## 10. Performance

All figures are local (`scripts/bench/confirm.sh`; results in `bench/results/v22-local-confirm-*.jsonl`).
- **Workload:** the Genie confirmation path without a model. Each cycle is: cart set → "Review order" preview → on-screen approve → order placed.
- **Size:** 6 users × 8 cycles, 3 runs per vault, on a fresh database each time. Values are medians with [min–max].

| Vault | Orders placed / errors | Preview p50 / p95 | Approve p50 / p95 | Statements per cycle |
|---|---|---|---|---|
| memory | 144 / 0 | 824 [810–955] / 1,059 [868–1,897] ms | 764 [682–845] / 876 [870–1,066] ms | 134.8 [125.0–138.8] |
| durable | 144 / 0 | 854 [821–888] / 949 [893–1,667] ms | 798 [760–806] / 947 [872–1,245] ms | 141.8 [132.3–145.7] |

**Interpretation:**
- **Statements:** durable storage adds about **7 statements per cycle (+5%)**: the reference lookup, the upsert, the reads when the session resumes, and the delete.
- **Latency:** the p50 differences (+30 to +35 ms) are within the run-to-run spread of either vault, so no latency overhead is established at this sample size.
- **What dominates:** most of each Genie action's time is the MCP session over loopback HTTP (connect, tools, token issue and revoke) and the conversation bookkeeping, not the vault.
- **Confounder:** statements per cycle grow across runs in both modes as orders accumulate (the order sweep, `V2_1_PERFORMANCE_PROFILE.md` §2).

**The REST path is unchanged by V2.2.** A REST re-run at 1 user, with active orders matching the V1 baseline (0–39), gave:
- 3.1 requests/s, against 2.9 for V1;
- place p50 60.7 ms, against 57.9;
- 21.3 statements per request, against 22.1.

The 10- and 20-user stages of that run started with fewer accumulated orders than the V1 baseline, so they are **not comparable** and no improvement is claimed (`bench/results/v22-local-rest-check.jsonl`).

## 11. Limitations

- **Single instance:** the conversation lease is still the V1 fixed lease. Multi-instance fencing is V2.3 (K-04).
- **Duplicate deliveries:** duplicate Genie messages (K-02) and repeated REST adds (K-03) are V2.3.
- **Pre-V2.2 pending actions:** a pending action from V1 state, which has no reference, gets "unknown" rather than an exact answer.
- **Model evaluation:** no real-model evaluation was run for V2.2. The changed paths are deterministic trusted code, and the shared quota was not used.
