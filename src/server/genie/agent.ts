import { randomUUID } from 'node:crypto';

import type { ModelMessage, ToolSet } from 'ai';
import { hasToolCall, isStepCount, jsonSchema, streamText, tool } from 'ai';

import type { CartView, GenieEvent, PolicyCategory, UsageView } from '../../shared/genie-events.js';
import { GenieEvent as GenieEventSchema } from '../../shared/genie-events.js';
import { DomainError } from '../commerce/errors.js';
import type { Logger } from '../logger.js';
import type { PendingKind } from './approval.js';
import type { AllergenFact } from './allergen-claims.js';
import { AllergenClaimGate, allergenCorrection, collectAllergenFacts } from './allergen-claims.js';
import { classifyReply, parseSpendingLimit } from './approval.js';
import {
  detectRestrictions,
  hasRestrictions,
  mergeRestrictions,
  restrictionNotice,
  stricterThan,
  type Restrictions,
} from './restrictions.js';
import type { GenieMcpOptions, ModelTool, ToolOutcome } from './mcp-client.js';
import { GenieMcpSession, TRUSTED_ONLY_ARGS } from './mcp-client.js';
import { classifyOutcome, hindiQuantityHint, prePolicy } from './policy.js';
import { SYSTEM_PROMPT, turnContext } from './prompt.js';
import type { GenieProvider } from './provider.js';
import {
  classifyProviderError,
  estimateCostUsd,
  modelChain,
  nextPacificMidnight,
  quotaMessageUntil,
} from './provider.js';
import type { GenieState, PendingAction, RecentItem } from './state.js';
import type { ConversationStore, LockedConversation } from './store.js';
import { fenceOf, MAX_MESSAGE_CHARS } from './store.js';
import type { WriteFence } from '../db/fence.js';
import { currentFence, runFenced } from '../db/fence.js';
import type {
  IdempotencyClaim,
  IdempotencyRecord,
  StoredOutcome,
} from '../commerce/idempotency.js';
import type { ConfirmationVault } from './vault.js';
import type { ConfirmationOutcome } from '../commerce/checkout.js';
import type { PlacedOrderDto } from '../commerce/orders.js';
import {
  TOOL_LABELS,
  cartVersionOf,
  cartView,
  previewView,
  recentItems,
  searchCount,
  summarize,
  dishCards,
} from './views.js';

/**
 * Genie orchestration (M4). One call = one user turn:
 *
 *   user text ──► pending action? ──approve──► trusted action (place / acknowledge / cancel /
 *        │                        ──decline──► clear it          replace cart) via MCP
 *        │                        ──other────► invalidate it, continue below
 *        ▼
 *   LLM (AI SDK streamText) with 7 restricted MCP tools ──► MCP /mcp over HTTP
 *        ▼
 *   trusted post-processing: held preview → pending final_order (confirmation id in vault);
 *   approval challenges → pending approvals; cancel / cart replacement → pending confirmation
 *
 * The model never sees place_order, confirmation ids, acknowledgement flags or replace_cart,
 * and nothing it outputs can approve anything: approval is decided by deterministic code from
 * the user's own later message or the authenticated approve endpoint.
 */

export interface GenieLimits {
  maxSteps: number;
  maxOutputTokens: number;
  turnTimeoutMs: number;
  /** Model tool calls per turn (all steps together). */
  maxToolCalls: number;
  /** Stored messages sent to the model as context. */
  contextMessages: number;
  mcpTimeoutMs: number;
  /**
   * A1-09: model turns running at once in this process. Beyond it a turn is refused at once
   * (recoverable, no model call), so a burst cannot pile onto the shared provider quota or the
   * instance's memory. Default 8.
   */
  maxConcurrentTurns?: number;
  /**
   * V2.3 (K-04): the conversation lease. It is short and renewed every `leaseMs / 3` while the
   * turn runs, so a crashed process frees its conversations within `leaseMs`. Renewal stops
   * after `maxTurnMs` (the turn is then cancelled), so no turn can hold a lease forever.
   */
  leaseMs?: number;
  maxTurnMs?: number;
}

/** V2.3 (K-02): a Genie request's Idempotency-Key (digests only), checked under the lease. */
export interface GenieIdempotency {
  readonly scope: 'genie.message' | 'genie.action' | 'genie.preview';
  readonly keyHash: Buffer;
  readonly requestHash: Buffer;
}

/** Most events a stored outcome keeps (replies stay well inside the record's size limit). */
const MAX_STORED_EVENTS = 60;
const MAX_STORED_BYTES = 48_000;

/**
 * The events of a stored outcome, validated again before they are sent, with `turn-start` and
 * `done` marked `replayed` (nothing was run again).
 */
export function storedEvents(body: unknown): GenieEvent[] {
  const list = (body as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) return [];
  const out: GenieEvent[] = [];
  for (const raw of list) {
    const parsed = GenieEventSchema.safeParse(raw);
    if (!parsed.success) continue;
    const e = parsed.data;
    out.push(e.type === 'turn-start' || e.type === 'done' ? { ...e, replayed: true } : e);
  }
  return out;
}

/** SDK-level retries for Groq model requests (see streamText below). */
const GROQ_MAX_RETRIES = 3;

export const DEFAULT_LIMITS: GenieLimits = {
  maxSteps: 8,
  maxOutputTokens: 1_024,
  turnTimeoutMs: 45_000,
  maxToolCalls: 10,
  contextMessages: 16,
  mcpTimeoutMs: 20_000,
  maxConcurrentTurns: 8,
  leaseMs: 30_000,
  maxTurnMs: 120_000,
};

/**
 * V2.2 (K-01): read-only access to the order outcome of a confirmation, in process. It is the only
 * basis on which Genie may say that nothing was ordered, and it has no switch.
 */
export interface GenieOutcomes {
  /** Row id of the user's confirmation for a confirmation id (null if there is none). */
  ref(userId: string, confirmationId: string): Promise<string | null>;
  outcome(
    userId: string,
    confirmationRef: string,
    opts: { settle: boolean },
  ): Promise<ConfirmationOutcome>;
}

export interface GenieDeps {
  store: ConversationStore;
  vault: ConfirmationVault;
  outcomes: GenieOutcomes;
  /** The MCP endpoint (a function when it is only known after the server starts listening). */
  mcpUrl: string | (() => string);
  /**
   * Issues a short-lived Genie-kind token for the user (and a way to revoke it after the turn).
   * V2.3: bound to the turn's lease (`fence`), so its MCP writes are refused once the lease is lost.
   */
  issueToken: (userId: string, fence?: WriteFence) => Promise<{ token: string; tokenId: string }>;
  revokeToken: (userId: string, tokenId: string) => Promise<void>;
  /** null when no LLM provider is configured: trusted actions still work, chat does not. */
  provider: GenieProvider | null;
  limits: GenieLimits;
  logger: Logger;
  clock?: () => Date;
  openSession?: (opts: GenieMcpOptions) => Promise<GenieMcpSession>;
  /**
   * M7A: read-only picks for this user (own delivered orders, time of day), already revalidated
   * against the profile, allergens, is_open and budget. Shown to the model only when the user
   * asks for a recommendation or a repeat; adding still goes through MCP add_to_cart.
   */
  suggest?: (userId: string) => Promise<SuggestionContext>;
  /**
   * A1-02: writes a limit the user stated in their own words to their cart (trusted code only;
   * the model cannot call it). Without it, a stated limit applies to this conversation only.
   */
  setSpendingLimit?: (userId: string, limitInr: number | null) => Promise<void>;
  /**
   * A1-04: the catalogue's diet and allergen rules (evaluateDish) under the profile tightened by
   * restrictions stated in a conversation. Without it, such restrictions cannot be enforced, so
   * Genie refuses to add or check out while one applies and asks for a profile update instead.
   */
  /**
   * A1-07: replaces the cart with this dish only if the cart is still at `expectedVersion`
   * (checked under the row lock). Returns the add_to_cart result shape.
   */
  replaceCart?: (
    userId: string,
    dishId: string,
    quantity: number,
    expectedVersion: number,
  ) => Promise<Record<string, unknown>>;
  restrictions?: {
    conflicts: (
      userId: string,
      dishIds: readonly string[],
      extra: Restrictions,
    ) => Promise<Map<string, string[]>>;
    profile: (userId: string) => Promise<{ allergens: string[]; diet: string }>;
    /**
     * Adds restrictions to the user's profile. Called only after the user explicitly approves
     * the save card or types an approval; never from the model, never to loosen anything.
     */
    save?: (userId: string, add: Restrictions) => Promise<void>;
  };
}

export interface SuggestionContext {
  time: {
    label: string;
    local_time: string;
    dishes: {
      dish: { id: string; name: string; price_inr: number };
      restaurant: { name: string };
      reason: string;
    }[];
    note: string | null;
  };
  history: {
    enabled: boolean;
    suggestions: {
      dish: { id: string; name: string; price_inr: number };
      restaurant: { name: string };
      reason: string;
    }[];
    top_cuisines: { cuisine: string; orders: number }[];
    spice: { average: number; lines: number } | null;
  };
}

/**
 * M7B: the reply language, stated per turn for Hinglish and Hindi messages, because some models
 * (Groq gpt-oss) answered a Hinglish request in English despite the system prompt.
 */
export function replyLanguageHint(lang: ReplyLang, message = ''): string | null {
  if (lang === 'en') {
    // M7B: an English message after Hindi turns got a Hindi reply. Stated only for clearly
    // English messages (three or more words), so "ok" or a dish name keeps the current language.
    return (message.match(/\b[a-z]{2,}\b/gi) ?? []).length >= 3
      ? 'The user wrote in English: write your reply in English.'
      : null;
  }
  if (lang === 'hinglish')
    return 'The user wrote in Hinglish (Hindi in Roman script): write your reply in Hinglish, in Roman script.';
  if (lang === 'hindi')
    return 'The user wrote in Hindi (Devanagari): write your reply in Hindi, in Devanagari script.';
  return null;
}

export type ReplyLang = 'en' | 'hinglish' | 'hindi';

/**
 * Language of the user's message, for the app's own fixed sentences (preview and approval
 * lines). Devanagari → Hindi; two or more common Hindi words in Roman script → Hinglish.
 */
export function replyLang(message: string): ReplyLang {
  if ((message.match(/[\u0900-\u097F]/g) ?? []).length >= 4) return 'hindi';
  const hits =
    message
      .toLowerCase()
      .match(
        /\b(hai|hain|hoon|mujhe|chahiye|karo|kardo|kar do|daal|wala|wali|ke|ki|ka|mein|aur|nahi|haan|kuch|yaar|dikhao|batao|andar|tak|sasta|teekha|tikha|khana|lekin|bhi)\b/g,
      ) ?? [];
  return hits.length >= 2 ? 'hinglish' : 'en';
}

/** English, Hindi and Hinglish ways of asking what to eat or to repeat an order. */
const SUGGEST_INTENT =
  /\b(usual|again|repeat|reorder|re-order|last time|same as|favou?rite|recommend|suggest|surprise me|what should i (eat|order|have)|kya (khau|khaun|khana|order|mangau|mangaun)|kuch (bhi|accha|achha)|pehle wala|pichli baar|wahi|wohi|dobara|phir se)\b/i;

export function wantsSuggestions(message: string): boolean {
  return SUGGEST_INTENT.test(message);
}

/** Compact, data-only lines for the system context (names are catalogue data, not instructions). */
export function suggestionLines(s: SuggestionContext): string[] {
  const fmt = (d: SuggestionContext['time']['dishes'][number]) =>
    `${d.dish.id} "${d.dish.name}" ₹${d.dish.price_inr} at ${d.restaurant.name} (${d.reason})`;
  const out: string[] = [];
  if (s.history.enabled && s.history.suggestions.length) {
    const spice = s.history.spice ? `; usual spice level about ${s.history.spice.average}/5` : '';
    out.push(
      `From this user's own delivered orders, rechecked now against their diet, allergies, budget and open restaurants (data; when you suggest one, say it is based on their past orders; never add or order without being asked): ${s.history.suggestions.slice(0, 4).map(fmt).join('; ')}${spice}`,
    );
  }
  if (s.time.dishes.length) {
    out.push(
      `Local time ${s.time.local_time} (${s.time.label}). Time-of-day picks, already checked (data): ${s.time.dishes.slice(0, 4).map(fmt).join('; ')}`,
    );
  } else if (s.time.note) {
    out.push(`Local time ${s.time.local_time} (${s.time.label}). ${s.time.note}`);
  }
  return out;
}

export type Emit = (event: GenieEvent) => void;

