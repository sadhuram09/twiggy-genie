import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { canonicalJson, sha256 } from '../auth/crypto.js';
import { cartItems, carts } from '../db/schema.js';
import { checkAllergens } from '../domain/allergens.js';
import { estimateEta } from '../domain/eta.js';
import { formatInr } from '../domain/money.js';
import type { DishEvaluation, Violation } from '../domain/safety.js';
import { MAX_CART_ITEMS, MAX_LINE_QUANTITY, evaluateDish } from '../domain/safety.js';
import { safeText } from '../domain/projections.js';
import type { Dish, Restaurant } from '../domain/types.js';
import type { DishWithRestaurant } from './catalog-reads.js';
import { readDishes } from './catalog-reads.js';
import type { CommerceDeps, Exec, Tx } from './context.js';
import { inTx, invalidateCheckout, withTx } from './context.js';
import { DomainError, throwViolations } from './errors.js';
import { DishId, InrAmount } from './inputs.js';
import { paiseToInr } from './money-dto.js';
import type { ShopperState } from './profile.js';
import { loadShopper } from './profile.js';

/**
 * Cart service. One cart per user, one restaurant per cart. Every mutation runs in one
 * transaction: lock the profile (share) and the cart (update), re-read the affected dishes and
 * restaurants from PostgreSQL, apply every safety rule, then write and bump `version`, which
 * invalidates outstanding confirmations and approval challenges. A rejected mutation throws
 * before anything is written, so the cart is unchanged.
 */

export const CartMutationSchema = z
  .object({
    dish_id: DishId,
    quantity: z.number().int().min(0).max(MAX_LINE_QUANTITY).optional(),
    /** add: increment; set: absolute (0 removes); subtract: decrement (REST only). */
    mode: z.enum(['add', 'set', 'subtract']).default('add'),
    replaces_dish_id: DishId.optional(),
    replace_cart: z.boolean().default(false),
  })
  .strict();
export type CartMutation = z.output<typeof CartMutationSchema>;

export const SpendingLimitSchema = z.object({ max_total_inr: InrAmount.nullable() }).strict();

export interface ReasonDto {
  code: string;
  detail: string;
}

export interface CartLineDto {
  dish_id: string;
  name: string;
  unit_price_inr: number;
  quantity: number;
  line_total_inr: number;
  veg_type: string;
  recorded_allergens: string[];
  compatible: boolean;
  issues: ReasonDto[];
}

export interface CartDto {
  cart_version: number;
  restaurant: { id: string; name: string; is_open: boolean } | null;
  lines: CartLineDto[];
  item_count: number;
  subtotal_inr: number;
  default_budget_inr: number | null;
  within_default_budget: boolean | null;
  explicit_max_total_inr: number | null;
  within_explicit_limit: boolean | null;
  eta_minutes: number | null;
  warnings: ReasonDto[];
  /** True when nothing blocks a preview (approvals may still be needed). */
  checkout_ready: boolean;
}

export interface CartChangeDto {
  change: {
    action: 'added' | 'updated' | 'removed' | 'replaced' | 'unchanged';
    dish_id: string;
    quantity: number;
    replaced_dish_id: string | null;
  };
  cart: CartDto;
}

type CartRow = typeof carts.$inferSelect;

export interface AssessedLine {
  readonly dishId: string;
  readonly quantity: number;
  readonly row: DishWithRestaurant | undefined;
  readonly evaluation: DishEvaluation;
}

export interface AssessedCart {
  readonly cart: CartRow | null;
  readonly lines: readonly AssessedLine[];
  readonly restaurant: Restaurant | null;
  readonly subtotalPaise: number;
  readonly itemCount: number;
  readonly violations: readonly Violation[];
}

export async function getOrCreateCartForUpdate(
  tx: Tx,
  userId: string,
  now: Date,
): Promise<CartRow> {
  await tx
    .insert(carts)
    .values({ userId, createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: carts.userId });
  const [cart] = await tx.select().from(carts).where(eq(carts.userId, userId)).for('update');
  if (!cart) throw new DomainError('SERVICE_UNAVAILABLE', 'Cart could not be created');
  return cart;
}

