import { createHash } from 'node:crypto';

import { and, eq, gt, isNotNull, lt } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import { genieConversations, idempotencyKeys } from '../db/schema.js';
import type { Clock, Tx } from './context.js';
import { withTx } from './context.js';
import { DomainError } from './errors.js';

/**
 * V2.3 idempotency (K-02, K-03). A client sends `Idempotency-Key: <opaque id>` and reuses it only
 * to retry the same request after a lost or interrupted response. The record is scoped to the
 * authenticated user and the operation; the conversation (for Genie) and the canonical request
 * are part of the request digest, so the same key with a different body, path or conversation
 * is rejected instead of replayed.
 *
 * Guarantee: effectively-once execution of the business operation per key, not exactly-once
 * network delivery. A request may reach the server more than once; its effect is applied at most
 * once and every later delivery receives the first outcome (or an explicit "interrupted").
 */

export type IdempotencyScope = 'cart.mutation' | 'genie.message' | 'genie.action' | 'genie.preview';

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

export const sha256 = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

/** Parses the header; null when absent (V1 behaviour). Malformed keys are a validation error. */
export function parseIdempotencyKey(header: string | undefined): Buffer | null {
  if (header === undefined) return null;
  const key = header.trim();
  if (!KEY_RE.test(key)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Idempotency-Key must be 8–128 characters of letters, digits, ".", "_", ":" or "-"',
    );
  }
  return sha256(key);
}