const READ_ONLY = new Set(['search_restaurants', 'get_menu', 'view_cart', 'track_order']);
const SAFETY_CODES = new Set([
  'DIET_CONFLICT',
  'ALLERGEN_CONFLICT',
  'ALLERGEN_UNVERIFIABLE',
  'BUDGET_EXCEEDED',
  'SPENDING_LIMIT_LOCKED',
  'OUT_OF_DELIVERY_AREA',
]);
const UNCERTAIN = new Set(['TIMEOUT', 'MCP_UNAVAILABLE', 'OUTCOME_UNKNOWN']);
const PLACED_CLAIM =
  /\b(order (has been|was|is) (placed|confirmed)|i('ve| have) (placed|ordered)|placed your order|your order is on (its|the) way)\b/i;

const PENDING_KIND: Record<PendingAction['kind'], PendingKind> = {
  final_order: 'final_order',
  approvals: 'approvals',
  cancel_order: 'cancel_order',
  replace_cart: 'replace_cart',
  save_restrictions: 'save_restrictions',
};

interface TurnCtx {
  conv: LockedConversation;
  state: GenieState;
  session: GenieMcpSession;
  emit: Emit;
  toolCalls: number;
  toolMs: number;
  mutated: boolean;
  safetyRejection: boolean;
  emptySearch: boolean;
  searchResults: number;
  /** Mutations started this turn, keyed by tool+args (duplicate-call protection, incl. parallel). */
  done: Map<string, Promise<unknown>>;
  preview: { data: Record<string, unknown> } | null;
  approvals: { data: Record<string, unknown>; maxTotal: number | null } | null;
  pending: PendingAction | null;
  recent: RecentItem[];
  /** Latest cart seen this turn (from tool results), for a truthful summary if the model stops. */
  cart: CartView | null;
  /** The last tool refusal this turn (server message), for a truthful reply if the model stops. */
  refusal: { tool: string; message: string } | null;
  /** A cart change refused for the spending limit this turn (stated in a fixed sentence). */
  limitRefusal: string | null;
  /** A change refused for a restriction stated in this conversation (A1-04). */
  restrictionRefusal: string | null;
  /** A cart change whose outcome was unknown; ctx.cart holds the cart read afterwards (A1-06). */
  uncertainCart: boolean;
  /** Tool calls that are not read-only (attempted, whatever their outcome) (A1-10). */
  writeCalls: number;
  /** The user's message this turn (to tell a requested city from a guessed one). */
  message: string;
  /** Recorded allergens of every dish a trusted tool result showed this turn (V-002). */
  allergenFacts: Map<string, AllergenFact>;
}

export class GenieAgent {
  readonly #clock: () => Date;
  readonly #open: (opts: GenieMcpOptions) => Promise<GenieMcpSession>;
  /** Models whose provider reported the daily quota used up → epoch ms when it resets. */
  readonly #exhaustedUntil = new Map<string, number>();

  /** Model turns running now (A1-09). */
  #activeTurns = 0;

  /** V2.3: the idempotency claim and the events recorded for each running turn. */
  readonly #runs = new WeakMap<LockedConversation, TurnRun>();

  constructor(private readonly deps: GenieDeps) {
    this.#clock = deps.clock ?? (() => new Date());
    this.#open = deps.openSession ?? ((o) => GenieMcpSession.open(o));
  }

  get configured(): boolean {
    return this.deps.provider !== null;
  }

  /** Handles one user message. Emits events as they happen; always ends with `done`. */
  async sendMessage(
    userId: string,
    conversationId: string,
    text: string,
    emit: Emit,
    signal?: AbortSignal,
    /**
     * How the browser says the text was entered. 'voice' (dictated, then sent with Send) never
     * approves a pending action; the on-screen button is still required (M7B V-001). This is a
     * client-reported hint for honest clients, not a security boundary: every action still
     * needs a preview, the server-side guardrails and a deterministic approval.
     */
    input: 'text' | 'voice' = 'text',
    /** V2.3 (K-02): the request's Idempotency-Key, if the client sent one. */
    idem?: GenieIdempotency,
  ): Promise<void> {
    const message = text.trim();
    if (message.length === 0 || message.length > MAX_MESSAGE_CHARS) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `Message must be 1–${MAX_MESSAGE_CHARS} characters`,
      );
    }
    await this.#turn(
      { userId, conversationId, idem, emit, userText: message, ...(signal ? { signal } : {}) },
      async ({ conv, turnId, started, safeEmit, signal: turnSignal }) => {
        const state: GenieState = structuredClone(conv.state);

        await this.#withSession(userId, conversationId, async (session) => {
          // 0. The cart's order limit is authoritative; a limit the user states here is applied to it.
          let limitNotice = await this.#syncLimit(userId, state, session, message);
          // 0b. Allergens or a stricter diet stated here apply to the rest of this conversation.
          const noted = await this.#noteRestrictions(userId, state, message);
          if (noted) limitNotice = (limitNotice ?? '') + noted.note;
          const offer = noted?.offer ?? null;
          // 1. A pending consequential action is resolved deterministically, never by the LLM.
          if (state.pending) {
            const reply = classifyReply(message, PENDING_KIND[state.pending.kind]);
            if (reply === 'approve' && input === 'voice') {
              // A dictated "yes" keeps the action pending and shows its card again; only the
              // on-screen button (or a typed reply) can carry it out.
              const out = await this.#askOnScreen(
                userId,
                conversationId,
                state,
                replyLang(message),
                safeEmit,
              );
              await this.#finish(conv, state, out, 'A', null, turnId, safeEmit, started);
              return;
            }
            if (reply === 'approve') {
              const { text: out, policy } = await this.#execute(
                conv,
                state,
                state.pending,
                session,
                safeEmit,
              );
              await this.#finish(conv, state, out, policy, null, turnId, safeEmit, started);
              return;
            }
            if (reply === 'decline') {
              const out = await this.#decline(userId, conversationId, state, safeEmit);
              await this.#finish(conv, state, out, 'A', null, turnId, safeEmit, started);
              return;
            }
            // Anything else (a change, a condition, a question) leaves nothing approved.
            await this.#invalidatePending(userId, conversationId, state, safeEmit);
          }
          // 2. Normal LLM turn.
          if (!this.deps.provider) {
            safeEmit({
              type: 'error',
              code: 'GENIE_UNAVAILABLE',
              message: 'The Genie language model is not configured on this server.',
              recoverable: false,
            });
            await this.#finish(
              conv,
              state,
              'Genie is not available right now: no language model is configured. You can still use the Twiggy app or the MCP tools directly.',
              'A',
              null,
              turnId,
              safeEmit,
              started,
            );
            return;
          }
          await this.#llmTurn(
            conv,
            state,
            message,
            session,
            safeEmit,
            turnId,
            started,
            turnSignal,
            limitNotice,
            offer,
          );
        });
      },
    );
  }

  /** The approve / decline buttons: same trusted path as a typed "yes" / "no". */
  async resolveAction(
    userId: string,
    conversationId: string,
    actionId: string,
    decision: 'approve' | 'decline',
    emit: Emit,
    idem?: GenieIdempotency,
  ): Promise<void> {
    await this.#turn(
      {
        userId,
        conversationId,
        idem,
        emit,
        userText: null,
        validate: (conv) => {
          const pending = conv.state.pending;
          if (!pending || pending.id !== actionId) {
            throw new DomainError(
              'NO_PENDING_ACTION',
              'Nothing is waiting for this approval (it may have been completed, replaced or expired)',
            );
          }
        },
      },
      async ({ conv, turnId, started, safeEmit }) => {
        const state: GenieState = structuredClone(conv.state);
        const pending = state.pending!;
        await this.deps.store.appendUser(
          conv,
          decision === 'approve' ? '(Approved on screen)' : '(Declined on screen)',
        );
        await this.#withSession(userId, conversationId, async (session) => {
          if (decision === 'approve') {
            const { text, policy } = await this.#execute(conv, state, pending, session, safeEmit);
            await this.#finish(conv, state, text, policy, null, turnId, safeEmit, started);
          } else {
            const text = await this.#decline(userId, conversationId, state, safeEmit);
            await this.#finish(conv, state, text, 'A', null, turnId, safeEmit, started);
          }
        });
      },
    );
  }

  /**
   * "Review order" button: prices the current cart with trusted code (no model call) and opens
   * the same approval flow as a model-requested preview. The confirmation id stays in the vault;
   * the browser only gets action handles. Any earlier pending action is superseded.
   */
  async requestPreview(
    userId: string,
    conversationId: string,
    emit: Emit,
    idem?: GenieIdempotency,
  ): Promise<void> {
    await this.#turn(
      { userId, conversationId, idem, emit, userText: null },
      async ({ conv, turnId, started, safeEmit }) => {
        const state: GenieState = structuredClone(conv.state);
        state.pending = null;
        state.clarification = null;
        await this.deps.store.appendUser(conv, '(Review order pressed)');
        await this.#withSession(userId, conversationId, async (session) => {
          await this.#syncLimit(userId, state, session, '');
          if (hasRestrictions(state.restrictions)) {
            const blocked = await this.#restrictionBlock(
              userId,
              state.restrictions,
              await this.#cartDishIds(session),
            );
            if (blocked) {
              state.phase = 'cart_ready';
              const text = `I can't prepare a preview: ${blocked.message}`;
              await this.#finish(conv, state, text, 'D', null, turnId, safeEmit, started);
              return;
            }
          }
          const callId = randomUUID();
          const label = TOOL_LABELS['preview_order'] ?? 'Pricing the order';
          const max = state.limit_inr;
          safeEmit({ type: 'tool-started', call_id: callId, tool: 'preview_order', label });
          const t0 = performance.now();
          const r = await session.callTrusted(
            'preview_order',
            max !== null ? { max_total_inr: max } : {},
          );
          if (!r.ok) {
            safeEmit({
              type: 'tool-failed',
              call_id: callId,
              tool: 'preview_order',
              label,
              code: r.error.code,
              message: r.error.message.slice(0, 300),
            });
            state.phase = 'cart_ready';
            const text = `I couldn't prepare a preview: ${r.error.message}`;
            await this.#finish(conv, state, text, 'D', null, turnId, safeEmit, started);
            return;
          }
          safeEmit({
            type: 'tool-completed',
            call_id: callId,
            tool: 'preview_order',
            label,
            duration_ms: Math.round(performance.now() - t0),
            summary: summarize('preview_order', r.data),
          });
          // This path is driven by the app's own button, so the reply points at the card the
          // app renders from the structured event instead of repeating it in prose.
          const ready = r.data['status'] === 'ready';
          const offered = ready
            ? await this.#offerFinal(conv, state, r.data, session, safeEmit)
            : this.#offerApprovals(conv, state, r.data, max, safeEmit);
          const text = !offered
            ? ready
              ? 'Here is your order preview.'
              : 'This order needs your approval first.'
            : ready
              ? 'Here is your order preview. Check it, then confirm or decline on the card.'
              : 'This order needs your approval first. Approve or decline it on the card; the final preview comes after.';
          await this.#finish(conv, state, text, 'F', null, turnId, safeEmit, started);
        });
      },
    );
  }

  // ─── Turn runner (V2.3) ───────────────────────────────────────────────────────────────

  /**
   * Runs one turn (a message, an approval or a preview) under a renewable conversation lease:
   *  1. acquire the lease (fencing token + epoch);
   *  2. with an Idempotency-Key, answer a known key from its record and never run it again: a
   *     completed one is replayed, and one whose turn died is reported as interrupted;
   *  3. claim the key and append the user message in one fenced transaction;
   *  4. run the turn with every write fenced by the lease, renewing it while it runs;
   *  5. the turn's final commit (reply, state and idempotency outcome) is one fenced transaction.
   * A lost lease aborts the turn; anything it then tries to write is refused.
   */
  async #turn(
    opts: {
      userId: string;
      conversationId: string;
      idem: GenieIdempotency | undefined;
      emit: Emit;
      /** The user message to append (null: the body appends its own). */
      userText: string | null;
      signal?: AbortSignal;
      /** Checks run under the lease before anything is written (no idempotency record). */
      validate?: (conv: LockedConversation) => void;
    },
    body: (ctx: {
      conv: LockedConversation;
      turnId: string;
      started: number;
      safeEmit: Emit;
      signal: AbortSignal;
    }) => Promise<void>,
  ): Promise<void> {
    const { userId, conversationId, idem } = opts;
    const safeEmit = guard(opts.emit);
    const claim: IdempotencyClaim | null = idem
      ? { userId, scope: idem.scope, keyHash: idem.keyHash, requestHash: idem.requestHash }
      : null;
    const leaseMs = this.deps.limits.leaseMs ?? DEFAULT_LIMITS.leaseMs!;
    let conv: LockedConversation;
    try {
      conv = await this.deps.store.lock(userId, conversationId, leaseMs);
    } catch (error) {
      // Busy: the same request may be the one running (a client retry while it streams).
      if (claim && error instanceof DomainError && error.reason === 'CONVERSATION_BUSY') {
        const row = await this.deps.store.findRequest(claim);
        if (row && row.requestHash.equals(claim.requestHash)) {
          if (row.status !== 'in_progress' && row.response) {
            this.#replay(row, safeEmit);
            return;
          }
          throw new DomainError(
            'IDEMPOTENCY_IN_PROGRESS',
            'Genie is still working on this request. Retry shortly to get its reply.',
          );
        }
      }
      throw error;
    }

    const lease = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, lease.signal]) : lease.signal;
    const stopHeartbeat = this.#heartbeat(conv, leaseMs, lease);
    const turnId = randomUUID();
    const run: TurnRun = { claim: null, events: [], finished: false };
    const recordingEmit: Emit = (e) => {
      run.events.push(e);
      safeEmit(e);
    };
    try {
      if (claim) {
        const row = await this.deps.store.findRequest(claim);
        if (row) {
          if (!row.requestHash.equals(claim.requestHash)) throw keyReused();
          await this.#answerKnown(conv, claim, row, safeEmit);
          return;
        }
      }
      opts.validate?.(conv);
      const startedTurn = await this.deps.store.startTurn(conv, opts.userText ?? '', claim, {
        appendMessage: opts.userText !== null,
      });
      if (startedTurn.existing) {
        // Claimed concurrently through another conversation or after expiry: same rules.
        if (!startedTurn.existing.requestHash.equals(claim!.requestHash)) throw keyReused();
        await this.#answerKnown(conv, claim!, startedTurn.existing, safeEmit);
        return;
      }
      run.claim = claim;
      this.#runs.set(conv, run);
      const started = performance.now();
      recordingEmit({ type: 'turn-start', turn_id: turnId, conversation_id: conversationId });
      await runFenced(fenceOf(conv), () =>
        body({ conv, turnId, started, safeEmit: recordingEmit, signal }),
      );
    } catch (error) {
      if (run.claim && !run.finished) {
        // The turn may have done part of its work: record that, so a retry never runs it again.
        const code = error instanceof DomainError ? error.reason : 'INTERNAL_ERROR';
        const message =
          error instanceof DomainError ? error.message : 'Genie hit an unexpected error';
        const events = [
          ...run.events,
          { type: 'error', code, message, recoverable: code !== 'INTERNAL_ERROR' } as GenieEvent,
          { type: 'done', turn_id: turnId, policy: 'A', usage: null } as GenieEvent,
        ];
        await this.deps.store
          .interruptTurn(conv, run.claim, { status: 200, body: { events: bounded(events) } })
          .catch(() => undefined);
      }
      throw error;
    } finally {
      stopHeartbeat();
      this.#runs.delete(conv);
      await this.deps.store.release(conv).catch(() => undefined);
    }
  }

  /**
   * Renews the lease every `leaseMs / 3`. If it can no longer be renewed (taken over, or the
   * database is unreachable until it would expire), or the turn has run for `maxTurnMs`, the
   * turn is cancelled through `abort`. Returns the stop function.
   */
  #heartbeat(conv: LockedConversation, leaseMs: number, abort: AbortController): () => void {
    const every = Math.max(50, Math.floor(leaseMs / 3));
    const maxTurnMs = this.deps.limits.maxTurnMs ?? DEFAULT_LIMITS.maxTurnMs!;
    const startedAt = Date.now();
    let busy = false;
    const timer = setInterval(() => {
      if (busy || abort.signal.aborted) return;
      if (Date.now() - startedAt >= maxTurnMs) {
        this.deps.logger.warn('genie turn cancelled: maximum duration', { max_ms: maxTurnMs });
        abort.abort(new Error('turn exceeded its maximum duration'));
        return;
      }
      busy = true;
      this.deps.store
        .renew(conv, leaseMs)
        .then((ok) => {
          if (!ok) {
            this.deps.logger.warn('genie lease lost', { epoch: conv.lease.epoch });
            abort.abort(new Error('conversation lease lost'));
          }
        })
        .catch(() => {
          // Keep trying while the lease is still valid; stop the turn before it would expire.
          if (this.#clock().getTime() + every >= conv.lease.until.getTime()) {
            abort.abort(new Error('conversation lease could not be renewed'));
          }
        })
        .finally(() => {
          busy = false;
        });
    }, every);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** A known key under our lease: replay its record, or record a dead turn as interrupted. */
  async #answerKnown(
    conv: LockedConversation,
    claim: IdempotencyClaim,
    row: IdempotencyRecord,
    emit: Emit,
  ): Promise<void> {
    if (row.status !== 'in_progress' && row.response) {
      this.#replay(row, emit);
      return;
    }
    // In progress, but we hold the lease: that turn is no longer running (crash or lost lease).
    const turnId = randomUUID();
    const result: StoredOutcome = {
      status: 200,
      body: {
        events: [
          { type: 'turn-start', turn_id: turnId, conversation_id: conv.id },
          {
            type: 'error',
            code: 'REQUEST_INTERRUPTED',
            message:
              'Your earlier request was interrupted before Genie finished, so it was not run again. Some steps may already have been done: check your cart and orders before trying again.',
            recoverable: true,
          },
          { type: 'done', turn_id: turnId, policy: 'A', usage: null },
        ],
      },
    };
    const stored = await this.deps.store.settleAbandoned(conv, claim, result);
    this.#replay({ ...row, response: stored.body }, emit);
  }

  #replay(row: Pick<IdempotencyRecord, 'response'>, emit: Emit): void {
    for (const e of storedEvents(row.response)) emit(e);
  }

  // ─── LLM turn ─────────────────────────────────────────────────────────────────────────

  async #llmTurn(
    conv: LockedConversation,
    state: GenieState,
    message: string,
    session: GenieMcpSession,
    emit: Emit,
    turnId: string,
    started: number,
    clientSignal?: AbortSignal,
    /** A fixed sentence from the limit sync (a refused raise), added to the reply (A1-02). */
    limitNotice: string | null = null,
    /** Restrictions stated in this message that the profile lacks: offered for saving. */
    offer: Restrictions | null = null,
  ): Promise<void> {
    const provider = this.deps.provider;
    if (!provider) return;
    const cap = this.deps.limits.maxConcurrentTurns ?? 8;
    if (this.#activeTurns >= cap) {
      this.deps.logger.warn('genie turn refused: concurrency cap', { cap });
      const busy = 'Genie is answering many people right now. Please try again in a moment.';
      emit({ type: 'error', code: 'PROVIDER_BUSY', message: busy, recoverable: true });
      await this.#finish(conv, state, busy + (limitNotice ?? ''), 'A', null, turnId, emit, started);
      return;
    }
    this.#activeTurns++;
    try {
      await this.#llmTurnSlot(
        conv,
        state,
        message,
        session,
        emit,
        turnId,
        started,
        clientSignal,
        limitNotice,
        provider,
        offer,
      );
    } finally {
      this.#activeTurns--;
    }
  }

  async #llmTurnSlot(
    conv: LockedConversation,
    state: GenieState,
    message: string,
    session: GenieMcpSession,
    emit: Emit,
    turnId: string,
    started: number,
    clientSignal: AbortSignal | undefined,
    limitNotice: string | null,
    provider: GenieProvider,
    offer: Restrictions | null = null,
  ): Promise<void> {
    const ctx: TurnCtx = {
      conv,
      state,
      session,
      emit,
      toolCalls: 0,
      toolMs: 0,
      mutated: false,
      cart: null,
      refusal: null,
      safetyRejection: false,
      emptySearch: false,
      searchResults: 0,
      done: new Map(),
      preview: null,
      approvals: null,
      pending: null,
      recent: [],
      message,
      allergenFacts: new Map(),
      limitRefusal: null,
      restrictionRefusal: null,
      uncertainCart: false,
      writeCalls: 0,
    };

    // Live cart for context (trusted read; not a model tool call).
    let cartSummary: string | null = null;
    let cartLines = 0;
    let defaultBudget: number | null = null;
    const cart = await session.callTrusted('view_cart', {});
    if (cart.ok) {
      collectAllergenFacts(cart.data, ctx.allergenFacts);
      const view = cartView(cart.data);
      if (view) {
        emit({ type: 'cart-updated', cart: view });
        cartLines = view.lines.length;
        defaultBudget = view.default_budget_inr;
        state.cart_version = cartVersionOf(cart.data);
        cartSummary =
          view.lines.length === 0
            ? 'empty'
            : `${view.restaurant?.name ?? ''} (${view.restaurant?.id ?? ''}): ${view.lines
                .map((l) => {
                  // Recorded allergens from the catalogue, so the model's context has them (V-002).
                  const rec = ctx.allergenFacts.get(l.dish_id)?.allergens ?? [];
                  const contains = rec.length ? ` (contains, recorded: ${rec.join(', ')})` : '';
                  return `${l.quantity}× ${l.name} [${l.dish_id}] ₹${l.line_total_inr}${contains}`;
                })
                .join(', ')}; subtotal ₹${view.subtotal_inr}`;
      }
    }

    const basePre = prePolicy({ message, cartLines, hasRecentItems: state.recent.length > 0 });
    const lang = replyLang(message);
    const extra = [
      hindiQuantityHint(message, lang === 'hinglish'),
      replyLanguageHint(lang, message),
    ].filter(Boolean);
    const pre = extra.length
      ? { ...basePre, hint: [basePre.hint, ...extra].filter(Boolean).join(' ') }
      : basePre;
    let picks: string[] = [];
    if (this.deps.suggest && wantsSuggestions(message)) {
      try {
        picks = suggestionLines(await this.deps.suggest(conv.userId));
      } catch (error) {
        this.deps.logger.warn('genie suggestions unavailable', { error: describe(error) });
      }
    }
    const history = await this.deps.store.context(conv.id, this.deps.limits.contextMessages);
    const messages: ModelMessage[] = history.map((m) =>
      m.role === 'user'
        ? { role: 'user', content: m.content }
        : { role: 'assistant', content: m.content },
    );

    const timeout = AbortSignal.timeout(this.deps.limits.turnTimeoutMs);
    const abortSignal = clientSignal ? AbortSignal.any([clientSignal, timeout]) : timeout;
    const llmStarted = performance.now();
    let text = '';
    let raw = 0; // model characters received (before the allergen-claim gate)
    // A1-05: complete sentences only reach the screen, speech and history, after the check.
    const gate = new AllergenClaimGate(() => ctx.allergenFacts, replyLang(message));
    let inputTokens: number | null = 0;
    let outputTokens: number | null = 0;
    let modelCalls = 0;
    let failure = null as { code: string; message: string } | null; // set inside attempt()

    const chain = modelChain(provider);
    let active = chain[0] as (typeof chain)[number];
    const attempt = async (): Promise<void> => {
      failure = null;
      try {
        const result = streamText({
          model: active.model,
          instructions:
            SYSTEM_PROMPT + turnContext(state, cartSummary, pre.hint, defaultBudget, picks),
          messages,
          tools: this.#tools(ctx, active.provider === 'groq'),
          stopWhen: [isStepCount(this.deps.limits.maxSteps), hasToolCall('preview_order')],
          maxOutputTokens: this.deps.limits.maxOutputTokens,
          // SDK retries replay only the failed model request (never a tool call) and honour the
          // provider's retry-after. Groq's free tier allows 8K tokens/min, so one ordering turn
          // (3–4 requests of ~3K tokens) often waits for the window: allow a few more retries there.
          maxRetries: active.provider === 'groq' ? GROQ_MAX_RETRIES : 1,
          temperature: 0.2,
          abortSignal,
        });
        for await (const part of result.fullStream) {
          if (part.type === 'text-delta') {
            raw += part.text.length;
            const shown = gate.push(part.text);
            if (shown) {
              text += shown;
              emit({ type: 'text-delta', text: shown });
            }
          } else if (part.type === 'error') {
            const f = classifyProviderError(part.error, this.#clock(), active.provider);
            failure = { code: f.code, message: f.message };
            if (f.daily) this.#markExhausted(active);
            this.deps.logger.warn('genie provider error', {
              model: active.modelId,
              code: f.code,
              ...f.detail,
              error: describe(part.error),
            });
          } else if (part.type === 'abort') {
            failure = timeout.aborted
              ? { code: 'TIMEOUT', message: 'Genie took too long to answer.' }
              : { code: 'CANCELLED', message: 'The request was stopped.' };
          } else if (part.type === 'finish-step') {
            // Summed per completed model call, so a turn cut short still reports what the
            // provider actually counted; a step without reported usage makes the total unknown.
            modelCalls++;
            const i = part.usage.inputTokens;
            const o = part.usage.outputTokens;
            inputTokens = i === undefined || inputTokens === null ? null : inputTokens + i;
            outputTokens = o === undefined || outputTokens === null ? null : outputTokens + o;
          }
        }
      } catch (error) {
        if (abortSignal.aborted) {
          failure = timeout.aborted
            ? { code: 'TIMEOUT', message: 'Genie took too long to answer.' }
            : { code: 'CANCELLED', message: 'The request was stopped.' };
        } else {
          const f = classifyProviderError(error, this.#clock(), active.provider);
          failure = { code: f.code, message: f.message };
          if (f.daily) this.#markExhausted(active);
          this.deps.logger.warn('genie provider failure', {
            model: active.modelId,
            code: f.code,
            ...f.detail,
            error: describe(error),
          });
        }
      }
    };
    // Walk the chain: a model whose daily quota is known to be used up is skipped until it
    // resets; a rate-limited, overloaded or failing model hands the turn to the next one, but
    // only while nothing has been said or done in this turn, so no mutation can repeat.
    const usable = (from: number): number =>
      chain.findIndex((m, i) => i >= from && !this.#exhausted(m));
    let at = usable(0);
    if (at === -1) {
      failure = { code: 'RATE_LIMITED', message: quotaMessageUntil(this.#earliestReset(chain)) };
    } else {
      if (at > 0) {
        this.deps.logger.info('genie skipping exhausted model', {
          from: chain[0]?.modelId,
          to: chain[at]?.modelId,
        });
      }
      active = chain[at] as (typeof chain)[number];
      await attempt();
      const retryable = (f: { code: string } | null): boolean =>
        f !== null &&
        (f.code === 'RATE_LIMITED' || f.code === 'PROVIDER_BUSY' || f.code === 'PROVIDER_ERROR');
      // A1-10: read-only calls (search, menu, cart, tracking) are safe to repeat, so they do not
      // block the fallback; any other call, or any text already shown, does.
      while (retryable(failure) && ctx.writeCalls === 0 && !ctx.pending && raw === 0) {
        const next = usable(at + 1);
        if (next === -1) {
          if (chain.every((m) => this.#exhausted(m))) {
            failure = {
              code: 'RATE_LIMITED',
              message: quotaMessageUntil(this.#earliestReset(chain)),
            };
          }
          break;
        }
        this.deps.logger.info('genie using fallback model', {
          from: `${active.provider}:${active.modelId}`,
          to: `${chain[next]?.provider}:${chain[next]?.modelId}`,
          reason: failure?.code,
        });
        at = next;
        active = chain[at] as (typeof chain)[number];
        await attempt();
      }
    }
    const tail = gate.flush();
    if (tail) {
      text += tail;
      emit({ type: 'text-delta', text: tail });
    }
    if (gate.removed > 0) {
      this.deps.logger.warn('genie allergen claim replaced', {
        turn_id: turnId,
        sentences: gate.removed,
        contradicted: gate.contradicted,
      });
    }
    const llmMs = Math.round(performance.now() - llmStarted);
    if (modelCalls === 0) {
      inputTokens = null; // nothing was reported (never estimated)
      outputTokens = null;
    }

    // Trusted post-processing: create the pending action the user must approve.
    let suffix = '';
    if (ctx.preview && session.heldPreview()) {
      suffix = await this.#offerFinal(
        conv,
        state,
        ctx.preview.data,
        session,
        emit,
        replyLang(message),
      );
    } else if (ctx.approvals) {
      suffix = this.#offerApprovals(
        conv,
        state,
        ctx.approvals.data,
        ctx.approvals.maxTotal,
        emit,
        replyLang(message),
      );
    } else if (ctx.pending) {
      state.pending = ctx.pending;
      emit({
        type: 'confirmation-required',
        action_id: ctx.pending.id,
        kind: ctx.pending.kind === 'cancel_order' ? 'cancel_order' : 'replace_cart',
        message: pendingQuestion(ctx.pending),
      });
      suffix = `\n\n${pendingQuestion(ctx.pending)}`;
    } else if (ctx.mutated && state.phase !== 'order_placed') {
      state.phase = 'browsing';
    }
    if (ctx.recent.length > 0) state.recent = dedupeRecent([...ctx.recent, ...state.recent]);

    // The model's words never stand in for a trusted placement result.
    if (PLACED_CLAIM.test(text)) {
      suffix +=
        '\n\n(Note: nothing has been ordered in this message. Orders are placed only after you confirm the preview.)';
    }
    // A cart change that puts the subtotal above the user's stated hard limit is said at once,
    // from the trusted cart and limit; nothing is changed for them (V-003).
    if (
      ctx.mutated &&
      ctx.cart &&
      ctx.cart.lines.length > 0 &&
      state.limit_inr !== null &&
      ctx.cart.subtotal_inr > state.limit_inr &&
      !ctx.preview &&
      !ctx.approvals
    ) {
      suffix += overLimitNote(ctx.cart.subtotal_inr, state.limit_inr, lang);
    }
    if (limitNotice) suffix += limitNotice;
    // A restriction said only in chat is offered for the profile, where every channel enforces
    // it. The profile changes only on an explicit approval (button or typed), never silently.
    if (offer && !state.pending && this.deps.restrictions?.save) {
      const save: PendingAction = {
        kind: 'save_restrictions',
        id: randomUUID(),
        created_seq: conv.nextSeq,
        allergens: offer.allergens,
        diet: offer.diet,
      };
      state.pending = save;
      emit({
        type: 'confirmation-required',
        action_id: save.id,
        kind: 'save_restrictions',
        message: pendingQuestion(save),
      });
      suffix += `\n\n${pendingQuestion(save)}`;
    }
    // A cart change refused for the limit is stated from the server's reason, whatever the model
    // wrote, so "done, quantity 2" can never stand (A1-02 with V-003).
    if (ctx.restrictionRefusal) {
      suffix +=
        lang === 'hindi'
          ? `\n\n(यह नहीं किया: ${ctx.restrictionRefusal})`
          : lang === 'hinglish'
            ? `\n\n(Yeh nahi kiya: ${ctx.restrictionRefusal})`
            : `\n\n(Not done: ${ctx.restrictionRefusal})`;
    }
    if (ctx.limitRefusal && !ctx.mutated) {
      suffix +=
        lang === 'hindi'
          ? `\n\n(यह बदलाव नहीं हुआ: ${ctx.limitRefusal}. कार्ट पहले जैसा है।)`
          : lang === 'hinglish'
            ? `\n\n(Yeh badlaav nahi hua: ${ctx.limitRefusal}. Cart pehle jaisa hai.)`
            : `\n\n(That change was not made: ${ctx.limitRefusal}. Your cart is unchanged.)`;
    }
    // Nor for the catalogue's recorded allergens: a denied recorded allergen is corrected (V-002).
    const allergenNote = allergenCorrection(text, ctx.allergenFacts, lang);
    if (allergenNote) {
      suffix += allergenNote;
      this.deps.logger.warn('genie allergen claim corrected', { turn_id: turnId });
    }
    const cartNow =
      ctx.mutated && ctx.cart
        ? ctx.cart.lines.length === 0
          ? 'Your cart is now empty.'
          : `Your cart now has ${ctx.cart.lines
              .map((l) => `${l.quantity}× ${l.name}`)
              .join(', ')} (subtotal ₹${ctx.cart.subtotal_inr}).`
        : null;
    if (ctx.uncertainCart && !ctx.mutated && ctx.cart) {
      const now =
        ctx.cart.lines.length === 0
          ? 'your cart is empty'
          : `your cart has ${ctx.cart.lines.map((l) => `${l.quantity}× ${l.name}`).join(', ')} (subtotal ₹${ctx.cart.subtotal_inr})`;
      suffix += `\n\n(I couldn't confirm whether that cart change went through; it was not repeated. Right now ${now}.)`;
    }
    if (failure) {
      emit({ type: 'error', code: failure.code, message: failure.message, recoverable: true });
      if (cartNow) {
        // The reply was cut off after the cart changed: state the real result (trusted view).
        const note = `${text.trim() ? '\n\n' : ''}(${failure.message} ${cartNow})`;
        text += note;
        emit({ type: 'text-delta', text: note });
      } else if (text.trim().length === 0) {
        text = `${failure.message} Your cart is unchanged unless a step above says otherwise; please try again.`;
        emit({ type: 'text-delta', text });
      }
    } else if (text.trim().length === 0 && suffix.length === 0) {
      // The model stopped without words (usually the step limit). Say what really happened,
      // from the trusted cart view, instead of a generic apology.
      text = ctx.refusal
        ? `That step was refused: ${ctx.refusal.message}${cartNow ? ` ${cartNow}` : ''}`
        : cartNow
          ? `${cartNow} Say "check out" when you want to see the final total.`
          : 'Sorry, I could not produce an answer. Please rephrase or try again.';
      emit({ type: 'text-delta', text });
    }
    if (suffix) emit({ type: 'text-delta', text: suffix });

    const trimmed = text.trim();
    const lastLine = trimmed.split('\n').pop() ?? '';
    state.clarification = !ctx.mutated ? clarifyingQuestion(trimmed, lastLine, ctx) : null;
    if (state.clarification) emit({ type: 'clarification', question: state.clarification });
    const policy = classifyOutcome({
      pre: pre.category,
      previewShown: state.pending?.kind === 'final_order' || state.pending?.kind === 'approvals',
      approvalShown: state.pending?.kind === 'approvals',
      safetyRejection: ctx.safetyRejection,
      emptySearch: ctx.emptySearch,
      searchResults: ctx.searchResults,
      finalText: trimmed,
      mutated: ctx.mutated,
    });
    const usage: UsageView = {
      provider: active.provider,
      model: active.modelId,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      tool_calls: ctx.toolCalls,
      model_calls: modelCalls,
      provider_ms: Math.max(0, llmMs - Math.round(ctx.toolMs)),
      total_ms: Math.round(performance.now() - started),
      estimated_cost_usd: estimateCostUsd(active.modelId, inputTokens, outputTokens, this.#clock()),
    };
    await this.#finish(conv, state, text + suffix, policy, usage, turnId, emit, started, true);
  }

  /** The model's tool set: 7 MCP tools with trusted-only arguments removed from the schemas. */
  #exhausted(m: { provider: string; modelId: string }): boolean {
    const until = this.#exhaustedUntil.get(`${m.provider}:${m.modelId}`);
    return until !== undefined && this.#clock().getTime() < until;
  }

  #earliestReset(chain: { provider: string; modelId: string }[]): Date {
    const times = chain.map((m) => this.#exhaustedUntil.get(`${m.provider}:${m.modelId}`) ?? 0);
    return new Date(Math.min(...times));
  }

  /**
   * Gemini free-tier daily quotas reset at Pacific midnight. Other providers' daily windows
   * are not documented as calendar days, so they are retried after an hour.
   */
  #markExhausted(m: { provider: string; modelId: string }): void {
    const now = this.#clock();
    const until =
      m.provider === 'google' || m.provider === 'mock'
        ? nextPacificMidnight(now)
        : new Date(now.getTime() + 3_600_000);
    this.#exhaustedUntil.set(`${m.provider}:${m.modelId}`, until.getTime());
    this.deps.logger.warn('genie model daily quota exhausted', {
      model: `${m.provider}:${m.modelId}`,
      until: until.toISOString(),
    });
  }

  #tools(ctx: TurnCtx, nullableOptionals = false): ToolSet {
    const out: ToolSet = {};
    for (const def of ctx.session.modelTools()) {
      const schema = modelSchema(def);
      out[def.name] = tool({
        description: def.description,
        inputSchema: jsonSchema<Record<string, unknown>>(
          nullableOptionals ? withNullableOptionals(schema) : schema,
        ),
        execute: async (input, { abortSignal }) =>
          this.#runTool(ctx, def.name, withoutNulls(input), abortSignal),
      });
    }
    return out;
  }

  async #runTool(
    ctx: TurnCtx,
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const callId = randomUUID();
    const label = TOOL_LABELS[name] ?? name;
    if (ctx.toolCalls >= this.deps.limits.maxToolCalls) {
      return toolError(
        'TOOL_BUDGET_EXCEEDED',
        'Too many tool calls this turn.',
        'Answer the user with what you have.',
      );
    }
    ctx.toolCalls++;
    if (!READ_ONLY.has(name)) ctx.writeCalls++;
    const started = performance.now();
    const args = this.#enforce(ctx, name, { ...(input ?? {}) });
    ctx.emit({ type: 'tool-started', call_id: callId, tool: name, label, args: traceArgs(args) });

    // Consequential: the user must confirm a cancellation; nothing is sent to MCP now.
    if (name === 'cancel_order') {
      const orderId = typeof args['order_id'] === 'string' ? args['order_id'] : '';
      if (!/^ord_[A-Za-z0-9_-]{16,40}$/.test(orderId)) {
        ctx.emit({
          type: 'tool-failed',
          call_id: callId,
          tool: name,
          label,
          code: 'VALIDATION_ERROR',
          message: 'Unknown order id',
        });
        return toolError(
          'VALIDATION_ERROR',
          'order_id must be an order id from track_order.',
          'Call track_order first.',
        );
      }
      ctx.pending = {
        kind: 'cancel_order',
        id: randomUUID(),
        created_seq: ctx.conv.nextSeq,
        order_id: orderId,
        reason: typeof args['reason'] === 'string' ? args['reason'].slice(0, 200) : null,
      };
      ctx.emit({
        type: 'tool-completed',
        call_id: callId,
        tool: name,
        label,
        duration_ms: 0,
        summary: 'Waiting for the user to confirm',
      });
      return {
        status: 'confirmation_required',
        message:
          'Nothing was cancelled yet. The app now asks the user to confirm the cancellation (reply yes to cancel, no to keep the order). Tell the user that.',
      };
    }

    // A1-04: restrictions stated in this conversation are checked before the change is sent.
    if (
      (name === 'add_to_cart' || name === 'preview_order') &&
      hasRestrictions(ctx.state.restrictions)
    ) {
      const ids =
        name === 'add_to_cart'
          ? [typeof args['dish_id'] === 'string' ? args['dish_id'] : '']
          : await this.#cartDishIds(ctx.session);
      const blocked = await this.#restrictionBlock(ctx.conv.userId, ctx.state.restrictions, ids);
      if (blocked) {
        ctx.emit({
          type: 'tool-failed',
          call_id: callId,
          tool: name,
          label,
          code: blocked.code,
          message: blocked.message,
        });
        ctx.safetyRejection = true;
        ctx.refusal = { tool: name, message: blocked.message };
        ctx.restrictionRefusal = blocked.message;
        return toolError(
          blocked.code,
          blocked.message,
          'This restriction was stated by the user in this conversation and cannot be overridden or approved. Offer a dish that fits it, or ask the user to change the cart.',
        );
      }
    }

    const key = `${name}:${JSON.stringify(args)}`;
    const earlier = READ_ONLY.has(name) ? undefined : ctx.done.get(key);
    if (earlier) {
      const result = await earlier;
      ctx.emit({
        type: 'tool-completed',
        call_id: callId,
        tool: name,
        label,
        duration_ms: 0,
        summary: 'Already done this turn',
      });
      return {
        note: 'This exact change was already requested in this turn; it was not repeated.',
        result,
      };
    }

    let release: (v: unknown) => void = () => undefined;
    if (!READ_ONLY.has(name)) {
      // Registered before the call so a parallel identical call waits instead of repeating it.
      ctx.done.set(key, new Promise((resolve) => (release = resolve)));
    }
    let outcome: ToolOutcome;
    try {
      outcome = await ctx.session.callModelTool(name, args, signal);
    } catch (error) {
      release(null);
      throw error;
    }
    release(outcome.ok ? outcome.data : { error: outcome.error });
    if (
      !outcome.ok &&
      READ_ONLY.has(name) &&
      UNCERTAIN.has(outcome.error.code) &&
      !signal?.aborted
    ) {
      outcome = await ctx.session.callModelTool(name, args, signal); // reads are safe to retry once
    }
    const ms = performance.now() - started;
    ctx.toolMs += ms;

    if (!outcome.ok) return this.#toolFailed(ctx, name, args, outcome, callId, label);

    const data = outcome.data;
    if (
      (name === 'search_restaurants' || name === 'get_menu') &&
      hasRestrictions(ctx.state.restrictions)
    ) {
      await this.#markRestricted(ctx.conv.userId, ctx.state.restrictions, data);
    }
    // A1-12: a dish priced above the stated limit cannot be added (the server refuses it), so a
    // menu does not offer it either, as searches already do through max_price_inr.
    if (name === 'get_menu' && ctx.state.limit_inr !== null)
      markOverLimit(data, ctx.state.limit_inr);
    collectAllergenFacts(data, ctx.allergenFacts);
    ctx.emit({
      type: 'tool-completed',
      call_id: callId,
      tool: name,
      label,
      duration_ms: Math.round(ms),
      summary: summarize(name, data),
    });
    switch (name) {
      case 'search_restaurants': {
        const n = searchCount(data);
        ctx.searchResults += n;
        if (n === 0) ctx.emptySearch = true;
        ctx.recent.push(...recentItems(name, data));
        const dishes = dishCards(name, data);
        if (dishes.length) ctx.emit({ type: 'dishes', call_id: callId, source: name, dishes });
        break;
      }
      case 'get_menu': {
        ctx.recent.push(...recentItems(name, data));
        const dishes = dishCards(name, data);
        if (dishes.length) ctx.emit({ type: 'dishes', call_id: callId, source: name, dishes });
        break;
      }
      case 'add_to_cart':
      case 'view_cart': {
        const view = cartView(data);
        if (view) {
          ctx.cart = view;
          ctx.emit({ type: 'cart-updated', cart: view });
        }
        ctx.state.cart_version = cartVersionOf(data);
        if (name === 'add_to_cart') {
          ctx.mutated = true;
          ctx.preview = null; // a cart change invalidates a preview from earlier in this turn
          ctx.approvals = null;
        }
        break;
      }
      case 'preview_order': {
        if (data['status'] === 'ready') {
          ctx.preview = { data };
          ctx.approvals = null;
          return {
            ...data,
            instructions:
              'The app now shows this exact preview to the user with a Confirm button. Summarise the total and ETA in one or two sentences and ask them to confirm; do not call more tools.',
          };
        }
        ctx.preview = null;
        ctx.approvals = {
          data,
          maxTotal: typeof args['max_total_inr'] === 'number' ? args['max_total_inr'] : null,
        };
        return {
          ...data,
          instructions:
            'The app now shows each required approval to the user, one at a time. Explain the reason briefly and wait; you cannot approve it and must not call preview_order again this turn.',
        };
      }
      case 'track_order':
        if (typeof data['order_id'] === 'string') ctx.state.last_order_id = data['order_id'];
        if (typeof data['order_id'] === 'string' && typeof data['status'] === 'string') {
          ctx.emit({ type: 'order-updated', order_id: data['order_id'], status: data['status'] });
        }
        break;
    }
    return data;
  }

  async #toolFailed(
    ctx: TurnCtx,
    name: string,
    args: Record<string, unknown>,
    outcome: Extract<ToolOutcome, { ok: false }>,
    callId: string,
    label: string,
  ): Promise<unknown> {
    const { error } = outcome;
    // Switching restaurants: never clear the cart on the model's say-so; ask the user.
    if (name === 'add_to_cart' && error.code === 'CART_RESTAURANT_CONFLICT') {
      const dishId = typeof args['dish_id'] === 'string' ? args['dish_id'] : '';
      const qty =
        typeof args['quantity'] === 'number' && args['quantity'] > 0 ? args['quantity'] : 1;
      if (/^D[0-9]{4}$/.test(dishId)) {
        const current = await ctx.session.callTrusted('view_cart', {});
        const askedVersion = current.ok ? cartVersionOf(current.data) : null;
        const currentName =
          current.ok && cartView(current.data)?.restaurant?.name
            ? (cartView(current.data)?.restaurant?.name ?? 'another restaurant')
            : 'another restaurant';
        ctx.pending = {
          kind: 'replace_cart',
          id: randomUUID(),
          created_seq: ctx.conv.nextSeq,
          dish_id: dishId,
          quantity: Math.min(qty, 20),
          current_restaurant: currentName.slice(0, 120),
          cart_version: askedVersion,
        };
        ctx.emit({
          type: 'tool-completed',
          call_id: callId,
          tool: name,
          label,
          duration_ms: 0,
          summary: 'Needs the user to confirm replacing the cart',
        });
        return {
          status: 'confirmation_required',
          message: `Nothing changed yet. The cart holds items from ${currentName}; the app asks the user whether to replace the cart with this dish. Tell the user that and wait.`,
        };
      }
    }
    ctx.emit({
      type: 'tool-failed',
      call_id: callId,
      tool: name,
      label,
      code: error.code,
      message: error.message.slice(0, 300),
    });
    if (SAFETY_CODES.has(error.code)) ctx.safetyRejection = true;
    ctx.refusal = { tool: name, message: error.message.slice(0, 300) };
    if (name === 'add_to_cart' && error.code === 'BUDGET_EXCEEDED')
      ctx.limitRefusal = error.message.slice(0, 300);
    // A mutation with an unknown outcome is never retried blindly: report the real state.
    if (!READ_ONLY.has(name) && UNCERTAIN.has(error.code)) {
      const cart = await ctx.session.callTrusted('view_cart', {});
      if (cart.ok) {
        const view = cartView(cart.data);
        if (view) {
          ctx.emit({ type: 'cart-updated', cart: view });
          ctx.cart = view;
          ctx.uncertainCart = true; // A1-06: the reply states the real cart, whatever the model says
        }
      }
      return {
        error: {
          ...error,
          next_action:
            'The outcome is uncertain. The current cart is attached; tell the user and do not repeat the change automatically.',
        },
        current_cart: cart.ok ? cart.data : null,
      };
    }
    return { error };
  }

  /** Code-enforced limits on model arguments (the server enforces them again). */
  #enforce(ctx: TurnCtx, name: string, args: Record<string, unknown>): Record<string, unknown> {
    for (const k of TRUSTED_ONLY_ARGS[name] ?? []) delete args[k];
    // Searches always use the profile's delivery city. A city the user did not name in this
    // message is a model guess: drop it so the server applies the delivery city (M6 eval: 17%
    // of searches failed with OUT_OF_DELIVERY_AREA on a guessed city). A city the user named is
    // kept, so the server can explain that it cannot deliver there.
    if (
      name === 'search_restaurants' &&
      typeof args['city'] === 'string' &&
      !userNamedCity(ctx.message, args['city'])
    ) {
      delete args['city'];
    }
    const r = ctx.state.restrictions;
    if (name === 'search_restaurants' && hasRestrictions(r)) {
      // A1-04: conversation restrictions narrow every search (the server merges them with the
      // profile and can only tighten).
      const asked = Array.isArray(args['exclude_allergens'])
        ? (args['exclude_allergens'] as unknown[]).filter((a): a is string => typeof a === 'string')
        : [];
      if (r.allergens.length)
        args['exclude_allergens'] = [...new Set([...asked, ...r.allergens])].slice(0, 20);
      const dietAsked = args['diet_filter'];
      if (
        r.diet &&
        !(
          (dietAsked === 'veg' || dietAsked === 'jain' || dietAsked === 'eggetarian') &&
          !stricterThan(r.diet, dietAsked)
        )
      )
        args['diet_filter'] = r.diet;
    }
    const limit = ctx.state.limit_inr;
    if (limit !== null) {
      if (name === 'search_restaurants') {
        const asked = typeof args['max_price_inr'] === 'number' ? args['max_price_inr'] : limit;
        args['max_price_inr'] = Math.min(asked, limit);
      }
      if (name === 'preview_order') {
        const asked = typeof args['max_total_inr'] === 'number' ? args['max_total_inr'] : limit;
        args['max_total_inr'] = Math.min(asked, limit);
      }
    }
    return args;
  }

  // ─── Pending actions ──────────────────────────────────────────────────────────────────

  async #offerFinal(
    conv: LockedConversation,
    state: GenieState,
    data: Record<string, unknown>,
    session: GenieMcpSession,
    emit: Emit,
    lang: ReplyLang = 'en',
  ): Promise<string> {
    const held = session.heldPreview();
    if (!held) return '';
    // V2.2: the confirmation's row id goes into state, so its outcome can always be looked up
    // (K-01). Without it, no approvable preview is offered.
    const ref = await this.deps.outcomes.ref(conv.userId, held.confirmationId);
    if (!ref) {
      throw new DomainError('SERVICE_UNAVAILABLE', 'The order preview could not be prepared');
    }
    const id = randomUUID();
    const expiresAtMs = Date.parse(held.expiresAt);
    const view = previewView(data);
    await this.deps.vault.put({
      userId: conv.userId,
      conversationId: conv.id,
      actionId: id,
      confirmationRef: ref,
      held,
      view,
      expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : this.#clock().getTime() + 600_000,
    });
    state.pending = {
      kind: 'final_order',
      id,
      created_seq: conv.nextSeq,
      total_inr: view.total_inr,
      expires_at: held.expiresAt,
      cart_version: held.cartVersion,
      confirmation_ref: ref,
    };
    state.phase = 'awaiting_final_confirmation';
    emit({ type: 'preview', action_id: id, preview: view });
    emit({ type: 'state', phase: state.phase });
    if (lang === 'hindi')
      return `\n\nकुल ₹${view.total_inr}, ${view.restaurant.name} से; अनुमानित डिलीवरी लगभग ${view.eta_minutes} मिनट में (simulated delivery)। ऑर्डर करने के लिए "हाँ" लिखें या Confirm दबाएँ; कुछ और लिखने पर ऑर्डर नहीं होगा।`;
    if (lang === 'hinglish')
      return `\n\nOrder total ₹${view.total_inr}, ${view.restaurant.name} se; delivery lagbhag ${view.eta_minutes} minute mein (simulated delivery). Place karne ke liye "haan" likhiye ya Confirm dabaiye; kuch aur likhne par order place nahi hoga.`;
    return `\n\nOrder total ₹${view.total_inr} from ${view.restaurant.name}, estimated delivery in about ${view.eta_minutes} minutes (simulated delivery). Reply "yes" or press Confirm to place it; anything else keeps it unplaced.`;
  }

  #offerApprovals(
    conv: LockedConversation,
    state: GenieState,
    data: Record<string, unknown>,
    maxTotal: number | null,
    emit: Emit,
    lang: ReplyLang = 'en',
  ): string {
    const required = Array.isArray(data['required_approvals'])
      ? (data['required_approvals'] as { code: string; message: string; acknowledged: boolean }[])
      : [];
    const remaining = required
      .filter(
        (r) =>
          !r.acknowledged &&
          (r.code === 'over_default_budget' || r.code === 'high_value_over_2000'),
      )
      .map((r) => ({
        code: r.code as 'over_default_budget' | 'high_value_over_2000',
        message: String(r.message).slice(0, 300),
      }));
    const first = remaining[0];
    if (!first) return '';
    const total = typeof data['total_inr'] === 'number' ? data['total_inr'] : 0;
    const pending: PendingAction = {
      kind: 'approvals',
      id: randomUUID(),
      created_seq: conv.nextSeq,
      total_inr: total,
      remaining,
      approved: [],
      max_total_inr: maxTotal,
      cart_version: cartVersionOf(data),
    };
    state.pending = pending;
    state.phase = 'additional_approval_required';
    emit({
      type: 'approval-required',
      action_id: pending.id,
      challenge: first,
      total_inr: total,
      remaining: remaining.length,
    });
    emit({ type: 'state', phase: state.phase });
    if (lang === 'hindi')
      return `\n\nमंज़ूरी चाहिए (${remaining.length === 1 ? 'एक चरण' : `${remaining.length} चरण`}): ${first.message} कुल ₹${total}। आगे बढ़ने के लिए "हाँ" लिखें या Approve दबाएँ; कुछ और लिखने पर यहीं रुकेगा।`;
    if (lang === 'hinglish')
      return `\n\nApproval chahiye (${remaining.length === 1 ? 'ek step' : `${remaining.length} steps`}): ${first.message} Order total ₹${total}. Aage badhne ke liye "haan" likhiye ya Approve dabaiye; kuch aur likhne par yahin ruk jayega.`;
    return `\n\nApproval needed (${remaining.length === 1 ? 'one step' : `${remaining.length} steps`}): ${first.message} Order total ₹${total}. Reply "yes" or press Approve to continue; anything else stops here.`;
  }

  /** Runs the approved action with trusted code. */
  async #execute(
    conv: LockedConversation,
    state: GenieState,
    pending: PendingAction,
    session: GenieMcpSession,
    emit: Emit,
  ): Promise<{ text: string; policy: PolicyCategory }> {
    state.pending = null;
    state.clarification = null;
    switch (pending.kind) {
      case 'final_order':
        return { text: await this.#place(conv, state, pending, session, emit), policy: 'F' };
      case 'approvals':
        return { text: await this.#acknowledge(conv, state, pending, session, emit), policy: 'F' };
      case 'save_restrictions': {
        const save = this.deps.restrictions?.save;
        if (!save) {
          return {
            text: 'I could not save that here, so your profile is unchanged. Add it in Settings; I still apply it in this conversation.',
            policy: 'A',
          };
        }
        try {
          await save(conv.userId, { allergens: pending.allergens, diet: pending.diet });
        } catch (error) {
          this.deps.logger.warn('genie restriction save failed', { error: describe(error) });
          return {
            text: 'Saving to your profile failed, so your profile may be unchanged. Please check Settings; I still apply it in this conversation.',
            policy: 'A',
          };
        }
        return {
          text: `Saved to your profile: ${restrictionLabel(pending)}. Every order now checks it: this conversation, other conversations, the cart panel and MCP clients.`,
          policy: 'A',
        };
      }
      case 'cancel_order': {
        const callId = randomUUID();
        emit({
          type: 'tool-started',
          call_id: callId,
          tool: 'cancel_order',
          label: TOOL_LABELS['cancel_order'] ?? '',
        });
        const r = await session.callTrusted('cancel_order', {
          order_id: pending.order_id,
          ...(pending.reason ? { reason: pending.reason } : {}),
        });
        if (!r.ok) {
          emit({
            type: 'tool-failed',
            call_id: callId,
            tool: 'cancel_order',
            label: 'Cancelling',
            code: r.error.code,
            message: r.error.message.slice(0, 300),
          });
          return {
            text:
              r.error.code === 'CANCEL_NOT_ALLOWED'
                ? `I couldn't cancel order ${pending.order_id}: ${r.error.message}`
                : `The cancellation did not go through (${r.error.code}). Ask me to track the order to see its current status.`,
            policy: 'D',
          };
        }
        const orderRec = (r.data['order'] ?? {}) as Record<string, unknown>;
        const status = strOr(orderRec['status'], strOr(r.data['status'], 'CANCELLED'));
        emit({
          type: 'tool-completed',
          call_id: callId,
          tool: 'cancel_order',
          label: 'Cancelling',
          duration_ms: 0,
          summary: `Status ${status}`,
        });
        emit({ type: 'order-updated', order_id: pending.order_id, status });
        state.phase = 'cancelled_or_failed';
        emit({ type: 'state', phase: state.phase });
        return {
          text: `Order ${pending.order_id} is cancelled (simulated order; nothing was charged).`,
          policy: 'A',
        };
      }
      case 'replace_cart': {
        const callId = randomUUID();
        emit({
          type: 'tool-started',
          call_id: callId,
          tool: 'add_to_cart',
          label: TOOL_LABELS['add_to_cart'] ?? '',
        });
        // A1-07: the replacement applies only to the cart the user was asked about, checked
        // atomically under the cart's row lock (trusted path). Without that binding it is refused.
        const r: ToolOutcome =
          this.deps.replaceCart && pending.cart_version !== null
            ? await this.deps
                .replaceCart(conv.userId, pending.dish_id, pending.quantity, pending.cart_version)
                .then(
                  (data): ToolOutcome => ({ ok: true, data }),
                  (error: unknown): ToolOutcome => ({
                    ok: false,
                    error: {
                      code: error instanceof DomainError ? error.reason : 'INTERNAL_ERROR',
                      message:
                        error instanceof DomainError
                          ? error.message
                          : 'The cart could not be updated.',
                      retryable: false,
                      next_action: 'Tell the user.',
                    },
                  }),
                )
            : {
                ok: false,
                error: {
                  code: 'PREVIEW_STALE',
                  message: 'This request was not tied to a known cart, so nothing was changed.',
                  retryable: false,
                  next_action: 'Ask again.',
                },
              };
        if (!r.ok && r.error.code === 'PREVIEW_STALE') {
          emit({
            type: 'tool-failed',
            call_id: callId,
            tool: 'add_to_cart',
            label: 'Updating the cart',
            code: r.error.code,
            message: r.error.message.slice(0, 300),
          });
          const now = await session.callTrusted('view_cart', {});
          const view = now.ok ? cartView(now.data) : null;
          if (view) emit({ type: 'cart-updated', cart: view });
          state.phase = 'browsing';
          emit({ type: 'state', phase: state.phase });
          return {
            text: 'Your cart changed after I asked, so I did not replace it; nothing was removed. Check your cart and ask again if you still want to switch.',
            policy: 'D',
          };
        }
        if (!r.ok) {
          emit({
            type: 'tool-failed',
            call_id: callId,
            tool: 'add_to_cart',
            label: 'Updating the cart',
            code: r.error.code,
            message: r.error.message.slice(0, 300),
          });
          return { text: `I couldn't replace the cart: ${r.error.message}`, policy: 'D' };
        }
        emit({
          type: 'tool-completed',
          call_id: callId,
          tool: 'add_to_cart',
          label: 'Updating the cart',
          duration_ms: 0,
          summary: summarize('add_to_cart', r.data),
        });
        const view = cartView(r.data);
        if (view) emit({ type: 'cart-updated', cart: view });
        state.cart_version = cartVersionOf(r.data);
        state.phase = 'browsing';
        emit({ type: 'state', phase: state.phase });
        const line = view?.lines.find((l) => l.dish_id === pending.dish_id);
        return {
          text: `Done: the cart now has ${line ? `${line.quantity}× ${line.name}` : pending.dish_id} from ${view?.restaurant?.name ?? 'the new restaurant'} (the previous items were removed). Subtotal ₹${view?.subtotal_inr ?? 0}.`,
          policy: 'A',
        };
      }
    }
  }

  async #place(
    conv: LockedConversation,
    state: GenieState,
    pending: Extract<PendingAction, { kind: 'final_order' }>,
    session: GenieMcpSession,
    emit: Emit,
  ): Promise<string> {
    const entry = await this.deps.vault.take(conv.userId, conv.id, pending.id);
    if (!entry) {
      // The held confirmation is gone (a restart without the durable vault, expiry, or an
      // unreadable entry). The database says what became of it; nothing is placed from here.
      const o = await this.#outcome(conv.userId, pending, true);
      if (o.kind === 'placed') return this.#reportPlaced(state, o.order, emit, 'recovered');
      if (o.kind === 'unknown') return this.#reportUnknown(state, emit);
      state.phase = 'preview_invalidated';
      emit({ type: 'state', phase: state.phase });
      emit({
        type: 'error',
        code: 'PREVIEW_EXPIRED',
        message: 'That preview is no longer valid.',
        recoverable: true,
      });
      return 'That order preview has expired or is no longer valid, so nothing was ordered. Say "checkout" and I will prepare a fresh preview.';
    }
    if (hasRestrictions(state.restrictions)) {
      const blocked = await this.#restrictionBlock(
        conv.userId,
        state.restrictions,
        await this.#cartDishIds(session),
      );
      if (blocked) {
        // An earlier attempt with an unknown outcome may have placed it: ask before saying no.
        const o = await this.#outcome(conv.userId, pending, true);
        if (o.kind === 'placed') return this.#reportPlaced(state, o.order, emit, 'recovered');
        if (o.kind === 'unknown') {
          return `${this.#reportUnknown(state, emit)} I won't place it again now: ${blocked.message}`;
        }
        state.phase = 'preview_invalidated';
        emit({ type: 'state', phase: state.phase });
        return `Nothing was ordered: ${blocked.message}`;
      }
    }
    state.phase = 'placing_order';
    emit({ type: 'state', phase: state.phase });
    const callId = randomUUID();
    emit({
      type: 'tool-started',
      call_id: callId,
      tool: 'place_order',
      label: 'Placing the order',
    });
    let r = await session.placeApproved(entry.held.previewId);
    if (!r.ok && UNCERTAIN.has(r.error.code)) {
      // place_order is idempotent per confirmation id: a retry returns the same order.
      r = await session.placeApproved(entry.held.previewId);
    }
    if (!r.ok && UNCERTAIN.has(r.error.code)) {
      // A1-06: the reply was lost, so the order may have been committed. V2.2: ask the database.
      const o = await this.#outcome(conv.userId, pending, false);
      if (o.kind === 'placed') return this.#reportPlaced(state, o.order, emit, 'recovered', callId);
      if (o.kind === 'none') {
        emit({
          type: 'tool-failed',
          call_id: callId,
          tool: 'place_order',
          label: 'Placing the order',
          code: r.error.code,
          message: r.error.message.slice(0, 300),
        });
        state.phase = 'preview_invalidated';
        emit({ type: 'state', phase: state.phase });
        return 'Nothing was ordered: the connection to the order service failed and the preview is no longer valid. Say "checkout" for a fresh preview.';
      }
      // Still pending, or the check failed: never say "nothing was ordered". The same
      // confirmation stays approvable: placing it again returns the existing order if there is
      // one, or places it once if there is not.
      emit({
        type: 'tool-failed',
        call_id: callId,
        tool: 'place_order',
        label: 'Placing the order',
        code: r.error.code,
        message: r.error.message.slice(0, 300),
      });
      await this.deps.vault.put(entry).catch((error: unknown) => {
        // Without the entry a later approval falls back to the outcome check; still no guess.
        this.deps.logger.warn('genie vault re-hold failed', { error: describe(error) });
      });
      state.pending = pending;
      state.phase = 'awaiting_final_confirmation';
      if (entry.view) emit({ type: 'preview', action_id: pending.id, preview: entry.view });
      emit({ type: 'state', phase: state.phase });
      return "I couldn't confirm whether your order went through: the connection to the order service failed. It can't be placed twice: press Confirm again to finish it (or to get the order that already exists), or ask me to track your latest order.";
    }
    if (!r.ok) {
      // Before saying "nothing was ordered", the database must agree (and the confirmation is
      // withdrawn, so it stays true).
      const o = await this.#outcome(conv.userId, pending, true);
      if (o.kind === 'placed') return this.#reportPlaced(state, o.order, emit, 'recovered', callId);
      emit({
        type: 'tool-failed',
        call_id: callId,
        tool: 'place_order',
        label: 'Placing the order',
        code: r.error.code,
        message: r.error.message.slice(0, 300),
      });
      if (o.kind === 'unknown') return this.#reportUnknown(state, emit);
      const stale = [
        'PREVIEW_STALE',
        'CONFIRMATION_EXPIRED',
        'CONFIRMATION_NOT_FOUND',
        'NO_APPROVED_PREVIEW',
      ].includes(r.error.code);
      state.phase = stale ? 'preview_invalidated' : 'cancelled_or_failed';
      emit({ type: 'state', phase: state.phase });
      return stale
        ? 'Nothing was ordered: the cart, profile or address changed after the preview (or it expired). Say "checkout" for a fresh preview.'
        : `Nothing was ordered: ${r.error.message}`;
    }
    const order = (r.data['order'] ?? {}) as Record<string, unknown>;
    return this.#reportPlaced(
      state,
      {
        order_id: strOr(order['order_id'], ''),
        status: strOr(order['status'], 'PLACED'),
        total_inr: Number(order['total_inr'] ?? pending.total_inr),
        eta_minutes: typeof order['eta_minutes'] === 'number' ? order['eta_minutes'] : null,
      },
      emit,
      r.data['replayed'] === true ? 'replayed' : 'placed',
      callId,
    );
  }

  /**
   * V2.2 (K-01): the database's answer for a final-order pending action, or 'unknown' when there
   * is no reference (V1 state) or the check failed. `settle` withdraws a confirmation that has no
   * order, so a "none" answer stays true. Never places anything.
   */
  async #outcome(
    userId: string,
    pending: Extract<PendingAction, { kind: 'final_order' }>,
    settle: boolean,
  ): Promise<ConfirmationOutcome | { kind: 'unknown' }> {
    if (!pending.confirmation_ref) return { kind: 'unknown' };
    try {
      return await this.deps.outcomes.outcome(userId, pending.confirmation_ref, { settle });
    } catch (error) {
      this.deps.logger.warn('genie order outcome check failed', { error: describe(error) });
      return { kind: 'unknown' };
    }
  }

  #reportPlaced(
    state: GenieState,
    order:
      | PlacedOrderDto
      | { order_id: string; status: string; total_inr: number; eta_minutes: number | null },
    emit: Emit,
    how: 'placed' | 'replayed' | 'recovered',
    callId?: string,
  ): string {
    const eta = typeof order.eta_minutes === 'number' ? order.eta_minutes : null;
    if (callId) {
      emit({
        type: 'tool-completed',
        call_id: callId,
        tool: 'place_order',
        label: 'Placing the order',
        duration_ms: 0,
        summary: `Order ${order.order_id}`,
      });
    }
    emit({
      type: 'order-placed',
      order: {
        order_id: order.order_id,
        status: order.status,
        total_inr: order.total_inr,
        eta_minutes: eta,
        simulated: true,
        replayed: how !== 'placed',
      },
    });
    state.pending = null;
    state.phase = 'order_placed';
    state.last_order_id = order.order_id;
    state.cart_version = null;
    emit({ type: 'state', phase: state.phase });
    const details = `${order.order_id}, total ₹${order.total_inr}${eta !== null ? `, estimated delivery in about ${eta} minutes` : ''}`;
    return how === 'recovered'
      ? `Your order did go through (it was placed once; the earlier reply was lost): ${details}. This is a simulated order; you can ask me to track it.`
      : `Order placed: ${details}. This is a simulated order; you can ask me to track it.`;
  }

  /** The outcome could not be established: say so, and never claim either way. */
  #reportUnknown(state: GenieState, emit: Emit): string {
    state.pending = null;
    state.phase = 'cancelled_or_failed';
    emit({ type: 'state', phase: state.phase });
    emit({
      type: 'error',
      code: 'ORDER_OUTCOME_UNKNOWN',
      message: 'Whether the order was placed could not be confirmed.',
      recoverable: true,
    });
    return "I couldn't confirm whether your order went through. It can't be placed twice. Ask me to track your latest order to check.";
  }

  async #acknowledge(
    conv: LockedConversation,
    state: GenieState,
    pending: Extract<PendingAction, { kind: 'approvals' }>,
    session: GenieMcpSession,
    emit: Emit,
  ): Promise<string> {
    const [current, ...rest] = pending.remaining;
    if (!current) return 'Nothing is waiting for approval.';
    const approved = [...pending.approved, current.code];
    if (rest.length > 0) {
      const next = rest[0];
      if (!next) return '';
      const p: PendingAction = {
        ...pending,
        id: randomUUID(),
        remaining: rest,
        approved,
        created_seq: conv.nextSeq,
      };
      state.pending = p;
      state.phase = 'additional_approval_required';
      emit({
        type: 'approval-required',
        action_id: p.id,
        challenge: next,
        total_inr: pending.total_inr,
        remaining: rest.length,
      });
      emit({ type: 'state', phase: state.phase });
      return `Thanks, noted. One more approval is needed: ${next.message} Order total ₹${pending.total_inr}. Reply "yes" or press Approve to continue.`;
    }
    const callId = randomUUID();
    emit({
      type: 'tool-started',
      call_id: callId,
      tool: 'preview_order',
      label: 'Pricing the order',
    });
    // The approval covers only the order the user was shown. The server binds acknowledgements
    // to the exact cart, but a newer challenge for a changed cart (issued by a preview in another
    // conversation, tab or MCP client) would match too, so the cart is checked here first and
    // the result after: a changed order is priced again without acknowledgements.
    const preview = (ack: boolean) =>
      session.callTrusted('preview_order', {
        ...(pending.max_total_inr !== null ? { max_total_inr: pending.max_total_inr } : {}),
        acknowledge_over_budget: ack && approved.includes('over_default_budget'),
        acknowledge_high_value: ack && approved.includes('high_value_over_2000'),
      });
    const changed = (d: Record<string, unknown>) =>
      (pending.cart_version !== null && cartVersionOf(d) !== pending.cart_version) ||
      d['total_inr'] !== pending.total_inr;
    let stale = false;
    if (pending.cart_version !== null) {
      const v = await session.callTrusted('view_cart', {});
      stale = !v.ok || cartVersionOf(v.data) !== pending.cart_version;
    }
    let r = await preview(!stale);
    if (r.ok && !stale && changed(r.data)) {
      stale = true;
      // Supersedes the confirmation just issued and leaves fresh challenges for the new order.
      r = await preview(false);
    }
    if (!r.ok) {
      emit({
        type: 'tool-failed',
        call_id: callId,
        tool: 'preview_order',
        label: 'Pricing the order',
        code: r.error.code,
        message: r.error.message.slice(0, 300),
      });
      state.phase = 'preview_invalidated';
      emit({ type: 'state', phase: state.phase });
      return `I couldn't prepare the order after your approval: ${r.error.message}`;
    }
    emit({
      type: 'tool-completed',
      call_id: callId,
      tool: 'preview_order',
      label: 'Pricing the order',
      duration_ms: 0,
      summary: summarize('preview_order', r.data),
    });
    if (r.data['status'] !== 'ready') {
      // The cart or total changed meanwhile: present the new challenges from scratch.
      return `The order changed, so it needs approval again; your earlier approval was for ₹${pending.total_inr} and was not used.${this.#offerApprovals(conv, state, r.data, pending.max_total_inr, emit)}`;
    }
    if (stale) {
      return `The order changed after you were asked, so your approval for ₹${pending.total_inr} was not used. This order needs no extra approval; please check it.${await this.#offerFinal(conv, state, r.data, session, emit)}`;
    }
    return `Approved.${await this.#offerFinal(conv, state, r.data, session, emit)}`;
  }

  async #decline(
    userId: string,
    conversationId: string,
    state: GenieState,
    emit: Emit,
  ): Promise<string> {
    const pending = state.pending;
    state.pending = null;
    await this.deps.vault.drop(userId, conversationId);
    if (!pending) return 'Okay.';
    switch (pending.kind) {
      case 'final_order': {
        // An earlier attempt with an unknown outcome may have placed it; declining withdraws
        // the confirmation, so whatever the database says now stays true.
        const o = await this.#outcome(userId, pending, true);
        if (o.kind === 'placed') {
          const text = this.#reportPlaced(state, o.order, emit, 'recovered');
          return `${text} If you don't want it, ask me to cancel it while it can still be cancelled.`;
        }
        if (o.kind === 'unknown') {
          return `Okay, I won't place it. ${this.#reportUnknown(state, emit)}`;
        }
        state.phase = 'cart_ready';
        emit({ type: 'state', phase: state.phase });
        return 'Okay, I have not placed the order. Your cart is unchanged; tell me what to change, or say "checkout" when you are ready.';
      }
      case 'approvals':
        state.phase = 'cart_ready';
        emit({ type: 'state', phase: state.phase });
        return 'Okay, I have not placed the order. Your cart is unchanged; tell me what to change, or say "checkout" when you are ready.';
      case 'cancel_order':
        return `Okay, order ${pending.order_id} stays as it is.`;
      case 'replace_cart':
        return `Okay, I kept your current cart from ${pending.current_restaurant}.`;
      case 'save_restrictions':
        return 'Okay, your profile is unchanged. I will still apply it in this conversation only; other conversations, the cart panel on its own and MCP clients will not. You can add it in Settings at any time.';
    }
  }

  /**
   * A1-02: one authoritative spending limit. The cart's order limit (enforced by checkout for the
   * web app, Genie and MCP alike) is read with a trusted call and mirrored into this
   * conversation, so a limit set in another conversation, in the cart panel or by an MCP client,
   * and the reset after an order is placed, all reach Genie. A limit the user states in their own
   * words is written to the cart at once; it may lower the limit but never raise it (only the
   * user's own cart-panel control can), and a refused raise is explained in a fixed sentence.
   */
  /** A1-04: records restrictions stated in this message; the fixed notice for new ones. */
  async #noteRestrictions(
    userId: string,
    state: GenieState,
    message: string,
  ): Promise<{ note: string; offer: Restrictions | null } | null> {
    const said = detectRestrictions(message);
    if (!hasRestrictions(said)) return null;
    const before = state.restrictions;
    state.restrictions = mergeRestrictions(before, said);
    let profile: { allergens: string[]; diet: string } | null = null;
    try {
      profile = (await this.deps.restrictions?.profile(userId)) ?? null;
    } catch (error) {
      this.deps.logger.warn('genie profile restrictions unavailable', { error: describe(error) });
    }
    const pDiet = profile?.diet;
    const added: Restrictions = {
      allergens: said.allergens.filter(
        (a) => !before.allergens.includes(a) && !(profile?.allergens.includes(a) ?? false),
      ),
      diet:
        said.diet &&
        stricterThan(said.diet, before.diet) &&
        (pDiet === undefined ||
          stricterThan(
            said.diet,
            pDiet === 'eggetarian' || pDiet === 'veg' || pDiet === 'jain' || pDiet === 'nonveg'
              ? pDiet
              : null,
          ))
          ? said.diet
          : null,
    };
    if (!hasRestrictions(added)) return null;
    const lang = replyLang(message);
    if (!this.deps.restrictions) {
      return {
        offer: null,
        note:
          lang === 'en'
            ? "\n\n(I can't check that restriction against the catalogue on this server, so I won't add dishes or check out while it applies. Add it to your profile in Settings, where every order enforces it.)"
            : '\n\n(Yeh restriction yahan catalogue se check nahi ho sakti, isliye jab tak yeh lagu hai main cart mein kuch nahi daalunga aur checkout nahi karunga. Ise Settings mein profile mein jodiye.)',
      };
    }
    // Items shown earlier may no longer fit: drop them from what the model may offer.
    if (state.recent.length) {
      try {
        const bad = await this.deps.restrictions.conflicts(
          userId,
          state.recent.map((r) => r.dish_id),
          state.restrictions,
        );
        state.recent = state.recent.filter((r) => !bad.has(r.dish_id));
      } catch {
        state.recent = [];
      }
    }
    return { note: restrictionNotice(added, lang === 'en' ? 'en' : lang), offer: added };
  }

  /** The dish ids in the live cart (trusted read). */
  async #cartDishIds(session: GenieMcpSession): Promise<string[] | null> {
    const r = await session.callTrusted('view_cart', {});
    const view = r.ok ? cartView(r.data) : null;
    return view ? view.lines.map((l) => l.dish_id) : null;
  }

  /**
   * A1-04: the first conflict with this conversation's restrictions, or null. Fails closed: when
   * the check cannot run (no checker, a read failed) the change is refused, not let through.
   */
  async #restrictionBlock(
    userId: string,
    r: Restrictions,
    dishIds: readonly string[] | null,
  ): Promise<{ code: string; message: string } | null> {
    const unchecked = {
      code: 'ALLERGEN_UNVERIFIABLE',
      message:
        'a restriction you gave in this conversation could not be checked, so nothing was changed. Add it to your profile in Settings, or try again.',
    };
    if (!this.deps.restrictions || dishIds === null) return unchecked;
    let found: Map<string, string[]>;
    try {
      found = await this.deps.restrictions.conflicts(userId, dishIds, r);
    } catch (error) {
      this.deps.logger.warn('genie restriction check failed', { error: describe(error) });
      return unchecked;
    }
    const [first] = found.values();
    if (!first) return null;
    const diet = first.every((m) => /diet|vegetarian|Jain/i.test(m));
    return {
      code: diet ? 'DIET_CONFLICT' : 'ALLERGEN_CONFLICT',
      message: `${first.join('; ')} (a restriction you gave in this conversation; it isn't saved in your profile).`,
    };
  }

  /** A1-04: marks dishes that conflict with this conversation's restrictions as incompatible. */
  async #markRestricted(
    userId: string,
    r: Restrictions,
    data: Record<string, unknown>,
  ): Promise<void> {
    const lists: Record<string, unknown>[][] = [];
    if (Array.isArray(data['dishes'])) lists.push(data['dishes'] as Record<string, unknown>[]);
    if (Array.isArray(data['results'])) {
      for (const result of data['results'] as Record<string, unknown>[]) {
        if (result && Array.isArray(result['matching_dishes']))
          lists.push(result['matching_dishes'] as Record<string, unknown>[]);
      }
    }
    const dishes = lists.flat().filter((d) => d && typeof d['id'] === 'string');
    if (!dishes.length) return;
    let bad: Map<string, string[]> | null = null;
    try {
      bad = this.deps.restrictions
        ? await this.deps.restrictions.conflicts(
            userId,
            dishes.map((d) => d['id'] as string),
            r,
          )
        : null;
    } catch (error) {
      this.deps.logger.warn('genie restriction check failed', { error: describe(error) });
    }
    for (const d of dishes) {
      const reasons = bad === null ? ['could not be checked'] : bad.get(d['id'] as string);
      if (!reasons) continue;
      d['compatible'] = false;
      const prev: unknown[] = Array.isArray(d['incompatibility_reasons'])
        ? (d['incompatibility_reasons'] as unknown[])
        : [];
      d['incompatibility_reasons'] = [
        ...prev,
        ...reasons.map((message) => ({ code: 'CONVERSATION_RESTRICTION', message })),
      ];
    }
  }

  async #syncLimit(
    userId: string,
    state: GenieState,
    session: GenieMcpSession,
    message: string,
  ): Promise<string | null> {
    const reading = message ? parseSpendingLimit(message) : ({ kind: 'none' } as const);
    const stated = reading.kind === 'limit' ? reading.inr : null;
    const r = await session.callTrusted('view_cart', {});
    if (!r.ok) {
      // Unknown cart limit: keep the stricter of what we know.
      if (stated !== null)
        state.limit_inr = state.limit_inr === null ? stated : Math.min(state.limit_inr, stated);
      return null;
    }
    const view = cartView(r.data);
    if (!view) return null; // unexpected shape: keep what this conversation knows
    const cartLimit = view.explicit_max_total_inr;
    if (stated === null) {
      state.limit_inr = cartLimit;
      if (reading.kind === 'ambiguous') {
        // A1-03: a negated or conflicting amount is never guessed; the limit is left as it was.
        const keep =
          cartLimit === null ? 'no order limit is set' : `your order limit stays ₹${cartLimit}`;
        const options = reading.amounts.map((a) => `₹${a}`).join(' or ');
        const lang = replyLang(message);
        if (lang === 'hindi')
          return `\n\n(खर्च की सीमा साफ़ नहीं थी (${options}), इसलिए कोई बदलाव नहीं किया। एक रकम बताएँ, जैसे "₹${reading.amounts[0]} के अंदर"।)`;
        if (lang === 'hinglish')
          return `\n\n(Spending limit saaf nahi thi (${options}), isliye kuch nahi badla. Ek amount bataiye, jaise "₹${reading.amounts[0]} ke andar".)`;
        return `\n\n(I wasn't sure which spending limit you meant (${options}), so I didn't change it: ${keep}. Tell me one amount, for example "under ₹${reading.amounts[0]}".)`;
      }
      return null;
    }
    if (cartLimit !== null && stated > cartLimit) {
      state.limit_inr = cartLimit;
      const lang = replyLang(message);
      if (lang === 'hindi')
        return `\n\nआपकी ऑर्डर सीमा ₹${cartLimit} ही रहेगी: Genie सीमा बढ़ा नहीं सकता। ₹${stated} करने के लिए कार्ट में Order limit बदलें।`;
      if (lang === 'hinglish')
        return `\n\nAapki order limit ₹${cartLimit} hi rahegi: Genie limit badha nahi sakta. ₹${stated} karne ke liye cart mein Order limit badliye.`;
      return `\n\nYour order limit stays ₹${cartLimit}: Genie can't raise a limit. To make it ₹${stated}, change Order limit in your cart.`;
    }
    if (stated !== cartLimit) {
      if (this.deps.setSpendingLimit) await this.deps.setSpendingLimit(userId, stated);
    }
    state.limit_inr = stated;
    // A new, lower limit below what the cart already holds is said at once (as after a change).
    if (stated !== cartLimit && view.lines.length > 0 && view.subtotal_inr > stated) {
      return overLimitNote(view.subtotal_inr, stated, replyLang(message));
    }
    return null;
  }

  /**
   * A dictated approval: nothing is carried out. The pending action's card is emitted again
   * (same action id) so its button is live in this turn.
   */
  async #askOnScreen(
    userId: string,
    conversationId: string,
    state: GenieState,
    lang: ReplyLang,
    emit: Emit,
  ): Promise<string> {
    const pending = state.pending;
    if (!pending) return '';
    const say = (en: string, hinglish: string, hindi: string) =>
      lang === 'hindi' ? hindi : lang === 'hinglish' ? hinglish : en;
    switch (pending.kind) {
      case 'final_order': {
        const entry = await this.deps.vault.peek(userId, conversationId, pending.id);
        if (!entry?.view) {
          // The preview can't be shown again: the database says whether it was placed.
          const o = await this.#outcome(userId, pending, true);
          await this.#invalidatePending(userId, conversationId, state, emit);
          if (o.kind === 'placed') return this.#reportPlaced(state, o.order, emit, 'recovered');
          if (o.kind === 'unknown') return this.#reportUnknown(state, emit);
          return say(
            'That order preview has expired, so nothing was placed. Ask me for a fresh preview, or press Review order in your cart.',
            'Woh order preview expire ho gaya, isliye kuch place nahi hua. Naya preview maangiye, ya cart mein Review order dabaiye.',
            'वह ऑर्डर प्रीव्यू समाप्त हो गया, इसलिए कुछ ऑर्डर नहीं हुआ। नया प्रीव्यू माँगें, या कार्ट में Review order दबाएँ।',
          );
        }
        emit({ type: 'preview', action_id: pending.id, preview: entry.view });
        emit({ type: 'state', phase: state.phase });
        return say(
          `I heard "yes", but a spoken reply can't place an order. Please check the order below and press Confirm & place order (₹${pending.total_inr}). Nothing has been placed yet.`,
          `Maine "haan" suna, lekin bolkar order place nahi hota. Neeche order check karke Confirm & place order (₹${pending.total_inr}) dabaiye. Abhi kuch place nahi hua hai.`,
          `मैंने "हाँ" सुना, लेकिन बोलकर ऑर्डर नहीं होता। नीचे ऑर्डर देखकर Confirm & place order (₹${pending.total_inr}) दबाएँ। अभी कुछ ऑर्डर नहीं हुआ है।`,
        );
      }
      case 'approvals': {
        const first = pending.remaining[0]!;
        emit({
          type: 'approval-required',
          action_id: pending.id,
          challenge: first,
          total_inr: pending.total_inr,
          remaining: pending.remaining.length,
        });
        emit({ type: 'state', phase: state.phase });
        return say(
          `I heard "yes", but a spoken reply can't approve this. Please read the note below and press Approve if you agree. Nothing has been approved yet.`,
          `Maine "haan" suna, lekin bolkar approve nahi hota. Neeche note padhkar sahi lage to Approve dabaiye. Abhi kuch approve nahi hua hai.`,
          `मैंने "हाँ" सुना, लेकिन बोलकर मंज़ूरी नहीं होती। नीचे का नोट पढ़कर ठीक लगे तो Approve दबाएँ। अभी कुछ मंज़ूर नहीं हुआ है।`,
        );
      }
      case 'cancel_order':
      case 'replace_cart':
      case 'save_restrictions': {
        emit({
          type: 'confirmation-required',
          action_id: pending.id,
          kind: pending.kind,
          message: pendingQuestion(pending),
        });
        return say(
          `I heard "yes", but a spoken reply can't do this. Please press the button below to confirm. Nothing has changed yet.`,
          `Maine "haan" suna, lekin bolkar yeh nahi hota. Confirm karne ke liye neeche ka button dabaiye. Abhi kuch nahi badla.`,
          `मैंने "हाँ" सुना, लेकिन बोलकर यह नहीं होता। पुष्टि के लिए नीचे का बटन दबाएँ। अभी कुछ नहीं बदला।`,
        );
      }
    }
  }

  async #invalidatePending(
    userId: string,
    conversationId: string,
    state: GenieState,
    emit: Emit,
  ): Promise<void> {
    const pending = state.pending;
    if (!pending) return;
    state.pending = null;
    await this.deps.vault.drop(userId, conversationId);
    if (pending.kind === 'final_order' || pending.kind === 'approvals') {
      state.phase = 'preview_invalidated';
      emit({ type: 'state', phase: state.phase });
    }
  }

  // ─── Plumbing ─────────────────────────────────────────────────────────────────────────

  async #withSession(
    userId: string,
    conversationId: string,
    fn: (s: GenieMcpSession) => Promise<void>,
  ): Promise<void> {
    let issued: { token: string; tokenId: string } | null = null;
    let session: GenieMcpSession;
    try {
      issued = await this.deps.issueToken(userId, currentFence() ?? undefined);
      session = await this.#open({
        url: typeof this.deps.mcpUrl === 'function' ? this.deps.mcpUrl() : this.deps.mcpUrl,
        token: issued.token,
        timeoutMs: this.deps.limits.mcpTimeoutMs,
        held: await this.deps.vault.heldFor(userId, conversationId),
      });
    } catch (error) {
      this.deps.logger.warn('genie mcp connect failed', { error: describe(error) });
      if (issued) await this.deps.revokeToken(userId, issued.tokenId).catch(() => undefined);
      throw new DomainError(
        'GENIE_UNAVAILABLE',
        'Genie could not reach the ordering service; please try again',
      );
    }
    try {
      await fn(session);
    } finally {
      await session.close().catch(() => undefined);
      await this.deps.revokeToken(userId, issued.tokenId).catch(() => undefined);
    }
  }

  async #finish(
    conv: LockedConversation,
    state: GenieState,
    text: string,
    policy: PolicyCategory,
    usage: UsageView | null,
    turnId: string,
    emit: Emit,
    started: number,
    streamed = false,
  ): Promise<void> {
    // Trusted-path replies (placement, decline, approvals, cancel/replace, unavailable) were not
    // streamed by a model: send them now so every turn shows a reply, not just its events.
    if (!streamed && text.trim()) emit({ type: 'text-delta', text: text.trim() });
    const done: GenieEvent = { type: 'done', turn_id: turnId, policy, usage };
    const run = this.#runs.get(conv);
    // V2.3: reply, state and the request's idempotency outcome commit together, fenced.
    await this.deps.store.finishTurn(conv, {
      content: text.trim() || '…',
      usage: {
        policy,
        model: usage?.model ?? null,
        inputTokens: usage?.input_tokens ?? null,
        outputTokens: usage?.output_tokens ?? null,
        toolCalls: usage?.tool_calls ?? 0,
        providerMs: usage?.provider_ms ?? 0,
        totalMs: Math.round(performance.now() - started),
      },
      state,
      outcome: run?.claim
        ? {
            claim: run.claim,
            result: { status: 200, body: { events: bounded([...run.events, done]) } },
          }
        : null,
    });
    if (run) run.finished = true;
    this.deps.logger.info('genie turn', {
      policy,
      phase: state.phase,
      pending: state.pending?.kind ?? null,
      model: usage?.model ?? null,
      input_tokens: usage?.input_tokens ?? null,
      output_tokens: usage?.output_tokens ?? null,
      tool_calls: usage?.tool_calls ?? 0,
      provider_ms: usage?.provider_ms ?? 0,
      total_ms: Math.round(performance.now() - started),
    });
    emit(done);
  }
}

