import { and, asc, desc, eq, notInArray } from 'drizzle-orm';
import { z } from 'zod';

import { orderItems, orderStatusEvents, orders, restaurants } from '../db/schema.js';
import { safeText } from '../domain/projections.js';
import type { CommerceDeps, Tx } from './context.js';
import { withTx } from './context.js';
import { DomainError } from './errors.js';
import { OrderId } from './inputs.js';
import type { OrderStatus, Schedule } from './lifecycle.js';
import { CANCELLABLE, TERMINAL, dueTransitions, isSchedule } from './lifecycle.js';
import { paiseToInr } from './money-dto.js';
import type { AddressSnapshot } from './profile.js';

/**
 * Orders: retrieval, history, tracking, cancellation and the lifecycle sweep. Every query is
 * scoped by the authenticated user id; another user's order is indistinguishable from a
 * missing one (NOT_FOUND). Status changes take a row lock on the order, so progression and
 * cancellation serialise: a cancel either happens before the order reaches PREPARING or is
 * refused, never both.
 */
type OrderRow = typeof orders.$inferSelect;

export const CancelInputSchema = z
  .object({ reason: z.string().trim().max(200).optional() })
  .strict();

export interface PlacedOrderDto {
  order_id: string;
  status: OrderStatus;
  placed_at: string;
  restaurant: { id: string; name: string };
  lines: { dish_id: string; name: string; quantity: number; unit_price_inr: number }[];
  total_inr: number;
  eta_minutes: number;
  estimated_delivery_at: string;
  delivery_address_label: string;
  simulated: true;
}

export interface TrackDto {
  order_id: string;
  status: OrderStatus;
  status_history: { status: OrderStatus; at: string }[];
  estimated_delivery_at: string | null;
  eta_minutes_remaining: number | null;
  cancellable: boolean;
  restaurant: { id: string; name: string };
  total_inr: number;
  time_scale: number;
  simulated: true;
}

export interface OrderDetailDto extends TrackDto {
  placed_at: string;
  lines: {
    dish_id: string;
    name: string;
    quantity: number;
    unit_price_inr: number;
    line_total_inr: number;
    veg_type: string;
    recorded_allergens: string[];
  }[];
  subtotal_inr: number;
  delivery_fee_inr: number;
  taxes_inr: number;
  approvals: string[];
  delivery_address_label: string;
  eta_minutes: number;
  cancelled_at: string | null;
}

export interface OrderSummaryDto {
  order_id: string;
  status: OrderStatus;
  placed_at: string;
  restaurant: { id: string; name: string };
  total_inr: number;
  item_count: number;
}

export interface CancelDto {
  order_id: string;
  status: 'CANCELLED';
  cancelled_at: string;
  already_cancelled: boolean;
}

function schedule(o: OrderRow): Schedule {
  if (!isSchedule(o.schedule)) throw new Error(`order ${o.id} has an invalid schedule`);
  return o.schedule;
}

async function restaurantName(tx: Tx, id: string): Promise<string> {
  const [r] = await tx
    .select({ name: restaurants.name })
    .from(restaurants)
    .where(eq(restaurants.id, id));
  return safeText(r?.name ?? id);
}

/**
 * Locks one order and inserts every lifecycle event that is due, stamped with its scheduled
 * time. Idempotent (unique (order_id, status)); safe to call from reads, cancels and sweeps.
 */
export async function lockAndAdvance(
  tx: Tx,
  orderId: string,
  userId: string | null,
  now: Date,
): Promise<OrderRow | null> {
  const where = userId
    ? and(eq(orders.id, orderId), eq(orders.userId, userId))
    : eq(orders.id, orderId);
  const [o] = await tx.select().from(orders).where(where).for('update');
  if (!o) return null;
  const due = dueTransitions(o.placedAt, schedule(o), o.status, now);
  if (due.length === 0) return o;
  for (const t of due) {
    await tx
      .insert(orderStatusEvents)
      .values({ orderId: o.id, status: t.status, source: 'schedule', occurredAt: t.at })
      .onConflictDoNothing();
  }
  const last = due[due.length - 1]!;
  await tx
    .update(orders)
    .set({ status: last.status, statusUpdatedAt: last.at })
    .where(eq(orders.id, o.id));
  return { ...o, status: last.status, statusUpdatedAt: last.at };
}

