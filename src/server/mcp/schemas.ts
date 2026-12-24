import { z } from 'zod';

import { CITIES, CUISINES, DIETS } from '../domain/types.js';
import { ORDER_STATUSES } from '../commerce/lifecycle.js';

/**
 * MCP output schemas. They mirror the M2 response DTOs field for field (the services are the
 * single source of behaviour); the SDK validates every successful tool result against them
 * before it leaves the server, and advertises them as JSON Schema in tools/list.
 *
 * Deliberately simple JSON Schema: objects, arrays, enums, nullable via anyOf. No
 * transforms, no recursive types, no pattern-heavy unions, so LLM tool-calling providers and
 * MCP clients that validate with ajv both accept them.
 */

const Inr = z.number().nonnegative().describe('Amount in Indian rupees (two decimals at most)');
const Iso = z.string().describe('ISO-8601 timestamp (UTC)');
const OrderStatus = z.enum(ORDER_STATUSES);
const Basis = z.enum(['profile_address', 'city_centre_assumed']);
const ApprovalCode = z.enum(['over_default_budget', 'high_value_over_2000']);

export const Reason = z.object({ code: z.string(), detail: z.string() });

export const RestaurantSummary = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  price_band: z.number(),
  is_open: z.boolean(),
  listed_hours: z.string(),
  distance_km: z.number().nullable(),
  summary: z.string().describe('Generated from structured fields; never the raw description'),
});

export const DishSummary = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  name: z.string(),
  price_inr: Inr,
  veg_type: z.string(),
  jain_friendly: z.boolean(),
  spice_level: z.number().int(),
  recorded_allergens: z
    .array(z.string())
    .describe('Allergens the catalogue records for this dish. Absence is not a safety guarantee.'),
  rating: z.number(),
  prep_minutes: z.number().int(),
  eta_minutes: z.number().int().nullable(),
  compatible: z
    .boolean()
    .describe('False when any profile rule blocks this dish; never recommend it then'),
  incompatibility_reasons: z.array(Reason),
  advisories: z.array(Reason),
});

export const SearchOutput = z.object({
  profile_applied: z.object({
    diet: z.enum(DIETS),
    city: z.string(),
    allergens: z.array(z.string()),
    unverified_allergens: z.array(z.string()),
  }),
  eta_basis: Basis,
  results: z.array(
    z.object({
      restaurant: RestaurantSummary,
      matching_dishes: z.array(DishSummary),
      match_count: z.number().int(),
    }),
  ),
  total_matching_restaurants: z.number().int(),
  empty_reason: z
    .object({
      code: z.string(),
      blocking_filters: z.array(z.string()),
      relaxation_options: z.array(
        z.object({ filter: z.string(), would_match_restaurants: z.number().int() }),
      ),
    })
    .nullable(),
  notices: z.array(z.string()),
});

export const MenuOutput = z.object({
  restaurant: RestaurantSummary,
  eta_basis: z.object({
    address_basis: z.string(),
    model: z.string(),
    estimate_only: z.literal(true),
  }),
  dishes: z.array(DishSummary),
  counts: z.object({ total: z.number().int(), compatible: z.number().int() }),
  page: z.object({
    offset: z.number().int(),
    limit: z.number().int(),
    returned: z.number().int(),
    next_offset: z.number().int().nullable(),
  }),
  notices: z.array(z.string()),
});

export const CartLine = z.object({
  dish_id: z.string(),
  name: z.string(),
  unit_price_inr: Inr,
  quantity: z.number().int(),
  line_total_inr: Inr,
  veg_type: z.string(),
  recorded_allergens: z.array(z.string()),
  compatible: z.boolean(),
  issues: z.array(Reason),
});

export const Cart = z.object({
  cart_version: z.number().int(),
  restaurant: z.object({ id: z.string(), name: z.string(), is_open: z.boolean() }).nullable(),
  lines: z.array(CartLine),
  item_count: z.number().int(),
  subtotal_inr: Inr,
  default_budget_inr: Inr.nullable(),
  within_default_budget: z.boolean().nullable(),
  explicit_max_total_inr: Inr.nullable().describe(
    'Spending limit the user stated for this order. Tools can lower it but never raise or remove it.',
  ),
  within_explicit_limit: z.boolean().nullable(),
  eta_minutes: z.number().int().nullable(),
  warnings: z.array(Reason),
  checkout_ready: z
    .boolean()
    .describe('True when nothing blocks a preview. This is not a checkout preview.'),
});

export const CartOutput = z.object({ cart: Cart });

export const CartChangeOutput = z.object({
  change: z.object({
    action: z.enum(['added', 'updated', 'removed', 'replaced', 'unchanged']),
    dish_id: z.string(),
    quantity: z.number().int(),
    replaced_dish_id: z.string().nullable(),
  }),
  cart: Cart,
});