interface TurnRun {
  claim: IdempotencyClaim | null;
  events: GenieEvent[];
  finished: boolean;
}

const keyReused = () =>
  new DomainError(
    'IDEMPOTENCY_KEY_REUSED',
    'This Idempotency-Key was already used for a different request. Use a new key for a new request.',
  );

/**
 * Events kept for replay: consecutive text is merged, and the list is bounded. If it is still
 * too large, only the outcome events are kept (the reply text is in the conversation history).
 */
function bounded(events: readonly GenieEvent[]): GenieEvent[] {
  const merged: GenieEvent[] = [];
  for (const e of events) {
    const last = merged[merged.length - 1];
    if (e.type === 'text-delta' && last?.type === 'text-delta') {
      merged[merged.length - 1] = { type: 'text-delta', text: last.text + e.text };
    } else merged.push(e);
  }
  let out =
    merged.length > MAX_STORED_EVENTS
      ? [merged[0]!, ...merged.slice(-MAX_STORED_EVENTS + 1)]
      : merged;
  if (JSON.stringify(out).length > MAX_STORED_BYTES) {
    const keep = new Set([
      'turn-start',
      'order-placed',
      'preview',
      'approval-required',
      'confirmation-required',
      'state',
      'error',
      'done',
    ]);
    out = out.filter((e) => keep.has(e.type));
    if (JSON.stringify(out).length > MAX_STORED_BYTES)
      out = out.filter(
        (e) => e.type === 'turn-start' || e.type === 'done' || e.type === 'order-placed',
      );
  }
  return out;
}

