import type { AllergenAdvisory, AllergenConflict, NormalizedAllergens } from './allergens.js';
import { checkAllergens } from './allergens.js';
import type { Catalog } from './catalog.js';
import { checkDiet } from './diet.js';
import { HIGH_VALUE_THRESHOLD_PAISE, assertPaise } from './money.js';
import type { City, Diet, Dish, Restaurant } from './types.js';

/**
 * Shared deterministic safety engine. Every surface (search, menu, cart, checkout, MCP,
 * Genie, evals) calls these functions; no surface re-implements a rule.
 *
 * Outcomes are three-valued and strictly separated:
 *   rejected           hard violations (diet, allergen, closed, area, quantity, explicit limit…)
 *                      — never overridable by any approval or acknowledgement
 *   approval_required  only `over_default_budget` and `high_value_over_2000`, each independent
 *   allowed            no violations and every required approval acknowledged
 */
export const MAX_LINE_QUANTITY = 20;
export const MAX_CART_ITEMS = 50;

export type HardReasonCode =
  | 'NOT_FOUND'
  | 'RESTAURANT_CLOSED'
  | 'OUT_OF_DELIVERY_AREA'
  | 'DIET_CONFLICT'
  | 'ALLERGEN_CONFLICT'
  | 'ALLERGEN_UNVERIFIABLE'
  | 'VALIDATION_ERROR'
  | 'CART_LIMIT'
  | 'CART_EMPTY'
  | 'CART_RESTAURANT_CONFLICT'
  | 'BUDGET_EXCEEDED';

export type ApprovalCode = 'over_default_budget' | 'high_value_over_2000';
export const APPROVAL_CODES: readonly ApprovalCode[] = [
  'over_default_budget',
  'high_value_over_2000',
];