export const PreviewOutput = z.object({
  status: z.enum(['ready', 'approval_required']),
  confirmation_id: z
    .string()
    .nullable()
    .describe('Present only when status is ready. Single use; pass it to place_order.'),
  expires_at: Iso.nullable(),
  cart_version: z.number().int(),
  restaurant: RestaurantSummary,
  lines: z.array(CartLine),
  subtotal_inr: Inr,
  delivery_fee_inr: z.literal(0),
  taxes_inr: z.literal(0),
  total_inr: Inr,
  delivery: z.object({
    address_basis: Basis,
    address_label: z.string(),
    simulated_address: z.boolean(),
    eta_minutes: z.number().int(),
    eta_breakdown: z.object({
      prep_minutes: z.number(),
      distance_km: z.number(),
      travel_minutes: z.number(),
    }),
  }),
  budget: z.object({
    default_budget_inr: Inr.nullable(),
    explicit_max_total_inr: Inr.nullable(),
    within_default_budget: z.boolean().nullable(),
    high_value_threshold_inr: z.literal(2000),
  }),
  required_approvals: z.array(
    z.object({ code: ApprovalCode, message: z.string(), acknowledged: z.boolean() }),
  ),
  pending_approvals: z.array(ApprovalCode),
  human_confirmation_required: z.literal(true),
  instructions: z.string(),
});

export const PlacedOrder = z.object({
  order_id: z.string(),
  status: OrderStatus,
  placed_at: Iso,
  restaurant: z.object({ id: z.string(), name: z.string() }),
  lines: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      quantity: z.number().int(),
      unit_price_inr: Inr,
    }),
  ),
  total_inr: Inr,
  eta_minutes: z.number().int(),
  estimated_delivery_at: Iso,
  delivery_address_label: z.string(),
  simulated: z.literal(true),
});

export const PlaceOutput = z.object({
  order: PlacedOrder,
  replayed: z
    .boolean()
    .describe('True when this confirmation was already used: the original order, not a new one'),
  cart_cleared: z.boolean(),
});

export const TrackOutput = z.object({
  order_id: z.string(),
  status: OrderStatus,
  status_history: z.array(z.object({ status: OrderStatus, at: Iso })),
  estimated_delivery_at: Iso.nullable(),
  eta_minutes_remaining: z.number().int().nullable(),
  cancellable: z.boolean(),
  restaurant: z.object({ id: z.string(), name: z.string() }),
  total_inr: Inr,
  time_scale: z.number(),
  simulated: z.literal(true),
});

export const CancelOutput = z.object({
  order_id: z.string(),
  status: z.literal('CANCELLED'),
  cancelled_at: Iso,
  already_cancelled: z.boolean(),
});

/** Inputs that only MCP adds (everything else reuses the M2 schemas). */
export const SearchToolInput = z
  .object({
    query: z
      .string()
      .trim()
      .max(100)
      .optional()
      .describe('Words matched against dish, restaurant and cuisine names'),
    city: z
      .enum(CITIES)
      .optional()
      .describe('Must equal the delivery city of the profile; other cities cannot deliver'),
    cuisine: z.enum(CUISINES).optional(),
    max_price_inr: z.number().int().min(1).max(100_000).optional().describe('Per-dish price cap'),
    min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating'),
    max_eta_minutes: z.number().int().min(1).max(240).optional(),
    spice_min: z.number().int().min(0).max(5).optional(),
    spice_max: z.number().int().min(0).max(5).optional(),
    diet_filter: z
      .enum(['veg', 'jain', 'eggetarian'])
      .optional()
      .describe('Tightens the profile diet; can never loosen it'),
    exclude_allergens: z
      .array(z.string().max(40))
      .max(20)
      .optional()
      .describe('Extra allergens to avoid for this search; profile allergens always apply'),
    sort: z.enum(['relevance', 'rating', 'eta', 'price']).default('relevance'),
    limit: z.number().int().min(1).max(10).default(5).describe('Restaurants to return'),
    dishes_per_restaurant: z.number().int().min(1).max(5).default(3),
  })
  .strict();

export const MenuToolInput = z
  .object({
    restaurant_id: z
      .string()
      .regex(/^R[0-9]{3}$/)
      .describe('Restaurant id such as R001'),
    compatible_only: z
      .boolean()
      .default(false)
      .describe('Only dishes that pass every profile rule'),
    limit: z.number().int().min(1).max(50).default(50),
    offset: z.number().int().min(0).max(1000).default(0),
  })
  .strict();

export const TrackToolInput = z
  .object({
    order_id: z
      .string()
      .regex(/^ord_[A-Za-z0-9_-]{16,40}$/)
      .optional()
      .describe('Omit to track your most recent order'),
  })
  .strict();

export const CancelToolInput = z
  .object({
    order_id: z.string().regex(/^ord_[A-Za-z0-9_-]{16,40}$/),
    reason: z.string().trim().max(200).optional(),
  })
  .strict();

export const PlaceToolInput = z
  .object({
    confirmation_id: z
      .string()
      .max(100)
      .describe('The confirmation_id from a ready preview_order result'),
  })
  .strict();

export const EmptyInput = z.object({}).strict();