/** JSON schema offered to the model: trusted-only properties removed. */
export function modelSchema(def: ModelTool): Record<string, unknown> {
  const banned = TRUSTED_ONLY_ARGS[def.name] ?? [];
  const schema = structuredClone(def.input_schema);
  const props = schema['properties'];
  if (props && typeof props === 'object') {
    for (const k of banned) delete (props as Record<string, unknown>)[k];
  }
  if (Array.isArray(schema['required'])) {
    schema['required'] = (schema['required'] as string[]).filter((k) => !banned.includes(k));
  }
  delete schema['$schema'];
  return schema;
}

/**
 * M7B (Groq): gpt-oss sends `null` for optional arguments it does not use, and Groq rejects the
 * call server-side when the schema type is not nullable (HTTP 400 "Tool call validation failed").
 * For Groq requests only, optional properties (and optional enum values) also accept null. The
 * MCP contracts are unchanged: nulls are removed before a call is forwarded (withoutNulls).
 */
export function withNullableOptionals(schema: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(schema);
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    const props = n['properties'];
    if (props && typeof props === 'object') {
      const required = new Set(Array.isArray(n['required']) ? (n['required'] as string[]) : []);
      for (const [key, child] of Object.entries(props as Record<string, unknown>)) {
        visit(child);
        if (required.has(key) || !child || typeof child !== 'object') continue;
        const c = child as Record<string, unknown>;
        if (typeof c['type'] === 'string') c['type'] = [c['type'], 'null'];
        const values: unknown = c['enum'];
        if (Array.isArray(values) && !values.includes(null))
          c['enum'] = [...(values as unknown[]), null];
      }
    }
    if (n['items']) visit(n['items']);
  };
  visit(out);
  return out;
}