export async function readCartLines(
  exec: Exec,
  cartId: string,
): Promise<{ dishId: string; quantity: number }[]> {
  return exec
    .select({ dishId: cartItems.dishId, quantity: cartItems.quantity })
    .from(cartItems)
    .where(eq(cartItems.cartId, cartId))
    .orderBy(asc(cartItems.dishId));
}

/** Re-evaluates a cart against the current profile and authoritative catalogue rows. */
export async function assessCart(
  exec: Exec,
  shopper: ShopperState,
  cart: CartRow | null,
  opts: { lock: boolean },
): Promise<AssessedCart> {
  const lines = cart ? await readCartLines(exec, cart.id) : [];
  const rows = await readDishes(
    exec,
    lines.map((l) => l.dishId),
    opts,
  );
  let subtotal = 0;
  let itemCount = 0;
  const violations: Violation[] = [];
  const assessed = lines.map((l) => {
    const row = rows.get(l.dishId);
    const evaluation = evaluateDish(shopper.profile, row?.dish, row?.restaurant, l.dishId);
    if (row) subtotal += row.dish.pricePaise * l.quantity;
    itemCount += l.quantity;
    violations.push(...evaluation.violations);
    return { dishId: l.dishId, quantity: l.quantity, row, evaluation };
  });
  const restaurant = assessed.find((l) => l.row)?.row?.restaurant ?? null;
  return { cart, lines: assessed, restaurant, subtotalPaise: subtotal, itemCount, violations };
}

/** Hash of the exact priced lines a confirmation or challenge is bound to. */
export function linesHash(restaurantId: string, lines: readonly AssessedLine[]): Buffer {
  return sha256(
    canonicalJson({
      restaurant_id: restaurantId,
      lines: lines.map((l) => [l.dishId, l.quantity, l.row?.dish.pricePaise ?? null]),
    }),
  );
}

export function cartEtaMinutes(
  shopper: ShopperState,
  restaurant: Restaurant | null,
  dishes: readonly Dish[],
): ReturnType<typeof estimateEta> | null {
  if (!restaurant || dishes.length === 0) return null;
  return estimateEta({
    prepMinutes: Math.max(...dishes.map((d) => d.prepMinutes)),
    restaurant: restaurant.location,
    origin: { lat: shopper.address.lat, lng: shopper.address.lng },
    basis: shopper.address.basis,
  });
}

const reason = (code: string, detail: string): ReasonDto => ({
  code,
  detail: safeText(detail, 300),
});

export function toCartDto(shopper: ShopperState, a: AssessedCart): CartDto {
  const warnings: ReasonDto[] = [];
  const lines: CartLineDto[] = a.lines.map((l) => {
    const dish = l.row?.dish;
    const issues = l.evaluation.violations.map((v) => reason(v.code, v.message));
    for (const i of issues) warnings.push(i);
    if (dish && l.evaluation.compatible) {
      for (const adv of checkAllergens(shopper.profile.allergens, dish).advisories) {
        warnings.push(reason(adv.code, adv.message));
      }
    }
    return {
      dish_id: l.dishId,
      name: dish ? safeText(dish.name) : l.dishId,
      unit_price_inr: dish ? paiseToInr(dish.pricePaise) : 0,
      quantity: l.quantity,
      line_total_inr: dish ? paiseToInr(dish.pricePaise * l.quantity) : 0,
      veg_type: dish?.vegType ?? 'nonveg',
      recorded_allergens: dish ? [...dish.allergens] : [],
      compatible: l.evaluation.compatible,
      issues,
    };
  });
  const limit = a.cart?.explicitLimitPaise ?? null;
  const budget = shopper.profile.defaultBudgetPaise;
  const hasLines = a.lines.length > 0;
  if (limit !== null && a.subtotalPaise > limit) {
    warnings.push(
      reason(
        'BUDGET_EXCEEDED',
        `The cart total ${formatInr(a.subtotalPaise)} is above your spending limit of ${formatInr(limit)}`,
      ),
    );
  }
  const eta = cartEtaMinutes(
    shopper,
    a.restaurant,
    a.lines.flatMap((l) => (l.row ? [l.row.dish] : [])),
  );
  return {
    cart_version: a.cart?.version ?? 0,
    restaurant: a.restaurant
      ? { id: a.restaurant.id, name: safeText(a.restaurant.name), is_open: a.restaurant.isOpen }
      : null,
    lines,
    item_count: a.itemCount,
    subtotal_inr: paiseToInr(a.subtotalPaise),
    default_budget_inr: budget === null ? null : paiseToInr(budget),
    within_default_budget: budget === null || !hasLines ? null : a.subtotalPaise <= budget,
    explicit_max_total_inr: limit === null ? null : paiseToInr(limit),
    within_explicit_limit: limit === null || !hasLines ? null : a.subtotalPaise <= limit,
    eta_minutes: eta ? eta.etaMinutes : null,
    warnings,
    checkout_ready:
      hasLines && a.violations.length === 0 && (limit === null || a.subtotalPaise <= limit),
  };
}