/** Canonical JSON (sorted object keys) so equivalent bodies hash identically. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const requestDigest = (parts: unknown): Buffer => sha256(canonicalJson(parts));

export interface IdempotencyClaim {
  readonly userId: string;
  readonly scope: IdempotencyScope;
  readonly keyHash: Buffer;
  readonly requestHash: Buffer;
}

export interface StoredOutcome {
  readonly status: number;
  readonly body: unknown;
}

export type IdempotencyRecord = typeof idempotencyKeys.$inferSelect;

const pk = (c: Pick<IdempotencyClaim, 'userId' | 'scope' | 'keyHash'>) =>
  and(
    eq(idempotencyKeys.userId, c.userId),
    eq(idempotencyKeys.scope, c.scope),
    eq(idempotencyKeys.keyHash, c.keyHash),
  );

export class IdempotencyService {
  constructor(private readonly deps: { db: Database; clock: Clock }) {}

  /**
   * REST mutations: claims the key and runs `fn` in ONE transaction, and stores the response in
   * it. A concurrent duplicate waits on the key's index entry until the first commits, then
   * replays its response; if the first rolled back, the duplicate runs instead. A request that
   * fails leaves no record (nothing was applied), so retrying it runs it again.
   */
  async run(
    claim: IdempotencyClaim,
    fn: (tx: Tx) => Promise<StoredOutcome>,
  ): Promise<StoredOutcome & { replayed: boolean }> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const won = await this.#claim(tx, claim, now, { status: 'in_progress' });
      if (!won) {
        const row = await this.#existing(tx, claim);
        if (row.status !== 'completed' || row.response === null || row.responseStatus === null) {
          throw new DomainError(
            'IDEMPOTENCY_IN_PROGRESS',
            'A request with this Idempotency-Key is still being processed. Retry shortly.',
          );
        }
        return { status: row.responseStatus, body: row.response, replayed: true };
      }
      const out = await fn(tx);
      await tx
        .update(idempotencyKeys)
        .set({
          status: 'completed',
          responseStatus: out.status,
          response: out.body,
          updatedAt: now,
        })
        .where(pk(claim));
      return { ...out, replayed: false };
    });
  }

  /**
   * Genie turns: inside the transaction that starts the turn (the caller holds the conversation
   * lease). Returns null when this request now owns the key, otherwise the existing record
   * (after checking that it is the same request).
   */
  async claimTurn(
    tx: Tx,
    claim: IdempotencyClaim,
    conversationId: string,
    leaseEpoch: number,
  ): Promise<IdempotencyRecord | null> {
    const now = this.deps.clock();
    const won = await this.#claim(tx, claim, now, {
      status: 'in_progress',
      conversationId,
      leaseEpoch,
    });
    return won ? null : this.#existing(tx, claim);
  }

  /** Marks a claimed turn finished with its outcome (in the caller's fenced transaction). */
  async completeTurn(tx: Tx, claim: IdempotencyClaim, outcome: StoredOutcome): Promise<void> {
    await tx
      .update(idempotencyKeys)
      .set({
        status: 'completed',
        responseStatus: outcome.status,
        response: outcome.body,
        updatedAt: this.deps.clock(),
      })
      .where(and(pk(claim), eq(idempotencyKeys.status, 'in_progress')));
  }

  /** An in-progress turn whose lease is gone: record it as interrupted (never re-run it). */
  async markInterrupted(tx: Tx, claim: IdempotencyClaim, outcome: StoredOutcome): Promise<void> {
    await tx
      .update(idempotencyKeys)
      .set({
        status: 'interrupted',
        responseStatus: outcome.status,
        response: outcome.body,
        updatedAt: this.deps.clock(),
      })
      .where(and(pk(claim), eq(idempotencyKeys.status, 'in_progress')));
  }

  /** Read-only look-up (pre-check before streaming; not authoritative). */
  async find(
    claim: Pick<IdempotencyClaim, 'userId' | 'scope' | 'keyHash'>,
  ): Promise<IdempotencyRecord | null> {
    const [row] = await this.deps.db.orm.select().from(idempotencyKeys).where(pk(claim));
    return row && row.expiresAt > this.deps.clock() ? row : null;
  }

  /** Is the turn that claimed `row` still running (its lease epoch still holds the lease)? */
  async turnAlive(row: IdempotencyRecord): Promise<boolean> {
    if (!row.conversationId || row.leaseEpoch === null) return false;
    const [c] = await this.deps.db.orm
      .select({ id: genieConversations.id })
      .from(genieConversations)
      .where(
        and(
          eq(genieConversations.id, row.conversationId),
          eq(genieConversations.leaseEpoch, row.leaseEpoch),
          isNotNull(genieConversations.leaseToken),
          gt(genieConversations.busyUntil, this.deps.clock()),
        ),
      );
    return c !== undefined;
  }

  /**
   * Deletes expired records in batches. A record whose Genie turn still holds its lease is kept
   * even past its expiry, so an operation in flight never loses its key.
   */
  async purgeExpired(batch = 5_000): Promise<number> {
    const now = this.deps.clock();
    let total = 0;
    for (let round = 0; round < 100; round++) {
      const rows = await this.deps.db.sql<{ n: number }[]>`
        with doomed as (
          select k.ctid from idempotency_keys k
          where k.expires_at < ${now.toISOString()}::timestamptz
            and not (
              k.status = 'in_progress' and exists (
                select 1 from genie_conversations c
                where c.id = k.conversation_id and c.lease_epoch = k.lease_epoch
                  and c.lease_token is not null and c.busy_until > ${now.toISOString()}::timestamptz))
          limit ${batch})
        delete from idempotency_keys where ctid in (select ctid from doomed)
        returning 1 as n`;
      total += rows.length;
      if (rows.length < batch) break;
    }
    return total;
  }

  async #claim(
    tx: Tx,
    claim: IdempotencyClaim,
    now: Date,
    extra: { status: 'in_progress'; conversationId?: string; leaseEpoch?: number },
  ): Promise<boolean> {
    const values = {
      userId: claim.userId,
      scope: claim.scope,
      keyHash: claim.keyHash,
      requestHash: claim.requestHash,
      status: extra.status,
      conversationId: extra.conversationId ?? null,
      leaseEpoch: extra.leaseEpoch ?? null,
      responseStatus: null,
      response: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    };
    // An expired record (not yet purged) is replaced; a live one is kept (no row returned).
    const won = await tx
      .insert(idempotencyKeys)
      .values(values)
      .onConflictDoUpdate({
        target: [idempotencyKeys.userId, idempotencyKeys.scope, idempotencyKeys.keyHash],
        set: values,
        setWhere: lt(idempotencyKeys.expiresAt, now),
      })
      .returning({ userId: idempotencyKeys.userId });
    return won.length > 0;
  }

  async #existing(tx: Tx, claim: IdempotencyClaim): Promise<IdempotencyRecord> {
    const [row] = await tx.select().from(idempotencyKeys).where(pk(claim));
    if (!row) {
      // Deleted between the conflict and this read (purge): the client may simply retry.
      throw new DomainError('SERVICE_UNAVAILABLE', 'Please retry this request.');
    }
    if (!row.requestHash.equals(claim.requestHash)) {
      throw new DomainError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different request. Use a new key for a new request.',
      );
    }
    return row;
  }
}
