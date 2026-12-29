import { z } from 'zod';

/**
 * Genie streaming event contract (server → browser, one JSON object per SSE `data:` line).
 * Shared by the server (which validates every event before sending it) and the M5 frontend.
 *
 * Never part of any event: confirmation ids, bearer tokens, raw tool payloads, raw restaurant
 * descriptions or model reasoning. `action_id` values are random handles for the approve /
 * decline buttons; they are not credentials (approval also requires the authenticated owner
 * and a live pending action in that exact conversation).
 */

export const GENIE_PHASES = [
  'browsing',
  'cart_ready',
  'additional_approval_required',
  'awaiting_final_confirmation',
  'placing_order',
  'order_placed',
  'preview_invalidated',
  'cancelled_or_failed',
] as const;
export type GeniePhase = (typeof GENIE_PHASES)[number];

/** Ask-versus-act categories (docs/M4_GENIE_AGENT.md §6). */
export const POLICY_CATEGORIES = ['A', 'B', 'C', 'D', 'E', 'F'] as const;
export type PolicyCategory = (typeof POLICY_CATEGORIES)[number];

const Inr = z.number().nonnegative();

export const CartLineView = z.object({
  dish_id: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  price_inr: Inr,
  line_total_inr: Inr,
});
export const CartView = z.object({
  restaurant: z.object({ id: z.string(), name: z.string() }).nullable(),
  lines: z.array(CartLineView),
  subtotal_inr: Inr,
  item_count: z.number().int(),
  explicit_max_total_inr: Inr.nullable(),
  default_budget_inr: Inr.nullable(),
  warnings: z.array(z.string()),
  checkout_ready: z.boolean(),
});
export type CartView = z.infer<typeof CartView>;

export const PreviewView = z.object({
  restaurant: z.object({ id: z.string(), name: z.string() }),
  lines: z.array(CartLineView),
  subtotal_inr: Inr,
  delivery_fee_inr: Inr,
  taxes_inr: Inr,
  total_inr: Inr,
  eta_minutes: z.number().int(),
  eta_is_estimate: z.literal(true),
  delivery_simulated: z.literal(true),
  expires_at: z.string().nullable(),
});
export type PreviewView = z.infer<typeof PreviewView>;

/**
 * A dish exactly as a search or menu tool returned it (authoritative catalogue fields only,
 * compatible with the user's profile). The UI renders cards from these, never from model prose.
 */
export const DishCard = z.object({
  dish_id: z.string(),
  name: z.string(),
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    cuisine: z.string().nullable(),
    rating: z.number().nullable(),
    is_open: z.boolean().nullable(),
  }),
  price_inr: Inr,
  rating: z.number().nullable(),
  veg_type: z.string(),
  jain_friendly: z.boolean(),
  spice_level: z.number().int().nullable(),
  recorded_allergens: z.array(z.string()),
  eta_minutes: z.number().int().nullable(),
});
export type DishCard = z.infer<typeof DishCard>;

export const ChallengeView = z.object({
  code: z.enum(['over_default_budget', 'high_value_over_2000']),
  message: z.string(),
});

export const UsageView = z.object({
  provider: z.string(),
  model: z.string(),
  /** null when the provider did not report it (never estimated). */
  input_tokens: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
  tool_calls: z.number().int(),
  /** Completed model requests in the turn (steps). */
  model_calls: z.number().int(),
  provider_ms: z.number().int(),
  total_ms: z.number().int(),
  /** Estimate from documented list prices; null when no price is known. */
  estimated_cost_usd: z.number().nullable(),
});
export type UsageView = z.infer<typeof UsageView>;

export const GenieEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('turn-start'),
    turn_id: z.string(),
    conversation_id: z.string(),
    /** V2.3: this reply comes from an idempotency record; nothing was run again. */
    replayed: z.boolean().optional(),
  }),
  z.object({ type: z.literal('text-delta'), text: z.string() }),
  z.object({
    type: z.literal('tool-started'),
    call_id: z.string(),
    tool: z.string(),
    label: z.string(),
    /** The model's arguments after trusted-only ones were removed (shown in the MCP trace). */
    args: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    type: z.literal('tool-completed'),
    call_id: z.string(),
    tool: z.string(),
    label: z.string(),
    duration_ms: z.number().int(),
    summary: z.string(),
  }),
  z.object({
    type: z.literal('tool-failed'),
    call_id: z.string(),
    tool: z.string(),
    label: z.string(),
    code: z.string(),
    message: z.string(),
  }),
  z.object({ type: z.literal('cart-updated'), cart: CartView }),
  z.object({
    type: z.literal('dishes'),
    call_id: z.string(),
    source: z.enum(['search_restaurants', 'get_menu']),
    dishes: z.array(DishCard).max(12),
  }),
  z.object({ type: z.literal('clarification'), question: z.string() }),
  z.object({
    type: z.literal('approval-required'),
    action_id: z.string(),
    challenge: ChallengeView,
    total_inr: Inr,
    remaining: z.number().int(),
  }),
  z.object({ type: z.literal('preview'), action_id: z.string(), preview: PreviewView }),
  z.object({
    type: z.literal('confirmation-required'),
    action_id: z.string(),
    kind: z.enum(['cancel_order', 'replace_cart', 'save_restrictions']),
    message: z.string(),
  }),
  z.object({
    type: z.literal('order-placed'),
    order: z.object({
      order_id: z.string(),
      status: z.string(),
      total_inr: Inr,
      eta_minutes: z.number().int().nullable(),
      simulated: z.literal(true),
      replayed: z.boolean(),
    }),
  }),
  z.object({ type: z.literal('order-updated'), order_id: z.string(), status: z.string() }),
  z.object({ type: z.literal('state'), phase: z.enum(GENIE_PHASES) }),
  z.object({
    type: z.literal('error'),
    code: z.string(),
    message: z.string(),
    recoverable: z.boolean(),
  }),
  z.object({
    type: z.literal('done'),
    turn_id: z.string(),
    policy: z.enum(POLICY_CATEGORIES),
    usage: UsageView.nullable(),
    replayed: z.boolean().optional(),
  }),
]);
export type GenieEvent = z.infer<typeof GenieEvent>;