export class CartService {
  constructor(private readonly deps: CommerceDeps) {}

  async view(userId: string): Promise<CartDto> {
    const orm = this.deps.db.orm;
    const shopper = await loadShopper(orm, userId, null);
    const [cart] = await orm.select().from(carts).where(eq(carts.userId, userId));
    return toCartDto(shopper, await assessCart(orm, shopper, cart ?? null, { lock: false }));
  }

  async mutate(
    userId: string,
    input: CartMutation,
    /**
     * A1-07, trusted callers only (not in any request schema): apply the change only if the cart
     * is still at this version, checked under the cart's row lock, so an approval given for one
     * cart can never change a different one.
     */
    opts: {
      expectedVersion?: number;
      /** V2.3: run inside this transaction (the idempotency record commits with the change). */
      tx?: Tx;
    } = {},
  ): Promise<CartChangeDto> {
    const now = this.deps.clock();
    return inTx(this.deps.db, opts.tx, async (tx) => {
      const shopper = await loadShopper(tx, userId, 'share');
      const cart = await getOrCreateCartForUpdate(tx, userId, now);
      if (opts.expectedVersion !== undefined && cart.version !== opts.expectedVersion) {
        throw new DomainError(
          'PREVIEW_STALE',
          'The cart changed after this was asked, so nothing was changed.',
          { expected_version: opts.expectedVersion, cart_version: cart.version },
        );
      }
      const current = new Map(
        (await readCartLines(tx, cart.id)).map((l) => [l.dishId, l.quantity]),
      );

      const target = (await readDishes(tx, [input.dish_id], { lock: true })).get(input.dish_id);
      if (!target) throw new DomainError('NOT_FOUND', `Dish ${input.dish_id} not found`);
      const prevQty = current.get(input.dish_id) ?? 0;

      const next = new Map(current);
      let action: CartChangeDto['change']['action'];
      let quantity: number;
      if (input.replaces_dish_id !== undefined) {
        const old = input.replaces_dish_id;
        if (old === input.dish_id) {
          throw new DomainError('VALIDATION_ERROR', 'A dish cannot replace itself');
        }
        const oldQty = current.get(old);
        if (oldQty === undefined) {
          throw new DomainError('NOT_FOUND', `Dish ${old} is not in your cart`);
        }
        quantity = input.quantity ?? oldQty;
        if (quantity < 1)
          throw new DomainError('VALIDATION_ERROR', 'Replacement quantity must be at least 1');
        if (input.mode === 'subtract') {
          throw new DomainError(
            'VALIDATION_ERROR',
            'mode "subtract" cannot be combined with a replacement',
          );
        }
        next.delete(old);
        quantity = input.mode === 'add' ? (next.get(input.dish_id) ?? 0) + quantity : quantity;
        next.set(input.dish_id, quantity);
        action = 'replaced';
      } else if (input.mode === 'set') {
        quantity = input.quantity ?? 1;
        if (quantity === 0) next.delete(input.dish_id);
        else next.set(input.dish_id, quantity);
        action = quantity === 0 ? 'removed' : prevQty === 0 ? 'added' : 'updated';
      } else if (input.mode === 'subtract') {
        if (prevQty === 0)
          throw new DomainError('NOT_FOUND', `Dish ${input.dish_id} is not in your cart`);
        quantity = Math.max(0, prevQty - (input.quantity ?? 1));
        if (quantity === 0) next.delete(input.dish_id);
        else next.set(input.dish_id, quantity);
        action = quantity === 0 ? 'removed' : 'updated';
      } else {
        const add = input.quantity ?? 1;
        if (add < 1)
          throw new DomainError('VALIDATION_ERROR', 'Quantity to add must be at least 1');
        quantity = prevQty + add;
        next.set(input.dish_id, quantity);
        action = prevQty === 0 ? 'added' : 'updated';
      }
      if (input.mode === 'set' && input.quantity === 0 && prevQty === 0) {
        throw new DomainError('NOT_FOUND', `Dish ${input.dish_id} is not in your cart`);
      }

      // Safety rules for anything being added or increased (removing is always allowed).
      // Checked before the restaurant conflict, so an unsafe dish is refused outright instead
      // of prompting the user to empty their cart for something they cannot order.
      const newQty = next.get(input.dish_id) ?? 0;
      if (newQty > MAX_LINE_QUANTITY) {
        throw new DomainError('CART_LIMIT', `At most ${MAX_LINE_QUANTITY} of one dish per order`, {
          dish_id: input.dish_id,
          quantity: newQty,
        });
      }
      if (newQty > prevQty || action === 'replaced') {
        const evaluation = evaluateDish(
          shopper.profile,
          target.dish,
          target.restaurant,
          input.dish_id,
        );
        if (!evaluation.compatible) throwViolations(evaluation.violations);
      }
      // One restaurant per cart: never discard the existing cart silently.
      const others = [...next.keys()].filter((id) => id !== input.dish_id);
      const otherRows = await readDishes(tx, others, { lock: true });
      const foreign = others.filter(
        (id) => otherRows.get(id)?.restaurant.id !== target.restaurant.id,
      );
      if ((next.get(input.dish_id) ?? 0) > 0 && foreign.length > 0) {
        if (!input.replace_cart) {
          const currentRestaurant = otherRows.get(foreign[0]!)?.restaurant;
          throw new DomainError(
            'CART_RESTAURANT_CONFLICT',
            `Your cart has dishes from ${currentRestaurant ? safeText(currentRestaurant.name) : 'another restaurant'}. ` +
              'A cart holds dishes from one restaurant only.',
            {
              current_restaurant: currentRestaurant
                ? { id: currentRestaurant.id, name: safeText(currentRestaurant.name) }
                : null,
              requested_restaurant: {
                id: target.restaurant.id,
                name: safeText(target.restaurant.name),
              },
              items_in_cart: [...current.values()].reduce((s, q) => s + q, 0),
              resolution:
                'Ask the user. To start a new cart from the requested restaurant, repeat the call with replace_cart=true; the current cart is then emptied.',
            },
          );
        }
        for (const id of foreign) next.delete(id);
      }

      const itemCount = [...next.values()].reduce((s, q) => s + q, 0);
      if (itemCount > MAX_CART_ITEMS) {
        throw new DomainError('CART_LIMIT', `At most ${MAX_CART_ITEMS} items per order`, {
          item_count: itemCount,
        });
      }
      const priceOf = (id: string) =>
        id === input.dish_id ? target.dish.pricePaise : (otherRows.get(id)?.dish.pricePaise ?? 0);
      const subtotal = [...next].reduce((s, [id, q]) => s + priceOf(id) * q, 0);
      const before = [...current].reduce((s, [id, q]) => s + priceOf(id) * q, 0);
      const limit = cart.explicitLimitPaise;
      if (limit !== null && subtotal > limit && subtotal > before) {
        throw new DomainError(
          'BUDGET_EXCEEDED',
          `This change would bring the total to ${formatInr(subtotal)}, above your spending limit of ${formatInr(limit)}`,
          { total_inr: paiseToInr(subtotal), limit_inr: paiseToInr(limit) },
        );
      }

      const changed =
        next.size !== current.size || [...next].some(([id, q]) => current.get(id) !== q);
      if (changed) await this.#write(tx, cart, current, next, target.restaurant.id, now);
      const [fresh] = await tx.select().from(carts).where(eq(carts.id, cart.id));
      return {
        change: {
          action: changed ? action : 'unchanged',
          dish_id: input.dish_id,
          quantity: next.get(input.dish_id) ?? 0,
          replaced_dish_id: input.replaces_dish_id ?? null,
        },
        cart: toCartDto(shopper, await assessCart(tx, shopper, fresh ?? null, { lock: false })),
      };
    });
  }