export async function buildPlacedOrderDto(tx: Tx, o: OrderRow): Promise<PlacedOrderDto> {
  const items = await tx
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, o.id))
    .orderBy(asc(orderItems.lineNo));
  return {
    order_id: o.id,
    status: o.status,
    placed_at: o.placedAt.toISOString(),
    restaurant: { id: o.restaurantId, name: await restaurantName(tx, o.restaurantId) },
    lines: items.map((i) => ({
      dish_id: i.dishId,
      name: safeText(i.dishName),
      quantity: i.quantity,
      unit_price_inr: paiseToInr(i.unitPricePaise),
    })),
    total_inr: paiseToInr(o.totalPaise),
    eta_minutes: o.etaMinutes,
    estimated_delivery_at: o.estimatedDeliveryAt.toISOString(),
    delivery_address_label: safeText((o.addressSnapshot as AddressSnapshot).label, 200),
    simulated: true,
  };
}

export class OrderService {
  constructor(private readonly deps: CommerceDeps) {}

  async track(userId: string, orderId?: string): Promise<TrackDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const id = orderId ?? (await this.#latestId(tx, userId));
      const o = id ? await lockAndAdvance(tx, this.#checkId(id), userId, now) : null;
      if (!o)
        throw new DomainError('NOT_FOUND', orderId ? 'Order not found' : 'You have no orders yet');
      return this.#trackDto(tx, o, now);
    });
  }

  async get(userId: string, orderId: string): Promise<OrderDetailDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const o = await lockAndAdvance(tx, this.#checkId(orderId), userId, now);
      if (!o) throw new DomainError('NOT_FOUND', 'Order not found');
      const track = await this.#trackDto(tx, o, now);
      const items = await tx
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, o.id))
        .orderBy(asc(orderItems.lineNo));
      return {
        ...track,
        placed_at: o.placedAt.toISOString(),
        lines: items.map((i) => ({
          dish_id: i.dishId,
          name: safeText(i.dishName),
          quantity: i.quantity,
          unit_price_inr: paiseToInr(i.unitPricePaise),
          line_total_inr: paiseToInr(i.lineTotalPaise),
          veg_type: i.vegType,
          recorded_allergens: [...i.allergens],
        })),
        subtotal_inr: paiseToInr(o.subtotalPaise),
        delivery_fee_inr: paiseToInr(o.feesPaise),
        taxes_inr: 0,
        approvals: [...o.approvals],
        delivery_address_label: safeText((o.addressSnapshot as AddressSnapshot).label, 200),
        eta_minutes: o.etaMinutes,
        cancelled_at: o.cancelledAt ? o.cancelledAt.toISOString() : null,
      };
    });
  }

  async list(userId: string, limit = 20): Promise<{ orders: OrderSummaryDto[] }> {
    const now = this.deps.clock();
    const n = Math.min(Math.max(1, Math.trunc(limit)), 50);
    return withTx(this.deps.db, async (tx) => {
      const rows = await tx
        .select({ id: orders.id, status: orders.status })
        .from(orders)
        .where(eq(orders.userId, userId))
        .orderBy(desc(orders.placedAt), desc(orders.id))
        .limit(n);
      const out: OrderSummaryDto[] = [];
      for (const r of rows) {
        const o = await lockAndAdvance(tx, r.id, userId, now);
        if (!o) continue;
        const items = await tx
          .select({ q: orderItems.quantity })
          .from(orderItems)
          .where(eq(orderItems.orderId, o.id));
        out.push({
          order_id: o.id,
          status: o.status,
          placed_at: o.placedAt.toISOString(),
          restaurant: { id: o.restaurantId, name: await restaurantName(tx, o.restaurantId) },
          total_inr: paiseToInr(o.totalPaise),
          item_count: items.reduce((s, i) => s + i.q, 0),
        });
      }
      return { orders: out };
    });
  }

  async cancel(userId: string, orderId: string, reason?: string): Promise<CancelDto> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      // Advance first: if the schedule says the kitchen already started, cancelling is refused.
      const o = await lockAndAdvance(tx, this.#checkId(orderId), userId, now);
      if (!o) throw new DomainError('NOT_FOUND', 'Order not found');
      if (o.status === 'CANCELLED') {
        return {
          order_id: o.id,
          status: 'CANCELLED',
          cancelled_at: o.cancelledAt!.toISOString(),
          already_cancelled: true,
        };
      }
      if (!CANCELLABLE.has(o.status)) {
        throw new DomainError(
          'CANCEL_NOT_ALLOWED',
          `This order is ${o.status.replace(/_/g, ' ').toLowerCase()} and can no longer be cancelled`,
          { status: o.status, cancellable_statuses: [...CANCELLABLE] },
        );
      }
      await tx
        .update(orders)
        .set({
          status: 'CANCELLED',
          cancelledAt: now,
          cancelReason: reason ? safeText(reason, 200) : null,
          statusUpdatedAt: now,
        })
        .where(eq(orders.id, o.id));
      await tx
        .insert(orderStatusEvents)
        .values({ orderId: o.id, status: 'CANCELLED', source: 'user', occurredAt: now });
      return {
        order_id: o.id,
        status: 'CANCELLED',
        cancelled_at: now.toISOString(),
        already_cancelled: false,
      };
    });
  }

  /**
   * Background sweep: materialises due lifecycle events for active orders (also after a
   * restart). Returns the number of orders whose status changed. Reads do the same lazily,
   * so correctness never depends on this timer; it keeps stored state fresh for live updates.
   */
  async advanceDue(limit = 200): Promise<number> {
    const now = this.deps.clock();
    const active = await this.deps.db.orm
      .select({ id: orders.id, status: orders.status })
      .from(orders)
      .where(notInArray(orders.status, [...TERMINAL]))
      .orderBy(asc(orders.placedAt))
      .limit(limit);
    let changed = 0;
    for (const a of active) {
      const o = await withTx(this.deps.db, (tx) => lockAndAdvance(tx, a.id, null, now));
      if (o && o.status !== a.status) changed += 1;
    }
    return changed;
  }

  #checkId(id: string): string {
    if (!OrderId.safeParse(id).success) throw new DomainError('NOT_FOUND', 'Order not found');
    return id;
  }

  async #latestId(tx: Tx, userId: string): Promise<string | null> {
    const [row] = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(desc(orders.placedAt), desc(orders.id))
      .limit(1);
    return row?.id ?? null;
  }

  async #trackDto(tx: Tx, o: OrderRow, now: Date): Promise<TrackDto> {
    const events = await tx
      .select({ status: orderStatusEvents.status, at: orderStatusEvents.occurredAt })
      .from(orderStatusEvents)
      .where(eq(orderStatusEvents.orderId, o.id))
      .orderBy(asc(orderStatusEvents.occurredAt), asc(orderStatusEvents.id));
    const terminal = TERMINAL.has(o.status);
    const remainingMs = o.estimatedDeliveryAt.getTime() - now.getTime();
    return {
      order_id: o.id,
      status: o.status,
      status_history: events.map((e) => ({ status: e.status, at: e.at.toISOString() })),
      estimated_delivery_at: o.status === 'CANCELLED' ? null : o.estimatedDeliveryAt.toISOString(),
      eta_minutes_remaining: terminal ? null : Math.max(0, Math.ceil(remainingMs / 60_000)),
      cancellable: CANCELLABLE.has(o.status),
      restaurant: { id: o.restaurantId, name: await restaurantName(tx, o.restaurantId) },
      total_inr: paiseToInr(o.totalPaise),
      time_scale: schedule(o).time_scale,
      simulated: true,
    };
  }
}
