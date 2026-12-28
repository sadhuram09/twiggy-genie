import { and, eq, gt, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';

import { CONFIRMATION_ID_RE, newOrderId, randomOpaque, sha256 } from '../auth/crypto.js';
import {
  approvalChallenges,
  cartItems,
  carts,
  confirmations,
  orderItems,
  orderStatusEvents,
  orders,
} from '../db/schema.js';
import { estimateEta } from '../domain/eta.js';
import { HIGH_VALUE_THRESHOLD_PAISE, formatInr } from '../domain/money.js';
import type { RestaurantSummaryDto } from '../domain/projections.js';
import { safeText, toRestaurantSummary } from '../domain/projections.js';
import type { ApprovalCode, OrderEvaluation } from '../domain/safety.js';
import { evaluateOrder } from '../domain/safety.js';
import type { DishWithRestaurant } from './catalog-reads.js';
import { asCatalogView, readDishes } from './catalog-reads.js';
import type { AssessedLine, CartLineDto } from './cart.js';
import { getOrCreateCartForUpdate, linesHash, readCartLines, toCartDto } from './cart.js';
import type { CommerceDeps, Tx } from './context.js';
import { invalidateCheckout, withTx } from './context.js';
import { DomainError, throwViolations } from './errors.js';
import { InrAmount } from './inputs.js';
import { buildSchedule, scheduledAt } from './lifecycle.js';
import { paiseToInr } from './money-dto.js';
import type { PlacedOrderDto } from './orders.js';
import { buildPlacedOrderDto } from './orders.js';
import type { AddressSnapshot, ShopperState } from './profile.js';
import { addressHash, loadShopper } from './profile.js';

/**
 * Checkout: preview (prices the cart, issues approval challenges and the confirmation id) and
 * placement (the critical transaction). See docs/M2_COMMERCE_AND_CHECKOUT.md for diagrams.
 */
export const PreviewInputSchema = z
  .object({
    /** Explicit spending limit stated by the user for this order (hard, inclusive). */
    max_total_inr: InrAmount.optional(),
    acknowledge_over_budget: z.boolean().default(false),
    acknowledge_high_value: z.boolean().default(false),
  })
  .strict();
export type PreviewInput = z.output<typeof PreviewInputSchema>;

export const PlaceInputSchema = z.object({ confirmation_id: z.string().max(100) }).strict();

export interface PreviewDto {
  status: 'ready' | 'approval_required';
  confirmation_id: string | null;
  expires_at: string | null;
  cart_version: number;
  restaurant: RestaurantSummaryDto;
  lines: CartLineDto[];
  subtotal_inr: number;
  delivery_fee_inr: 0;
  taxes_inr: 0;
  total_inr: number;
  delivery: {
    address_basis: AddressSnapshot['basis'];
    address_label: string;
    simulated_address: boolean;
    eta_minutes: number;
    eta_breakdown: { prep_minutes: number; distance_km: number; travel_minutes: number };
  };
  budget: {
    default_budget_inr: number | null;
    explicit_max_total_inr: number | null;
    within_default_budget: boolean | null;
    high_value_threshold_inr: 2000;
  };
  required_approvals: { code: ApprovalCode; message: string; acknowledged: boolean }[];
  pending_approvals: ApprovalCode[];
  human_confirmation_required: true;
  instructions: string;
}

export interface PlaceDto {
  order: PlacedOrderDto;
  replayed: boolean;
  cart_cleared: boolean;
}

/**
 * V2.2: what became of a confirmation, as recorded in the database.
 * - placed: an order exists for it (whether or not the confirmation has since expired);
 * - pending: no order yet, and it can still place one;
 * - none: no order exists and none can be placed with it any more.
 */
export type ConfirmationOutcome =
  | { kind: 'placed'; order: PlacedOrderDto }
  | { kind: 'pending'; expires_at: string }
  | { kind: 'none'; reason: 'expired' | 'superseded' | 'withdrawn' | 'missing' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACK_FLAG: Record<ApprovalCode, keyof PreviewInput> = {
  over_default_budget: 'acknowledge_over_budget',
  high_value_over_2000: 'acknowledge_high_value',
};

interface Priced {
  readonly lines: { dishId: string; quantity: number }[];
  readonly rows: Map<string, DishWithRestaurant>;
  readonly evaluation: OrderEvaluation;
  readonly assessed: AssessedLine[];
}

async function priceCart(
  tx: Tx,
  shopper: ShopperState,
  cartId: string,
  explicitLimitPaise: number | null,
  acknowledged: readonly ApprovalCode[],
): Promise<Priced> {
  const lines = await readCartLines(tx, cartId);
  const rows = await readDishes(
    tx,
    lines.map((l) => l.dishId),
    { lock: true },
  );
  const evaluation = evaluateOrder({
    profile: shopper.profile,
    catalog: asCatalogView(rows),
    lines,
    explicitLimitPaise,
    acknowledged,
  });
  const assessed = evaluation.lines.map((l) => {
    const row = rows.get(l.dishId);
    return { dishId: l.dishId, quantity: l.quantity, row, evaluation: l.evaluation };
  });
  return { lines, rows, evaluation, assessed };
}

function approvalMessage(
  code: ApprovalCode,
  totalPaise: number,
  budgetPaise: number | null,
): string {
  return code === 'over_default_budget'
    ? `The total ${formatInr(totalPaise)} is above the default budget of ${formatInr(budgetPaise ?? 0)}. The user must approve going over budget.`
    : `The total ${formatInr(totalPaise)} is above ${formatInr(HIGH_VALUE_THRESHOLD_PAISE)}. This needs its own explicit approval, separate from any budget approval.`;
}

export class CheckoutService {
  constructor(private readonly deps: CommerceDeps) {}

  async preview(userId: string, input: PreviewInput): Promise<PreviewDto> {
    // Phase 1 (own transaction): persist a newly stated or lowered spending limit even if the
    // preview itself is then rejected, so a later call that omits it cannot drop it.
    if (input.max_total_inr !== undefined) await this.#applyToolLimit(userId, input.max_total_inr);

    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const shopper = await loadShopper(tx, userId, 'share');
      const cart = await getOrCreateCartForUpdate(tx, userId, now);
      const priced = await priceCart(tx, shopper, cart.id, cart.explicitLimitPaise, []);
      const { evaluation } = priced;
      if (evaluation.violations.length > 0) throwViolations(evaluation.violations);
      const restaurant = priced.rows.get(priced.lines[0]!.dishId)!.restaurant;
      const total = evaluation.totalPaise;
      const lh = linesHash(restaurant.id, priced.assessed);
      const ah = addressHash(shopper.address);

      // Challenges issued earlier for exactly this cart, profile, address and total.
      const matching = await tx
        .select()
        .from(approvalChallenges)
        .where(
          and(
            eq(approvalChallenges.userId, userId),
            eq(approvalChallenges.cartId, cart.id),
            eq(approvalChallenges.cartVersion, cart.version),
            eq(approvalChallenges.profileVersion, shopper.version),
            eq(approvalChallenges.linesHash, lh),
            eq(approvalChallenges.addressHash, ah),
            eq(approvalChallenges.totalPaise, total),
            eq(approvalChallenges.status, 'pending'),
            gt(approvalChallenges.expiresAt, now),
          ),
        );
      // A new preview always supersedes the previous confirmation; stale challenges die.
      await tx
        .update(confirmations)
        .set({ status: 'superseded' })
        .where(and(eq(confirmations.userId, userId), eq(confirmations.status, 'issued')));
      const keep = matching.map((c) => c.id);
      await tx
        .update(approvalChallenges)
        .set({ status: 'invalidated', resolvedAt: now })
        .where(
          and(
            eq(approvalChallenges.userId, userId),
            eq(approvalChallenges.status, 'pending'),
            ...(keep.length > 0 ? [notInArray(approvalChallenges.id, keep)] : []),
          ),
        );

      const acknowledged: ApprovalCode[] = [];
      const pending: ApprovalCode[] = [];
      const challengeExpiry = new Date(now.getTime() + this.deps.config.challengeTtlSeconds * 1000);
      for (const code of evaluation.requiredApprovals) {
        const challenge = matching.find((c) => c.code === code);
        // An acknowledgement counts only against a challenge issued by an earlier preview.
        if (challenge && input[ACK_FLAG[code]] === true) {
          acknowledged.push(code);
          continue;
        }
        pending.push(code);
        if (!challenge) {
          await tx.insert(approvalChallenges).values({
            userId,
            cartId: cart.id,
            cartVersion: cart.version,
            profileVersion: shopper.version,
            linesHash: lh,
            addressHash: ah,
            totalPaise: total,
            code,
            createdAt: now,
            expiresAt: challengeExpiry,
          });
        }
      }

      let confirmationId: string | null = null;
      let expiresAt: Date | null = null;
      if (pending.length === 0) {
        for (const c of matching.filter((m) => acknowledged.includes(m.code as ApprovalCode))) {
          await tx
            .update(approvalChallenges)
            .set({ status: 'acknowledged', resolvedAt: now })
            .where(eq(approvalChallenges.id, c.id));
        }
        confirmationId = randomOpaque('cnf_');
        expiresAt = new Date(now.getTime() + this.deps.config.confirmationTtlSeconds * 1000);
        await tx.insert(confirmations).values({
          userId,
          tokenHash: sha256(confirmationId),
          cartId: cart.id,
          cartVersion: cart.version,
          linesHash: lh,
          profileVersion: shopper.version,
          restaurantId: restaurant.id,
          addressSnapshot: shopper.address,
          subtotalPaise: evaluation.subtotalPaise,
          feesPaise: 0,
          totalPaise: total,
          approvals: [...evaluation.requiredApprovals],
          createdAt: now,
          expiresAt,
        });
      }

      const eta = estimateEta({
        prepMinutes: Math.max(...priced.assessed.map((l) => l.row!.dish.prepMinutes)),
        restaurant: restaurant.location,
        origin: { lat: shopper.address.lat, lng: shopper.address.lng },
        basis: shopper.address.basis,
      });
      const cartDto = toCartDto(shopper, {
        cart,
        lines: priced.assessed,
        restaurant,
        subtotalPaise: evaluation.subtotalPaise,
        itemCount: evaluation.itemCount,
        violations: [],
      });
      const budget = shopper.profile.defaultBudgetPaise;
      return {
        status: pending.length === 0 ? 'ready' : 'approval_required',
        confirmation_id: confirmationId,
        expires_at: expiresAt ? expiresAt.toISOString() : null,
        cart_version: cart.version,
        restaurant: toRestaurantSummary(restaurant, eta.distanceKm),
        lines: cartDto.lines,
        subtotal_inr: paiseToInr(evaluation.subtotalPaise),
        delivery_fee_inr: 0,
        taxes_inr: 0,
        total_inr: paiseToInr(total),
        delivery: {
          address_basis: shopper.address.basis,
          address_label: safeText(shopper.address.label, 200),
          simulated_address: shopper.address.simulated,
          eta_minutes: eta.etaMinutes,
          eta_breakdown: {
            prep_minutes: eta.prepMinutes,
            distance_km: eta.distanceKm,
            travel_minutes: eta.travelMinutes,
          },
        },
        budget: {
          default_budget_inr: budget === null ? null : paiseToInr(budget),
          explicit_max_total_inr:
            cart.explicitLimitPaise === null ? null : paiseToInr(cart.explicitLimitPaise),
          within_default_budget: budget === null ? null : total <= budget,
          high_value_threshold_inr: 2000,
        },
        required_approvals: evaluation.requiredApprovals.map((code) => ({
          code,
          message: approvalMessage(code, total, budget),
          acknowledged: acknowledged.includes(code),
        })),
        pending_approvals: pending,
        human_confirmation_required: true,
        instructions:
          pending.length === 0
            ? `Show this preview to the user and place the order only after they explicitly confirm it. The confirmation id works once and expires at ${expiresAt!.toISOString()}.`
            : `Ask the user to approve: ${pending.join(', ')}. Only after they explicitly approve, call preview again with the matching acknowledge flag(s); each approval needs its own acknowledgement.`,
      };
    });
  }

  async place(userId: string, confirmationId: string): Promise<PlaceDto> {
    if (!CONFIRMATION_ID_RE.test(confirmationId)) {
      throw new DomainError('VALIDATION_ERROR', 'confirmation_id is not a valid confirmation id');
    }
    const hash = sha256(confirmationId);
    try {
      return await this.#place(userId, hash);
    } catch (error) {
      // Backstop for the unique (confirmation_id) index: a concurrent placement won the race.
      if (isUniqueViolation(error, 'orders_confirmation_key')) return this.#replay(userId, hash);
      throw error;
    }
  }

  async #place(userId: string, hash: Buffer): Promise<PlaceDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      // 1–3. Resolve the confirmation by hash AND owner; another user's id looks missing.
      const [found] = await tx
        .select({ id: confirmations.id })
        .from(confirmations)
        .where(and(eq(confirmations.tokenHash, hash), eq(confirmations.userId, userId)));
      if (!found) {
        throw new DomainError(
          'CONFIRMATION_NOT_FOUND',
          'Unknown confirmation id. Preview the order again.',
        );
      }
      // 5. Locks in the global order: profile → cart → confirmation.
      const shopper = await loadShopper(tx, userId, 'share');
      const [cart] = await tx.select().from(carts).where(eq(carts.userId, userId)).for('update');
      const [c] = await tx
        .select()
        .from(confirmations)
        .where(eq(confirmations.id, found.id))
        .for('update');
      if (!c)
        throw new DomainError(
          'CONFIRMATION_NOT_FOUND',
          'Unknown confirmation id. Preview the order again.',
        );

      // 4. Status and expiry. A used confirmation is an idempotent replay, never a new order.
      if (c.status === 'used') return this.#replayTx(tx, userId, c.id);
      if (c.status === 'superseded') {
        throw new DomainError(
          'CONFIRMATION_EXPIRED',
          'This confirmation was replaced by a newer preview. Use the latest preview.',
          {
            reason: 'superseded',
          },
        );
      }
      if (c.expiresAt.getTime() <= now.getTime()) {
        throw new DomainError(
          'CONFIRMATION_EXPIRED',
          'This confirmation has expired. Preview the order again.',
          {
            reason: 'expired',
          },
        );
      }
      // 6. Cart, profile and address must be exactly what was previewed.
      const stale = (what: string, message: string): never => {
        throw new DomainError('PREVIEW_STALE', message, { reason: what });
      };
      if (!cart || cart.id !== c.cartId || cart.version !== c.cartVersion) {
        stale('cart_changed', 'The cart changed after the preview. Preview the order again.');
      }
      if (shopper.version !== c.profileVersion) {
        stale(
          'profile_changed',
          'Your profile changed after the preview. Preview the order again.',
        );
      }
      if (!addressHash(shopper.address).equals(addressHash(c.addressSnapshot as AddressSnapshot))) {
        stale(
          'address_changed',
          'The delivery address changed after the preview. Preview the order again.',
        );
      }
      // 7–11. Re-read authoritative prices and availability (share-locked) and re-run every rule.
      const priced = await priceCart(
        tx,
        shopper,
        cart!.id,
        cart!.explicitLimitPaise,
        c.approvals as ApprovalCode[],
      );
      const { evaluation } = priced;
      if (evaluation.violations.length > 0) throwViolations(evaluation.violations);
      const restaurant = priced.rows.get(priced.lines[0]!.dishId)!.restaurant;
      // 12. The priced lines and total must equal the preview snapshot.
      if (
        restaurant.id !== c.restaurantId ||
        !linesHash(restaurant.id, priced.assessed).equals(c.linesHash)
      ) {
        stale(
          'price_changed',
          'Prices or items changed after the preview. Preview the order again to see the new total.',
        );
      }
      if (evaluation.totalPaise !== c.totalPaise) {
        stale('total_changed', 'The total changed after the preview. Preview the order again.');
      }
      if (evaluation.pendingApprovals.length > 0) {
        stale(
          'approvals_changed',
          'This order now needs an approval that was not given. Preview the order again.',
        );
      }

      // 13–15. Create the order, immutable line snapshots and the first status event.
      const maxPrep = Math.max(...priced.assessed.map((l) => l.row!.dish.prepMinutes));
      const address = c.addressSnapshot as AddressSnapshot;
      const eta = estimateEta({
        prepMinutes: maxPrep,
        restaurant: restaurant.location,
        origin: { lat: address.lat, lng: address.lng },
        basis: address.basis,
      });
      const schedule = buildSchedule(eta.etaMinutes, maxPrep, this.deps.config.simTimeScale);
      const orderId = newOrderId();
      const [order] = await tx
        .insert(orders)
        .values({
          id: orderId,
          userId,
          confirmationId: c.id,
          restaurantId: restaurant.id,
          addressSnapshot: c.addressSnapshot,
          subtotalPaise: evaluation.subtotalPaise,
          feesPaise: 0,
          totalPaise: evaluation.totalPaise,
          approvals: [...c.approvals],
          schedule,
          placedAt: now,
          status: 'PLACED',
          statusUpdatedAt: now,
          etaMinutes: eta.etaMinutes,
          estimatedDeliveryAt: scheduledAt(now, schedule, 'DELIVERED'),
        })
        .returning();
      await tx.insert(orderItems).values(
        priced.assessed.map((l, i) => ({
          orderId,
          lineNo: i + 1,
          dishId: l.dishId,
          dishName: l.row!.dish.name,
          vegType: l.row!.dish.vegType,
          allergens: [...l.row!.dish.allergens],
          unitPricePaise: l.row!.dish.pricePaise,
          quantity: l.quantity,
          lineTotalPaise: l.row!.dish.pricePaise * l.quantity,
        })),
      );
      await tx
        .insert(orderStatusEvents)
        .values({ orderId, status: 'PLACED', source: 'user', occurredAt: now });
      // 16. Consume the confirmation (single use).
      await tx
        .update(confirmations)
        .set({ status: 'used', consumedAt: now })
        .where(eq(confirmations.id, c.id));
      // 17. Empty the cart; the task's spending limit ends with the task.
      await tx.delete(cartItems).where(eq(cartItems.cartId, cart!.id));
      await tx
        .update(carts)
        .set({
          restaurantId: null,
          version: sql`${carts.version} + 1`,
          explicitLimitPaise: null,
          limitSetAt: null,
          updatedAt: now,
        })
        .where(eq(carts.id, cart!.id));
      await invalidateCheckout(tx, userId, now);
      // 18. Commit happens when this callback returns.
      return { order: await buildPlacedOrderDto(tx, order!), replayed: false, cart_cleared: true };
    });
  }

  /**
   * V2.2: the row id of the user's confirmation for this confirmation id, or null. The row id is
   * not a credential (placing needs the confirmation id itself); Genie keeps it in conversation
   * state so it can always ask what became of the confirmation.
   */
  async confirmationRef(userId: string, confirmationId: string): Promise<string | null> {
    if (!CONFIRMATION_ID_RE.test(confirmationId)) return null;
    const [c] = await this.deps.db.orm
      .select({ id: confirmations.id })
      .from(confirmations)
      .where(
        and(eq(confirmations.tokenHash, sha256(confirmationId)), eq(confirmations.userId, userId)),
      );
    return c?.id ?? null;
  }

  /**
   * V2.2 (K-01): what became of the user's confirmation `confirmationRowId`. It locks the
   * confirmation row first, so a placement still in progress finishes before the answer is read.
   * A confirmation without an order that is expired, or any such confirmation with `settle`, is
   * withdrawn (marked superseded) in the same transaction, so every "none" answer is final: it
   * cannot be overtaken by a placement that started earlier. It never creates an order.
   */
  async confirmationOutcome(
    userId: string,
    confirmationRowId: string,
    opts: { settle: boolean },
  ): Promise<ConfirmationOutcome> {
    if (!UUID_RE.test(confirmationRowId)) return { kind: 'none', reason: 'missing' };
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const [c] = await tx
        .select({
          id: confirmations.id,
          status: confirmations.status,
          expiresAt: confirmations.expiresAt,
        })
        .from(confirmations)
        .where(and(eq(confirmations.id, confirmationRowId), eq(confirmations.userId, userId)))
        .for('update');
      const [order] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.confirmationId, confirmationRowId), eq(orders.userId, userId)));
      if (order) return { kind: 'placed', order: await buildPlacedOrderDto(tx, order) };
      if (!c) return { kind: 'none', reason: 'missing' };
      if (c.status === 'used') {
        // Used means an order was created in the same transaction; it must exist.
        throw new DomainError('SERVICE_UNAVAILABLE', 'The order outcome could not be read');
      }
      if (c.status === 'superseded') return { kind: 'none', reason: 'superseded' };
      const expired = c.expiresAt.getTime() <= now.getTime();
      if (!expired && !opts.settle) {
        return { kind: 'pending', expires_at: c.expiresAt.toISOString() };
      }
      // An expired confirmation is withdrawn too: a placement that read the clock just before
      // expiry and is still waiting for this row lock then fails instead of committing later.
      await tx
        .update(confirmations)
        .set({ status: 'superseded' })
        .where(and(eq(confirmations.id, c.id), eq(confirmations.status, 'issued')));
      return { kind: 'none', reason: expired ? 'expired' : 'withdrawn' };
    });
  }

  async #replay(userId: string, hash: Buffer): Promise<PlaceDto> {
    return withTx(this.deps.db, async (tx) => {
      const [c] = await tx
        .select({ id: confirmations.id })
        .from(confirmations)
        .where(and(eq(confirmations.tokenHash, hash), eq(confirmations.userId, userId)));
      if (!c)
        throw new DomainError(
          'CONFIRMATION_NOT_FOUND',
          'Unknown confirmation id. Preview the order again.',
        );
      return this.#replayTx(tx, userId, c.id);
    });
  }

  async #replayTx(tx: Tx, userId: string, confirmationRowId: string): Promise<PlaceDto> {
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.confirmationId, confirmationRowId), eq(orders.userId, userId)));
    if (!order)
      throw new DomainError('CONFIRMATION_EXPIRED', 'This confirmation can no longer be used.');
    return { order: await buildPlacedOrderDto(tx, order), replayed: true, cart_cleared: false };
  }

  async #applyToolLimit(userId: string, limitPaise: number): Promise<void> {
    const now = this.deps.clock();
    await withTx(this.deps.db, async (tx) => {
      await loadShopper(tx, userId, 'share');
      const cart = await getOrCreateCartForUpdate(tx, userId, now);
      const current = cart.explicitLimitPaise;
      if (current !== null && limitPaise > current) {
        throw new DomainError(
          'SPENDING_LIMIT_LOCKED',
          `A spending limit of ${formatInr(current)} is already set for this order. A tool request cannot raise it; the user must raise or remove it themselves in the Twiggy app.`,
          { current_limit_inr: paiseToInr(current), requested_limit_inr: paiseToInr(limitPaise) },
        );
      }
      if (current === limitPaise) return;
      await tx
        .update(carts)
        .set({ explicitLimitPaise: limitPaise, limitSetAt: now, updatedAt: now })
        .where(eq(carts.id, cart.id));
      await invalidateCheckout(tx, userId, now);
    });
  }
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  const e = error as {
    code?: string;
    constraint_name?: string;
    cause?: { code?: string; constraint_name?: string };
  };
  const inner = e.cause ?? e;
  return inner.code === '23505' && inner.constraint_name === constraint;
}