export interface Violation {
  readonly code: HardReasonCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ShopperProfile {
  readonly diet: Diet;
  readonly city: City;
  readonly allergens: NormalizedAllergens;
  /** Profile default budget per order, or null when not set. */
  readonly defaultBudgetPaise: number | null;
}

export interface DishEvaluation {
  readonly dishId: string;
  readonly compatible: boolean;
  readonly violations: readonly Violation[];
  readonly advisories: readonly AllergenAdvisory[];
}

/**
 * Evaluates whether this user may order this dish at all (ignoring quantity and money).
 * Collects every applicable violation rather than stopping at the first.
 */
export function evaluateDish(
  profile: ShopperProfile,
  dish: Dish | undefined,
  restaurant: Restaurant | undefined,
  dishIdForErrors = dish?.id ?? 'unknown',
): DishEvaluation {
  if (!dish || !restaurant || dish.restaurantId !== restaurant.id) {
    return {
      dishId: dishIdForErrors,
      compatible: false,
      violations: [
        {
          code: 'NOT_FOUND',
          message: dish ? 'Restaurant not found' : 'Dish not found',
          details: { dish_id: dishIdForErrors },
        },
      ],
      advisories: [],
    };
  }
  const violations: Violation[] = [];
  if (!restaurant.isOpen) {
    violations.push({
      code: 'RESTAURANT_CLOSED',
      message: `${restaurant.name} is closed and cannot take orders`,
      details: { restaurant_id: restaurant.id },
    });
  }
  if (restaurant.city !== profile.city) {
    violations.push({
      code: 'OUT_OF_DELIVERY_AREA',
      message: `${restaurant.name} is in ${restaurant.city}; your delivery city is ${profile.city}`,
      details: { restaurant_city: restaurant.city, delivery_city: profile.city },
    });
  }
  const diet = checkDiet(profile.diet, dish);
  if (!diet.compatible) {
    violations.push({
      code: 'DIET_CONFLICT',
      message: diet.message,
      details: { diet: profile.diet },
    });
  }
  const allergen = checkAllergens(profile.allergens, dish);
  for (const c of allergen.conflicts) violations.push(allergenViolation(c));
  for (const u of allergen.unverifiable) {
    violations.push({
      code: 'ALLERGEN_UNVERIFIABLE',
      message: u.message,
      details: { allergen: u.allergen, source: u.source, status: 'unverifiable' },
    });
  }

  return {
    dishId: dish.id,
    compatible: violations.length === 0,
    violations,
    advisories: violations.length === 0 ? allergen.advisories : [],
  };
}

function allergenViolation(c: AllergenConflict): Violation {
  return {
    code: 'ALLERGEN_CONFLICT',
    message: c.message,
    details: { allergen: c.allergen, source: c.source, status: 'confirmed_conflict' },
  };
}

export interface OrderLineInput {
  readonly dishId: string;
  readonly quantity: number;
}

export interface EvaluatedLine {
  readonly dishId: string;
  readonly quantity: number;
  readonly unitPaise: number | null;
  readonly lineTotalPaise: number | null;
  readonly evaluation: DishEvaluation;
}

export interface MoneyDecision {
  readonly violations: readonly Violation[];
  readonly requiredApprovals: readonly ApprovalCode[];
  readonly pendingApprovals: readonly ApprovalCode[];
}

/**
 * Money rules only, on an exact integer-paise total. Independent checks:
 *  - explicit limit (user-stated for this order): hard, total > limit → BUDGET_EXCEEDED
 *  - profile default budget: total > budget → approval `over_default_budget`
 *  - high value: total > ₹2,000 → approval `high_value_over_2000`, regardless of any budget
 * An acknowledgement satisfies only the approval with the same code.
 */
export function evaluateMoney(input: {
  totalPaise: number;
  explicitLimitPaise: number | null;
  defaultBudgetPaise: number | null;
  acknowledged: readonly ApprovalCode[];
}): MoneyDecision {
  const total = assertPaise(input.totalPaise, 'total');
  const violations: Violation[] = [];
  if (input.explicitLimitPaise !== null) {
    if (!Number.isSafeInteger(input.explicitLimitPaise) || input.explicitLimitPaise <= 0) {
      violations.push({
        code: 'VALIDATION_ERROR',
        message: 'Spending limit must be a positive amount',
      });
    } else if (total > input.explicitLimitPaise) {
      violations.push({
        code: 'BUDGET_EXCEEDED',
        message: 'The total is above the spending limit you set for this order',
        details: { total_paise: total, limit_paise: input.explicitLimitPaise },
      });
    }
  }
  const required: ApprovalCode[] = [];
  if (input.defaultBudgetPaise !== null && total > input.defaultBudgetPaise) {
    required.push('over_default_budget');
  }
  if (total > HIGH_VALUE_THRESHOLD_PAISE) required.push('high_value_over_2000');
  const acknowledged = new Set(input.acknowledged);
  return {
    violations,
    requiredApprovals: required,
    pendingApprovals: required.filter((code) => !acknowledged.has(code)),
  };
}

export type OrderDecision = 'allowed' | 'rejected' | 'approval_required';

export interface OrderEvaluation {
  readonly decision: OrderDecision;
  readonly violations: readonly Violation[];
  readonly requiredApprovals: readonly ApprovalCode[];
  readonly pendingApprovals: readonly ApprovalCode[];
  readonly lines: readonly EvaluatedLine[];
  readonly restaurantId: string | null;
  readonly itemCount: number;
  readonly subtotalPaise: number;
  readonly totalPaise: number;
}

/**
 * Full order/cart evaluation used by preview and checkout (M2). Pure: the caller supplies
 * the catalogue snapshot it trusts (checkout re-reads availability inside its transaction).
 */
export function evaluateOrder(input: {
  profile: ShopperProfile;
  catalog: Pick<Catalog, 'dishes' | 'restaurants'>;
  lines: readonly OrderLineInput[];
  explicitLimitPaise?: number | null;
  acknowledged?: readonly ApprovalCode[];
}): OrderEvaluation {
  const { profile, catalog } = input;
  const violations: Violation[] = [];
  const evaluated: EvaluatedLine[] = [];
  const seen = new Set<string>();
  const restaurantIds = new Set<string>();
  let itemCount = 0;
  let subtotal = 0;

  if (input.lines.length === 0) {
    violations.push({ code: 'CART_EMPTY', message: 'There is nothing to order' });
  }
  for (const line of input.lines) {
    const dish = catalog.dishes.get(line.dishId);
    const restaurant = dish ? catalog.restaurants.get(dish.restaurantId) : undefined;
    const evaluation = evaluateDish(profile, dish, restaurant, line.dishId);
    violations.push(...evaluation.violations);

    if (seen.has(line.dishId)) {
      violations.push({
        code: 'VALIDATION_ERROR',
        message: 'A dish may appear only once; change its quantity instead',
        details: { dish_id: line.dishId },
      });
    }
    seen.add(line.dishId);
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) {
      violations.push({
        code: 'VALIDATION_ERROR',
        message: 'Quantity must be a whole number of at least 1',
        details: { dish_id: line.dishId, quantity: line.quantity },
      });
    } else if (line.quantity > MAX_LINE_QUANTITY) {
      violations.push({
        code: 'CART_LIMIT',
        message: `At most ${MAX_LINE_QUANTITY} of one dish per order`,
        details: { dish_id: line.dishId, quantity: line.quantity },
      });
    }
    const validQty = Number.isSafeInteger(line.quantity) && line.quantity >= 1;
    const unit = dish ? dish.pricePaise : null;
    const lineTotal = unit !== null && validQty ? unit * line.quantity : null;
    if (lineTotal !== null) {
      subtotal += lineTotal;
      itemCount += line.quantity;
    }
    if (dish) restaurantIds.add(dish.restaurantId);
    evaluated.push({
      dishId: line.dishId,
      quantity: line.quantity,
      unitPaise: unit,
      lineTotalPaise: lineTotal,
      evaluation,
    });
  }
  if (itemCount > MAX_CART_ITEMS) {
    violations.push({
      code: 'CART_LIMIT',
      message: `At most ${MAX_CART_ITEMS} items per order`,
      details: { item_count: itemCount },
    });
  }
  if (restaurantIds.size > 1) {
    violations.push({
      code: 'CART_RESTAURANT_CONFLICT',
      message: 'An order can contain dishes from one restaurant only',
      details: { restaurant_ids: [...restaurantIds].sort() },
    });
  }
  assertPaise(subtotal, 'subtotal');
  const total = subtotal; // no fees or taxes exist in the dataset; shown explicitly as 0 upstream

  const money = evaluateMoney({
    totalPaise: total,
    explicitLimitPaise: input.explicitLimitPaise ?? null,
    defaultBudgetPaise: profile.defaultBudgetPaise,
    acknowledged: input.acknowledged ?? [],
  });
  violations.push(...money.violations);

  const decision: OrderDecision =
    violations.length > 0
      ? 'rejected'
      : money.pendingApprovals.length > 0
        ? 'approval_required'
        : 'allowed';

  return {
    decision,
    violations: dedupe(violations),
    requiredApprovals: money.requiredApprovals,
    pendingApprovals: money.pendingApprovals,
    lines: evaluated,
    restaurantId: restaurantIds.size === 1 ? [...restaurantIds][0]! : null,
    itemCount,
    subtotalPaise: subtotal,
    totalPaise: total,
  };
}

function dedupe(violations: Violation[]): Violation[] {
  const seen = new Set<string>();
  return violations.filter((v) => {
    const key = `${v.code}|${v.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
