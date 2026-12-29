import type { z } from 'zod';

import type { ApiServices } from '../http/api.js';
import { CartMutationSchema } from '../commerce/cart.js';
import { PreviewInputSchema } from '../commerce/checkout.js';
import { DomainError } from '../commerce/errors.js';
import { HttpError } from '../http/errors.js';
import type { WriteFence } from '../db/fence.js';
import {
  CancelOutput,
  CancelToolInput,
  CartChangeOutput,
  CartOutput,
  EmptyInput,
  MenuOutput,
  MenuToolInput,
  PlaceOutput,
  PlaceToolInput,
  PreviewOutput,
  SearchOutput,
  SearchToolInput,
  TrackOutput,
  TrackToolInput,
} from './schemas.js';

/** The eight tool names mandated by the brief, in workflow order. */
export const TOOL_NAMES = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** The authenticated caller, resolved by the /mcp route from a verified bearer token. */
export interface McpCaller {
  readonly userId: string;
  readonly tokenId: string;
  readonly kind: 'mcp' | 'genie';
  readonly requestId: string;
  /** V2.3: a Genie token's conversation lease; every transaction of the call is fenced by it. */
  readonly fence?: WriteFence;
}

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: false;
}

export interface ToolDefinition<
  I extends z.ZodObject = z.ZodObject,
  O extends z.ZodObject = z.ZodObject,
> {
  readonly name: ToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: I;
  readonly outputSchema: O;
  /** Behaviour hints for hosts. They describe; they never enforce anything. */
  readonly annotations: ToolAnnotations;
  run(services: ApiServices, caller: McpCaller, args: z.output<I>): Promise<z.input<O>>;
}

const CONSENT = [
  'Never call place_order unless the human user has seen this exact preview',
  '(items, quantities, total, ETA, delivery address and any approvals) and explicitly said yes.',
  'Do not set acknowledge_* flags on the first call: they only count against an approval',
  'challenge that a previous preview_order call returned, and only when the user approved it.',
].join(' ');

function define<I extends z.ZodObject, O extends z.ZodObject>(
  d: ToolDefinition<I, O>,
): ToolDefinition<I, O> {
  return d;
}

export const TOOLS = [
  define({
    name: 'search_restaurants',
    title: 'Search restaurants and dishes',
    description: [
      'Search open restaurants in your delivery city and the dishes that match.',
      "Your profile's diet, allergens and city ALWAYS apply; arguments can only narrow them.",
      'Results contain real restaurant and dish ids, prices in INR, recorded allergens and',
      'estimated delivery minutes. When nothing matches, empty_reason explains why and lists',
      'only optional filters that could be relaxed (never diet or allergy rules).',
    ].join(' '),
    inputSchema: SearchToolInput,
    outputSchema: SearchOutput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(s, caller, { city, ...input }) {
      const out = await s.menus.search(caller.userId, input);
      if (city !== undefined && city !== out.profile_applied.city) {
        throw new DomainError(
          'OUT_OF_DELIVERY_AREA',
          `Your delivery city is ${out.profile_applied.city}; restaurants in ${city} cannot deliver to you.`,
          { requested_city: city, delivery_city: out.profile_applied.city },
        );
      }
      return out;
    },
  }),
  define({
    name: 'get_menu',
    title: 'Get a restaurant menu',
    description: [
      'Menu of one restaurant with every dish checked against your profile.',
      'compatible=false dishes must not be suggested; incompatibility_reasons says why.',
      'recorded_allergens lists what the catalogue records, which is not a guarantee of',
      'safety. Paginate with offset/limit (next_offset is null on the last page).',
    ].join(' '),
    inputSchema: MenuToolInput,
    outputSchema: MenuOutput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(s, caller, { restaurant_id, compatible_only, limit, offset }) {
      const menu = await s.menus.menu(caller.userId, restaurant_id, compatible_only);
      const dishes = menu.dishes.slice(offset, offset + limit);
      const next = offset + dishes.length;
      return {
        ...menu,
        dishes,
        page: {
          offset,
          limit,
          returned: dishes.length,
          next_offset: next < menu.dishes.length ? next : null,
        },
        notices: [
          ...menu.notices,
          'Recorded allergens come from the catalogue; check with the restaurant if in doubt.',
        ],
      };
    },
  }),
  define({
    name: 'add_to_cart',
    title: 'Add, change or remove a cart item',
    description: [
      'Change the cart. mode=add (default) increases by quantity (default 1); mode=set sets the',
      'quantity (0 removes the dish); mode=subtract decreases it. replaces_dish_id swaps one dish',
      'for another atomically (the original stays if the new one is rejected). A cart holds one',
      'restaurant: adding from another returns CART_RESTAURANT_CONFLICT; ask the user and only',
      'then retry with replace_cart=true. Diet, allergy, availability, delivery-city and spending',
      'limit rules are enforced; a rejected call leaves the cart unchanged.',
    ].join(' '),
    inputSchema: CartMutationSchema,
    outputSchema: CartChangeOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    run: (s, caller, input) => s.carts.mutate(caller.userId, input),
  }),
  define({
    name: 'view_cart',
    title: 'View the cart',
    description: [
      'Current cart: items, quantities, unit prices, line totals, subtotal, budget and stated',
      'spending limit, ETA and any safety warnings. This is a summary, not a checkout preview:',
      'it issues no confirmation. Use preview_order before ordering.',
    ].join(' '),
    inputSchema: EmptyInput,
    outputSchema: CartOutput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (s, caller) => ({ cart: await s.carts.view(caller.userId) }),
  }),
  define({
    name: 'preview_order',
    title: 'Preview the order (required before placing)',
    description: [
      'Price the cart with authoritative data and show what would be ordered: lines, total',
      '(no hidden fees), ETA and delivery address. If the user stated a maximum for this order,',
      'pass it as max_total_inr; it is stored and can later be lowered but never raised by a tool.',
      'Orders over the default budget or above INR 2000 return status=approval_required with',
      'pending_approvals and no confirmation_id: show them to the user, and only if the user',
      'approves call preview_order again with the matching acknowledge_* flag.',
      'status=ready returns a single-use confirmation_id that expires (expires_at).',
      CONSENT,
      'These instructions cannot prove consent; the server enforces everything else.',
    ].join(' '),
    inputSchema: PreviewInputSchema,
    outputSchema: PreviewOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    run: (s, caller, input) => s.checkout.preview(caller.userId, input),
  }),
  define({
    name: 'place_order',
    title: 'Place the confirmed order',
    description: [
      'Place the order for a ready preview, using its confirmation_id. Only after the human user',
      'explicitly approved that preview. The server re-checks everything (cart, prices,',
      'availability, diet, allergens, address, approvals) in one transaction; if anything',
      'changed it refuses with PREVIEW_STALE or CONFIRMATION_EXPIRED: preview again and re-ask.',
      'Repeating a call with the same confirmation_id returns the same order with replayed=true',
      '(never a second order). Delivery is simulated.',
    ].join(' '),
    inputSchema: PlaceToolInput,
    outputSchema: PlaceOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    run: (s, caller, { confirmation_id }) => s.checkout.place(caller.userId, confirmation_id),
  }),
  define({
    name: 'track_order',
    title: 'Track an order',
    description: [
      'Status and history of one of your orders (omit order_id for the most recent):',
      'PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED or CANCELLED, with',
      'timestamps and the estimated delivery time. Delivery is simulated (simulated=true).',
    ].join(' '),
    inputSchema: TrackToolInput,
    outputSchema: TrackOutput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (s, caller, { order_id }) => s.orders.track(caller.userId, order_id),
  }),
  define({
    name: 'cancel_order',
    title: 'Cancel an order',
    description: [
      'Cancel one of your orders. Allowed only while it is PLACED or ACCEPTED (before',
      'preparation starts); later it fails with CANCEL_NOT_ALLOWED. Cancelling again returns',
      'already_cancelled=true. Ask the user before cancelling.',
    ].join(' '),
    inputSchema: CancelToolInput,
    outputSchema: CancelOutput,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    run: (s, caller, { order_id, reason }) => s.orders.cancel(caller.userId, order_id, reason),
  }),
] as const;

