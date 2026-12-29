import { and, eq } from 'drizzle-orm';

import type { Database, Orm } from '../db/client.js';
import { classifyDbError } from '../db/errors.js';
import type { WriteFence } from '../db/fence.js';
import { currentFence } from '../db/fence.js';
import { approvalChallenges, confirmations, genieConversations } from '../db/schema.js';
import { DomainError } from './errors.js';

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
 *   idempotency_keys (V2.3) → genie_conversations (V2.3 fence, FOR SHARE) → profiles → carts → cart_items → restaurants/dishes (FOR SHARE) → confirmations
 *   → approval_challenges → orders → order_items / order_status_events
 * Isolation is READ COMMITTED; correctness comes from these row locks plus unique constraints
 * (one cart per user, one issued confirmation per user, one order per confirmation).
 */
export async function withTx<T>(db: Database, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const fence = currentFence();
  // queued → body → commit; 'abandoned' when the acquire timeout fired first (V2.3).
  let phase: 'queued' | 'body' | 'commit' | 'abandoned' = 'queued';
  const run = db.orm.transaction(
    async (tx) => {
      if (phase === 'abandoned') throw new AbandonedTransaction();
      phase = 'body';
      if (fence) await assertFence(tx, fence);
      const out = await fn(tx);
      phase = 'commit';
      return out;
    },
    { isolationLevel: 'read committed' },
  );
  const limit = db.acquireTimeoutMs;
  let timer: NodeJS.Timeout | undefined;
  const raced =
    limit === null
      ? run
      : Promise.race([
          run,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              if (phase !== 'queued') return;
              phase = 'abandoned';
              // The queued transaction rolls back as soon as it gets a connection.
              run.catch(() => undefined);
              reject(
                new DomainError(
                  'SERVICE_UNAVAILABLE',
                  'The service is busy right now; nothing was changed. Please retry shortly.',
                  { rolled_back: true },
                ),
              );
            }, limit);
          }),
        ]);
  try {
    return await raced;
  } catch (error) {
    throw translateTxError(error, phase);
  } finally {
    clearTimeout(timer);
  }
}

class AbandonedTransaction extends Error {}

/** Runs `fn` in the caller's transaction when there is one, otherwise in a new one. */
export function inTx<T>(db: Database, tx: Tx | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return tx ? fn(tx) : withTx(db, fn);
}

/**
 * V2.3 (O-01): a database failure inside a transaction becomes a precise, safe answer. Before
 * COMMIT the server rolls the transaction back, so the client may retry; a connection lost
 * during COMMIT leaves the outcome unknown, which must never be reported as retryable.
 */
function translateTxError(error: unknown, phase: string): unknown {
  if (error instanceof DomainError || error instanceof AbandonedTransaction) return error;
  const kind = classifyDbError(error);
  // A known rollback (timeouts, deadlock, idle kill) wins over the phase: nothing committed.
  if (kind === 'connection' && phase === 'commit') {
    return new DomainError(
      'OUTCOME_UNKNOWN',
      'The database connection was lost while saving, so the change may or may not have been applied. Check the current state before trying again.',
    );
  }
  if (kind === 'connection' || kind === 'rolled_back') {
    return new DomainError(
      'SERVICE_UNAVAILABLE',
      'The database was briefly unavailable; nothing was changed. Please retry.',
      { rolled_back: true },
    );
  }
  return error;
}

/** The fencing check: the lease must still carry this turn's token (share-locked to commit). */
async function assertFence(tx: Tx, fence: WriteFence): Promise<void> {
  const [row] = await tx
    .select({ id: genieConversations.id })
    .from(genieConversations)
    .where(
      and(
        eq(genieConversations.id, fence.conversationId),
        eq(genieConversations.leaseToken, fence.leaseToken),
      ),
    )
    .for('share');
  if (!row) {
    throw new DomainError(
      'CONVERSATION_LEASE_LOST',
      'This conversation was taken over by a newer request, so this step was not carried out.',
    );
  }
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
