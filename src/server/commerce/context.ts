import { and, eq } from 'drizzle-orm';

import type { Database, Orm } from '../db/client.js';
import { approvalChallenges, confirmations } from '../db/schema.js';

/** A Drizzle transaction handle (same API as the ORM). */
export type Tx = Parameters<Parameters<Orm['transaction']>[0]>[0];
export type Exec = Orm | Tx;

/** Injected clock: production uses wall time; tests pass deterministic times. */
export type Clock = () => Date;

export interface CommerceConfig {
  /** Confirmation id lifetime (R02: 10 minutes). */
  readonly confirmationTtlSeconds: number;
  /** Approval challenge lifetime. */
  readonly challengeTtlSeconds: number;
  /** Lifecycle compression: 0.1 means a 43-minute ETA completes in about 4.3 minutes. */
  readonly simTimeScale: number;
}

export const DEFAULT_COMMERCE_CONFIG: CommerceConfig = {
  confirmationTtlSeconds: 600,
  challengeTtlSeconds: 600,
  simTimeScale: 0.1,
};

export interface CommerceDeps {
  readonly db: Database;
  readonly clock: Clock;
  readonly config: CommerceConfig;
}

/**
 * Lock order used by every transaction that touches checkout state (prevents deadlocks):
 *   profiles → carts → cart_items → restaurants/dishes (FOR SHARE) → confirmations
 *   → approval_challenges → orders → order_items / order_status_events
 * Isolation is READ COMMITTED; correctness comes from these row locks plus unique constraints
 * (one cart per user, one issued confirmation per user, one order per confirmation).
 */
export async function withTx<T>(db: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.orm.transaction(fn, { isolationLevel: 'read committed' });
}

/**
 * Supersedes the user's live confirmation and invalidates pending approval challenges. Called
 * by every cart mutation, profile or address change and new preview, inside its transaction.
 */
export async function invalidateCheckout(tx: Tx, userId: string, now: Date): Promise<void> {
  await tx
    .update(confirmations)
    .set({ status: 'superseded' })
    .where(and(eq(confirmations.userId, userId), eq(confirmations.status, 'issued')));
  await tx
    .update(approvalChallenges)
    .set({ status: 'invalidated', resolvedAt: now })
    .where(and(eq(approvalChallenges.userId, userId), eq(approvalChallenges.status, 'pending')));
}