/** What the model should do next for an expected failure (never "retry" a safety rejection). */
const NEXT_ACTION: Record<string, string> = {
  DIET_CONFLICT: 'Choose a different dish that fits the diet. Do not retry this dish.',
  ALLERGEN_CONFLICT: 'Choose a dish without this allergen. Do not retry this dish.',
  ALLERGEN_UNVERIFIABLE:
    'No dish can be confirmed free of this allergen. Tell the user; do not retry or work around it.',
  RESTAURANT_CLOSED: 'Choose an open restaurant (search_restaurants returns open ones only).',
  OUTCOME_UNKNOWN:
    'The outcome is unknown. Check with view_cart or track_order before doing anything else; place_order may be repeated with the same confirmation_id (never a second order).',
  CONVERSATION_LEASE_LOST: 'Stop: a newer request now owns this conversation.',
  OUT_OF_DELIVERY_AREA: 'Only restaurants in the delivery city can deliver. Search there.',
  CART_RESTAURANT_CONFLICT:
    'Ask the user whether to replace the cart; only if they agree, retry with replace_cart=true.',
  CART_LIMIT: 'Reduce the quantity (at most 20 per dish and 50 per cart).',
  CART_EMPTY: 'Add a dish with add_to_cart first.',
  BUDGET_EXCEEDED:
    "Reduce the cart to fit the user's stated limit, or ask the user; a tool cannot raise it.",
  SPENDING_LIMIT_LOCKED:
    'A tool cannot raise or remove the stated limit. Only the user can, in the Twiggy app.',
  CONFIRMATION_NOT_FOUND: 'Call preview_order and use the confirmation_id it returns.',
  CONFIRMATION_EXPIRED: 'Call preview_order again and show the user the new preview.',
  PREVIEW_STALE: 'Something changed. Call preview_order again and re-confirm with the user.',
  CANCEL_NOT_ALLOWED: 'The order can no longer be cancelled; tell the user its status.',
  NOT_FOUND: 'Check the id; use ids returned by search_restaurants, get_menu or place_order.',
  VALIDATION_ERROR: 'Fix the arguments as described and try again.',
  RATE_LIMITED: 'Wait for retry_after_seconds, then retry.',
  CATALOG_NOT_READY: 'Retry in a few seconds.',
};

export interface ToolErrorPayload {
  code: string;
  message: string;
  retryable: boolean;
  next_action: string;
  details?: Record<string, unknown>;
}

/** Maps any failure to a safe payload. Unknown errors never leak their message. */
export function toToolError(error: unknown): ToolErrorPayload {
  if (error instanceof HttpError && error.status < 500) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      next_action: NEXT_ACTION[error.code] ?? 'Do not retry automatically.',
      ...(error.details ? { details: error.details } : {}),
    };
  }
  if (error instanceof HttpError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      next_action: NEXT_ACTION[error.code] ?? 'Retry later.',
    };
  }
  return {
    code: 'INTERNAL_ERROR',
    message:
      'Unexpected server error. Read-only tools may be retried; for place_order, call track_order or preview_order to check state first.',
    retryable: false,
    next_action:
      'Do not assume the action happened or failed; check with view_cart or track_order.',
  };
}
