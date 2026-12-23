/**
 * Simulated order lifecycle (decision D25: derived from a stored schedule, no timers needed).
 *
 *   PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED      (CANCELLED from PLACED/ACCEPTED)
 *
 * At placement we store a schedule of offsets (seconds after placed_at). Status is advanced
 * lazily whenever an order is read or cancelled, and by a background sweep, by inserting the
 * due events with their *scheduled* timestamps. The result is deterministic, survives restarts
 * (nothing lives only in memory), and is idempotent: events are unique per (order, status).
 *
 * Real-time offsets in minutes, then multiplied by SIM_TIME_SCALE (default 0.1, so a 43-minute
 * ETA completes in about 4.3 minutes; R02 product spec):
 *   ACCEPTED 2 · PREPARING 5 · OUT_FOR_DELIVERY max(prep, 6) · DELIVERED max(eta, out + 1)
 * This is a simulation for a demo; nothing is delivered.
 */
export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const SCHEDULED: readonly ScheduledStatus[] = [
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];
export type ScheduledStatus = 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED';

export const CANCELLABLE: ReadonlySet<OrderStatus> = new Set(['PLACED', 'ACCEPTED']);
export const TERMINAL: ReadonlySet<OrderStatus> = new Set(['DELIVERED', 'CANCELLED']);

export interface Schedule {
  readonly time_scale: number;
  /** Seconds after placed_at at which each status becomes due (strictly increasing). */
  readonly offsets_s: Readonly<Record<ScheduledStatus, number>>;
  /** Unscaled minutes, for display ("simulated 43-minute delivery"). */
  readonly real_minutes: Readonly<Record<ScheduledStatus, number>>;
}

export function rank(status: OrderStatus): number {
  return ORDER_STATUSES.indexOf(status);
}

export function buildSchedule(
  etaMinutes: number,
  prepMinutes: number,
  timeScale: number,
): Schedule {
  if (!(timeScale > 0 && timeScale <= 1)) throw new Error('time scale must be in (0, 1]');
  const out = Math.max(prepMinutes, 6);
  const real: Record<ScheduledStatus, number> = {
    ACCEPTED: 2,
    PREPARING: 5,
    OUT_FOR_DELIVERY: out,
    DELIVERED: Math.max(etaMinutes, out + 1),
  };
  const offsets = {} as Record<ScheduledStatus, number>;
  let previous = 0;
  for (const s of SCHEDULED) {
    previous = Math.max(previous + 1, Math.round(real[s] * 60 * timeScale));
    offsets[s] = previous;
  }
  return { time_scale: timeScale, offsets_s: offsets, real_minutes: real };
}

export function scheduledAt(placedAt: Date, schedule: Schedule, status: ScheduledStatus): Date {
  return new Date(placedAt.getTime() + schedule.offsets_s[status] * 1000);
}

/** Statuses that are due at `now` and not yet reached, in order, with their scheduled times. */
export function dueTransitions(
  placedAt: Date,
  schedule: Schedule,
  current: OrderStatus,
  now: Date,
): { status: ScheduledStatus; at: Date }[] {
  if (TERMINAL.has(current)) return [];
  return SCHEDULED.filter((s) => rank(s) > rank(current))
    .map((s) => ({ status: s, at: scheduledAt(placedAt, schedule, s) }))
    .filter((t) => t.at.getTime() <= now.getTime());
}

export function isSchedule(value: unknown): value is Schedule {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<Schedule>;
  return (
    typeof v.time_scale === 'number' &&
    typeof v.offsets_s === 'object' &&
    v.offsets_s !== null &&
    SCHEDULED.every((s) => Number.isInteger((v.offsets_s as Record<string, unknown>)[s]))
  );
}