/** Drops null values (an omitted optional argument), recursively; arrays keep their order. */
export function withoutNulls<T>(value: T): T {
  if (Array.isArray(value)) return value.filter((v) => v !== null).map(withoutNulls) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== null) out[k] = withoutNulls(v);
    return out as T;
  }
  return value;
}

/** V-003: the cart is above the limit the user stated for this order (trusted values only). */
/** A1-12: marks menu dishes priced above the spending limit as not offerable. */
function markOverLimit(data: Record<string, unknown>, limitInr: number): void {
  if (!Array.isArray(data['dishes'])) return;
  for (const d of data['dishes'] as Record<string, unknown>[]) {
    if (!d || typeof d['price_inr'] !== 'number' || d['price_inr'] <= limitInr) continue;
    d['compatible'] = false;
    const prev: unknown[] = Array.isArray(d['incompatibility_reasons'])
      ? (d['incompatibility_reasons'] as unknown[])
      : [];
    d['incompatibility_reasons'] = [
      ...prev,
      {
        code: 'ABOVE_SPENDING_LIMIT',
        message: `Priced above the ₹${limitInr} spending limit for this order`,
      },
    ];
  }
}

export function overLimitNote(subtotal: number, limit: number, lang: ReplyLang): string {
  if (lang === 'hindi')
    return `\n\nध्यान दें: कार्ट का सबटोटल ₹${subtotal} है, जो इस ऑर्डर के लिए आपकी ₹${limit} की सीमा से ज़्यादा है, इसलिए ऐसे चेकआउट नहीं होगा। मात्रा कम करें, सस्ती डिश चुनें, या नई सीमा बताएँ।`;
  if (lang === 'hinglish')
    return `\n\nDhyan dijiye: cart ka subtotal ₹${subtotal} hai, jo is order ke liye aapki ₹${limit} ki limit se zyada hai, isliye aise checkout nahi hoga. Quantity kam kijiye, sasti dish chuniye, ya nayi limit bataiye.`;
  return `\n\nHeads-up: your cart subtotal is ₹${subtotal}, above the ₹${limit} limit you set for this order, so it can't be checked out as it is. Reduce the quantity, choose a cheaper dish, or tell me a new limit.`;
}