  async clear(userId: string, opts: { tx?: Tx } = {}): Promise<CartDto> {
    const now = this.deps.clock();
    return inTx(this.deps.db, opts.tx, async (tx) => {
      const shopper = await loadShopper(tx, userId, 'share');
      const cart = await getOrCreateCartForUpdate(tx, userId, now);
      const lines = await readCartLines(tx, cart.id);
      if (lines.length > 0) {
        await this.#write(
          tx,
          cart,
          new Map(lines.map((l) => [l.dishId, l.quantity])),
          new Map(),
          null,
          now,
        );
      }
      const [fresh] = await tx.select().from(carts).where(eq(carts.id, cart.id));
      return toCartDto(shopper, await assessCart(tx, shopper, fresh ?? null, { lock: false }));
    });
  }

  /**
   * Sets, raises or clears the explicit spending limit. Only for the user's own authenticated
   * session (enforced by the route): a tool argument is not evidence of human consent to spend
   * more. Tool calls can only set or lower the limit (see CheckoutService.preview).
   */
  async setSpendingLimitByUser(userId: string, limitPaise: number | null): Promise<CartDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const shopper = await loadShopper(tx, userId, 'share');
      const cart = await getOrCreateCartForUpdate(tx, userId, now);
      await tx
        .update(carts)
        .set({
          explicitLimitPaise: limitPaise,
          limitSetAt: limitPaise === null ? null : now,
          version: sql`${carts.version} + 1`,
          updatedAt: now,
        })
        .where(eq(carts.id, cart.id));
      await invalidateCheckout(tx, userId, now);
      const [fresh] = await tx.select().from(carts).where(eq(carts.id, cart.id));
      return toCartDto(shopper, await assessCart(tx, shopper, fresh ?? null, { lock: false }));
    });
  }

  async #write(
    tx: Tx,
    cart: CartRow,
    current: ReadonlyMap<string, number>,
    next: ReadonlyMap<string, number>,
    targetRestaurantId: string | null,
    now: Date,
  ): Promise<void> {
    // Remove first: the composite FK ties items to the cart's restaurant.
    for (const id of current.keys()) {
      if (!next.has(id)) {
        await tx
          .delete(cartItems)
          .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, id)));
      }
    }
    const restaurantId = next.size === 0 ? null : targetRestaurantId;
    await tx
      .update(carts)
      .set({ restaurantId, version: sql`${carts.version} + 1`, updatedAt: now })
      .where(eq(carts.id, cart.id));
    for (const [id, q] of next) {
      if (!current.has(id)) {
        await tx.insert(cartItems).values({
          cartId: cart.id,
          restaurantId: restaurantId!,
          dishId: id,
          quantity: q,
          createdAt: now,
          updatedAt: now,
        });
      } else if (current.get(id) !== q) {
        await tx
          .update(cartItems)
          .set({ quantity: q, updatedAt: now })
          .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, id)));
      }
    }
    await invalidateCheckout(tx, cart.userId, now);
  }
}
