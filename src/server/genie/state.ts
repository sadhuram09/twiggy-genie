import { z } from 'zod';

import { GENIE_PHASES } from '../../shared/genie-events.js';

/**
 * Trusted, structured conversation state, persisted as genie_conversations.state.
 * Written only by the orchestrator (never by the model). It holds what must survive the model's
 * bounded context window: the user's stated spending limit, the approval state machine, the
 * pending consequential action and the recent catalogue items the user may refer to.
 * It never holds a confirmation id (only, since V2.2, the confirmation's row id, which cannot
 * place an order).
 */

const ChallengeCode = z.enum(['over_default_budget', 'high_value_over_2000']);

export const PendingAction = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('final_order'),
    id: z.uuid(),
    created_seq: z.number().int(),
    total_inr: z.number(),
    expires_at: z.string(),
    cart_version: z.number().int().nullable(),
    /**
     * V2.2: row id of the server-side confirmation (not a credential). With it the agent can
     * always ask the database what became of this preview. Optional so V1 state still parses.
     */
    confirmation_ref: z.uuid().optional(),
  }),
  z.object({
    kind: z.literal('approvals'),
    id: z.uuid(),
    created_seq: z.number().int(),
    total_inr: z.number(),
    /** Challenges still to present, in order; the first is the one on screen. */
    remaining: z.array(z.object({ code: ChallengeCode, message: z.string() })).min(1),
    approved: z.array(ChallengeCode),
    max_total_inr: z.number().nullable(),
    /** The cart version the approval was asked for; it never covers a later cart. */
    cart_version: z.number().int().nullable().default(null),
  }),
  z.object({
    kind: z.literal('cancel_order'),
    id: z.uuid(),
    created_seq: z.number().int(),
    order_id: z.string().regex(/^ord_[A-Za-z0-9_-]{16,40}$/),
    reason: z.string().max(200).nullable(),
  }),
  z.object({
    kind: z.literal('replace_cart'),
    id: z.uuid(),
    created_seq: z.number().int(),
    dish_id: z.string().regex(/^D[0-9]{4}$/),
    quantity: z.number().int().min(1).max(20),
    current_restaurant: z.string().max(120),
    /** A1-07: the cart version the user was asked about; the replace applies only to it. */
    cart_version: z.number().int().nullable().default(null),
  }),
  /** A restriction stated in chat, offered for saving to the profile (only on explicit approval). */
  z.object({
    kind: z.literal('save_restrictions'),
    id: z.uuid(),
    created_seq: z.number().int(),
    allergens: z.array(z.string().max(40)).max(20),
    diet: z.enum(['eggetarian', 'veg', 'jain']).nullable(),
  }),
]);
export type PendingAction = z.infer<typeof PendingAction>;

export const RecentItem = z.object({
  dish_id: z.string(),
  name: z.string().max(120),
  price_inr: z.number(),
  restaurant_id: z.string(),
  restaurant_name: z.string().max(120),
});
export type RecentItem = z.infer<typeof RecentItem>;

export const GenieState = z.object({
  phase: z.enum(GENIE_PHASES),
  /** Spending limit the user stated in their own words this conversation (whole rupees). */
  limit_inr: z.number().int().positive().nullable(),
  pending: PendingAction.nullable(),
  recent: z.array(RecentItem).max(16),
  last_order_id: z.string().nullable(),
  cart_version: z.number().int().nullable(),
  /** The one clarifying question Genie asked last turn, if it is still open. */
  clarification: z.string().max(400).nullable(),
  /**
   * A1-04: allergens and a stricter diet the user stated in this conversation but has not saved
   * in their profile. Only ever added to; enforced by Genie's trusted code (see restrictions.ts).
   */
  restrictions: z
    .object({
      allergens: z.array(z.string().max(40)).max(20),
      diet: z.enum(['eggetarian', 'veg', 'jain']).nullable(),
    })
    .default({ allergens: [], diet: null }),
});
export type GenieState = z.infer<typeof GenieState>;

export function initialState(): GenieState {
  return {
    phase: 'browsing',
    limit_inr: null,
    pending: null,
    recent: [],
    last_order_id: null,
    cart_version: null,
    clarification: null,
    restrictions: { allergens: [], diet: null },
  };
}

/** Parses stored state; anything unreadable resets to a safe initial state (no pending action). */
export function readState(raw: unknown): GenieState {
  const parsed = GenieState.safeParse(raw);
  return parsed.success ? parsed.data : initialState();
}