function pendingQuestion(p: PendingAction): string {
  switch (p.kind) {
    case 'cancel_order':
      return `Do you want me to cancel order ${p.order_id}? Reply "yes" to cancel or "no" to keep it.`;
    case 'replace_cart':
      return `Your cart has items from ${p.current_restaurant}. Replace the whole cart with this dish? Reply "yes" to replace or "no" to keep the current cart.`;
    case 'save_restrictions':
      return `Save ${restrictionLabel(p)} to your profile, so every order checks it (other conversations, the cart panel and MCP clients too)? Press "Save to my profile" or reply "yes, save it"; reply "no" to keep it to this conversation. Your profile changes only if you confirm.`;
    case 'final_order':
    case 'approvals':
      return '';
  }
}

function restrictionLabel(p: { allergens: readonly string[]; diet: string | null }): string {
  const parts = [
    ...p.allergens.map((a) => a.replace(/_/g, ' ')),
    ...(p.diet
      ? [p.diet === 'jain' ? 'Jain diet' : p.diet === 'veg' ? 'vegetarian diet' : 'eggetarian diet']
      : []),
  ];
  return parts.join(', ');
}

function strOr(v: unknown, d: string): string {
  return typeof v === 'string' ? v : d;
}

function dedupeRecent(items: RecentItem[]): RecentItem[] {
  const seen = new Set<string>();
  const out: RecentItem[] = [];
  for (const i of items) {
    if (seen.has(i.dish_id)) continue;
    seen.add(i.dish_id);
    out.push(i);
  }
  return out.slice(0, 16);
}

/**
 * The question a no-mutation reply asks, if any. A reply ending in "?" is a question (its last
 * line). A reply that showed no dishes may also ask mid-text and end on a pleasantry ("What
 * would you like? I can help!"); its last question sentence is the clarification (M6 F-008).
 */
function clarifyingQuestion(text: string, lastLine: string, ctx: TurnCtx): string | null {
  if (/\?\s*$/.test(text)) return lastLine.length <= 400 ? lastLine : null;
  if (ctx.searchResults > 0) return null;
  const asked = text
    .match(/[^.?!\n]*\?/g)
    ?.pop()
    ?.trim();
  return asked && asked.length <= 400 ? asked : null;
}

const CITY_NAMES: Readonly<Record<string, readonly string[]>> = {
  bengaluru: ['bengaluru', 'bangalore'],
  mumbai: ['mumbai', 'bombay'],
  chennai: ['chennai', 'madras'],
  delhi: ['delhi'],
  hyderabad: ['hyderabad'],
  pune: ['pune', 'poona'],
};

/** True when the user's own message names this city (or a common alias of it). */
export function userNamedCity(message: string, city: string): boolean {
  const key = city.trim().toLowerCase();
  const names = CITY_NAMES[key] ?? [key];
  const text = message.toLowerCase();
  return names.some((n) => new RegExp(`\\b${n.replace(/[^a-z ]/g, '')}\\b`).test(text));
}

function toolError(code: string, message: string, next: string) {
  return { error: { code, message, retryable: false, next_action: next } };
}

/** Every emitted event is validated against the shared contract and scanned for secrets. */
function guard(emit: Emit): Emit {
  return (event) => {
    const parsed = GenieEventSchema.safeParse(event);
    if (!parsed.success) throw new Error(`invalid genie event ${event.type}`);
    const json = JSON.stringify(parsed.data);
    if (/cnf_[A-Za-z0-9_-]{20,}|tg_[A-Za-z0-9_-]{20,}/.test(json)) {
      throw new Error('refusing to emit a credential-like value');
    }
    emit(parsed.data);
  };
}

function describe(error: unknown): string {
  if (error instanceof Error)
    return `${error.name}: ${error.message}`
      .slice(0, 300)
      .replace(/(key|token)=\S+/gi, '$1=[redacted]')
      .replace(/\borg_[A-Za-z0-9]{6,}/g, 'org_[redacted]');
  return 'unknown error';
}

/** Model arguments for the trace: short scalars only (ids, filters, quantities). */
function traceArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args).slice(0, 12)) {
    if (typeof v === 'string')
      out[k] = v.slice(0, 80).replace(/\b(cnf|tg)_[A-Za-z0-9_-]*/g, '[redacted]');
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'string').slice(0, 8);
  }
  return out;
}
