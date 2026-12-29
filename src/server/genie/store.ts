import { randomUUID } from 'node:crypto';

import { and, asc, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';

import type { Clock, Tx } from '../commerce/context.js';
import { withTx } from '../commerce/context.js';
import type {
  IdempotencyClaim,
  IdempotencyRecord,
  StoredOutcome,
} from '../commerce/idempotency.js';
import { IdempotencyService } from '../commerce/idempotency.js';
import type { WriteFence } from '../db/fence.js';
import { runFenced } from '../db/fence.js';
import { DomainError } from '../commerce/errors.js';
import type { Database } from '../db/client.js';
import { genieConversations, genieMessages } from '../db/schema.js';
import type { PolicyCategory } from '../../shared/genie-events.js';
import type { GenieState } from './state.js';
import { initialState, readState } from './state.js';

/**
 * Conversation persistence. Every query is scoped by the authenticated user id, so a
 * conversation id from another user behaves exactly like an unknown id (404).
 */

export const MAX_CONVERSATIONS_PER_USER = 50;
export const MAX_MESSAGES_PER_CONVERSATION = 400;
export const MAX_MESSAGE_CHARS = 2_000;

export interface ConversationSummary {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoredMessage {
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
  policy: PolicyCategory | null;
}

export interface AssistantUsage {
  policy: PolicyCategory;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  toolCalls: number;
  providerMs: number;
  totalMs: number;
}

/**
 * V2.3 (K-04): a renewable conversation lease. `token` is a random fencing token unique to this
 * acquisition and `epoch` increases with every acquisition. Every write of the turn requires the
 * token, so a turn that lost its lease (it expired and another took it) cannot change anything.
 */
export interface Lease {
  readonly token: string;
  readonly epoch: number;
  until: Date;
}

export interface LockedConversation {
  id: string;
  userId: string;
  state: GenieState;
  stateVersion: number;
  nextSeq: number;
  lease: Lease;
}

export const fenceOf = (conv: LockedConversation): WriteFence => ({
  conversationId: conv.id,
  leaseToken: conv.lease.token,
});

const leaseLost = () =>
  new DomainError(
    'CONVERSATION_LEASE_LOST',
    'This conversation was taken over by a newer request, so this reply was not saved.',
  );

const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

export class ConversationStore {
  readonly #idem: IdempotencyService;

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly retentionDays: number,
  ) {
    this.#idem = new IdempotencyService({ db, clock });
  }

  async create(userId: string): Promise<ConversationSummary> {
    const now = this.clock();
    return withTx(this.db, async (tx) => {
      await this.#purgeExpired(userId, now);
      const [{ n } = { n: 0 }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(genieConversations)
        .where(eq(genieConversations.userId, userId));
      if (n >= MAX_CONVERSATIONS_PER_USER) {
        // Oldest conversation makes room: retention, not an error for the user.
        const [oldest] = await tx
          .select({ id: genieConversations.id })
          .from(genieConversations)
          .where(eq(genieConversations.userId, userId))
          .orderBy(asc(genieConversations.updatedAt))
          .limit(1);
        if (oldest) await tx.delete(genieConversations).where(eq(genieConversations.id, oldest.id));
      }
      const [row] = await tx
        .insert(genieConversations)
        .values({ userId, state: initialState(), createdAt: now, updatedAt: now })
        .returning();
      if (!row) throw new DomainError('SERVICE_UNAVAILABLE', 'Could not create the conversation');
      return {
        id: row.id,
        title: row.title,
        created_at: iso(row.createdAt),
        updated_at: iso(row.updatedAt),
      };
    });
  }

  async list(userId: string, limit = 20): Promise<ConversationSummary[]> {
    const rows = await this.db.orm
      .select()
      .from(genieConversations)
      .where(eq(genieConversations.userId, userId))
      .orderBy(desc(genieConversations.updatedAt))
      .limit(Math.min(Math.max(limit, 1), 50));
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      created_at: iso(r.createdAt),
      updated_at: iso(r.updatedAt),
    }));
  }

  /** The conversation with its user-visible state, or NOT_FOUND (also for other users' ids). */
  async get(
    userId: string,
    id: string,
  ): Promise<{ summary: ConversationSummary; state: GenieState }> {
    const row = await this.#row(userId, id);
    return {
      summary: {
        id: row.id,
        title: row.title,
        created_at: iso(row.createdAt),
        updated_at: iso(row.updatedAt),
      },
      state: readState(row.state),
    };
  }

  async history(userId: string, id: string, limit = 100): Promise<StoredMessage[]> {
    await this.#row(userId, id);
    const rows = await this.db.orm
      .select()
      .from(genieMessages)
      .where(eq(genieMessages.conversationId, id))
      .orderBy(desc(genieMessages.seq))
      .limit(Math.min(Math.max(limit, 1), MAX_MESSAGES_PER_CONVERSATION));
    return rows.reverse().map((m) => ({
      seq: m.seq,
      role: m.role as 'user' | 'assistant',
      content: m.content,
      created_at: iso(m.createdAt),
      policy: (m.policy as PolicyCategory | null) ?? null,
    }));
  }

  /**
   * Acquires the conversation lease (V2.3). Succeeds only when no live lease exists; a new random
   * fencing token is set and the epoch incremented in the same statement. A second message while
   * a turn holds the lease gets CONVERSATION_BUSY (409). A lease that is not renewed (the process
   * died) expires on its own, and the next request takes over with a higher epoch.
   */
  async lock(userId: string, id: string, leaseMs: number): Promise<LockedConversation> {
    const now = this.clock();
    const until = new Date(now.getTime() + leaseMs);
    const token = randomUUID();
    const [row] = await this.db.orm
      .update(genieConversations)
      .set({
        busyUntil: until,
        leaseToken: token,
        leaseEpoch: sql`${genieConversations.leaseEpoch} + 1`,
      })
      .where(
        and(
          eq(genieConversations.id, id),
          eq(genieConversations.userId, userId),
          or(isNull(genieConversations.busyUntil), lt(genieConversations.busyUntil, now)),
        ),
      )
      .returning();
    if (!row) {
      await this.#row(userId, id); // NOT_FOUND for unknown or foreign ids
      throw new DomainError('CONVERSATION_BUSY', 'Genie is still answering the previous message');
    }
    const conv: LockedConversation = {
      id,
      userId,
      state: readState(row.state),
      stateVersion: row.stateVersion,
      nextSeq: 1,
      lease: { token, epoch: row.leaseEpoch, until },
    };
    const [{ max } = { max: 0 }] = await this.db.orm
      .select({ max: sql<number>`coalesce(max(${genieMessages.seq}), 0)::int` })
      .from(genieMessages)
      .where(eq(genieMessages.conversationId, id));
    if (max >= MAX_MESSAGES_PER_CONVERSATION - 1) {
      await this.release(conv);
      throw new DomainError(
        'CONVERSATION_FULL',
        'This conversation is full; start a new conversation to continue',
      );
    }
    conv.nextSeq = max + 1;
    return conv;
  }

  /**
   * Extends the lease while the turn runs. Returns false when the lease is no longer this turn's
   * (taken over after it expired): the turn must stop, and its writes would be refused anyway.
   */
  async renew(conv: LockedConversation, leaseMs: number): Promise<boolean> {
    const until = new Date(this.clock().getTime() + leaseMs);
    const [row] = await this.db.orm
      .update(genieConversations)
      .set({ busyUntil: until })
      .where(
        and(
          eq(genieConversations.id, conv.id),
          eq(genieConversations.leaseToken, conv.lease.token),
        ),
      )
      .returning({ id: genieConversations.id });
    if (row) conv.lease.until = until;
    return row !== undefined;
  }

  /** Releases the lease only while it is still this turn's: never a newer holder's (K-04). */
  async release(conv: LockedConversation): Promise<void> {
    await this.db.orm
      .update(genieConversations)
      .set({ busyUntil: null, leaseToken: null })
      .where(
        and(
          eq(genieConversations.id, conv.id),
          eq(genieConversations.userId, conv.userId),
          eq(genieConversations.leaseToken, conv.lease.token),
        ),
      );
  }

  /** Model-visible context: the most recent messages, oldest first. */
  async context(id: string, maxMessages: number): Promise<StoredMessage[]> {
    const rows = await this.db.orm
      .select()
      .from(genieMessages)
      .where(eq(genieMessages.conversationId, id))
      .orderBy(desc(genieMessages.seq))
      .limit(maxMessages);
    return rows.reverse().map((m) => ({
      seq: m.seq,
      role: m.role as 'user' | 'assistant',
      content: m.content,
      created_at: iso(m.createdAt),
      policy: (m.policy as PolicyCategory | null) ?? null,
    }));
  }

  async appendUser(conv: LockedConversation, content: string): Promise<number> {
    const r = await this.startTurn(conv, content, null);
    return r.seq;
  }

  /**
   * Starts a turn in one fenced transaction: claims the request's idempotency key (if any) and
   * appends the user message. When the key was already used, nothing is written and the
   * existing record is returned instead.
   */
  async startTurn(
    conv: LockedConversation,
    content: string,
    claim: IdempotencyClaim | null,
    opts: { appendMessage?: boolean } = {},
  ): Promise<{ seq: number; existing: null } | { seq: 0; existing: IdempotencyRecord }> {
    const now = this.clock();
    const append = opts.appendMessage ?? true;
    return runFenced(null, () =>
      withTx(this.db, async (tx) => {
        await this.#fenced(
          tx,
          conv,
          append
            ? {
                title: sql`coalesce(${genieConversations.title}, ${content.slice(0, 80)})`,
                updatedAt: now,
              }
            : { updatedAt: now },
        );
        if (claim) {
          const existing = await this.#idem.claimTurn(tx, claim, conv.id, conv.lease.epoch);
          if (existing) {
            // Undo the title change: this request is not a new turn.
            throw new KeyTaken(existing);
          }
        }
        if (!append) return { seq: 0, existing: null };
        const seq = conv.nextSeq;
        await tx.insert(genieMessages).values({
          conversationId: conv.id,
          seq,
          role: 'user',
          content: content.slice(0, MAX_MESSAGE_CHARS),
          createdAt: now,
        });
        conv.nextSeq = seq + 1;
        return { seq, existing: null };
      }),
    ).catch((error: unknown) => {
      if (error instanceof KeyTaken) return { seq: 0 as const, existing: error.record };
      throw error;
    });
  }

  /**
   * Ends a turn atomically and fenced (V2.3): the assistant message, the new state and the
   * request's idempotency outcome commit together, or not at all if the lease was lost.
   */
  async finishTurn(
    conv: LockedConversation,
    input: {
      content: string;
      usage: AssistantUsage;
      state: GenieState;
      outcome: { claim: IdempotencyClaim; result: StoredOutcome } | null;
    },
  ): Promise<void> {
    const now = this.clock();
    const version = await runFenced(null, () =>
      withTx(this.db, async (tx) => {
        const v = await this.#fenced(
          tx,
          conv,
          { state: input.state, stateVersion: conv.stateVersion + 1, updatedAt: now },
          conv.stateVersion,
        );
        const seq = conv.nextSeq;
        await tx
          .insert(genieMessages)
          .values(this.#assistantRow(conv, seq, input.content, input.usage, now));
        if (input.outcome)
          await this.#idem.completeTurn(tx, input.outcome.claim, input.outcome.result);
        conv.nextSeq = seq + 1;
        return v;
      }),
    );
    conv.stateVersion = version;
    conv.state = input.state;
  }

  /** The live idempotency record of a request, if any (read-only). */
  findRequest(claim: IdempotencyClaim): Promise<IdempotencyRecord | null> {
    return this.#idem.find(claim);
  }

  /** Records a claimed request whose turn ended without finishing (fenced, best effort). */
  async interruptTurn(
    conv: LockedConversation,
    claim: IdempotencyClaim,
    result: StoredOutcome,
  ): Promise<void> {
    await runFenced(null, () =>
      withTx(this.db, async (tx) => {
        await this.#fenced(tx, conv, { updatedAt: this.clock() });
        await this.#idem.markInterrupted(tx, claim, result);
      }),
    );
  }

  /**
   * Under a lease this request now holds: a claimed request whose turn is no longer running is
   * recorded as interrupted, with `result` as its answer from now on. Returns the stored answer.
   */
  async settleAbandoned(
    conv: LockedConversation,
    claim: IdempotencyClaim,
    result: StoredOutcome,
  ): Promise<StoredOutcome> {
    return runFenced(null, () =>
      withTx(this.db, async (tx) => {
        await this.#fenced(tx, conv, { updatedAt: this.clock() });
        await this.#idem.markInterrupted(tx, claim, result);
        const row = await this.#idem.claimTurn(tx, claim, conv.id, conv.lease.epoch);
        if (row?.response && row.responseStatus !== null) {
          return { status: row.responseStatus, body: row.response };
        }
        return result;
      }),
    );
  }

  async appendAssistant(
    conv: LockedConversation,
    content: string,
    usage: AssistantUsage,
  ): Promise<number> {
    const now = this.clock();
    return runFenced(null, () =>
      withTx(this.db, async (tx) => {
        await this.#fenced(tx, conv, { updatedAt: now });
        const seq = conv.nextSeq;
        await tx.insert(genieMessages).values(this.#assistantRow(conv, seq, content, usage, now));
        conv.nextSeq = seq + 1;
        return seq;
      }),
    );
  }

  /** Fenced write of the trusted state: only the current lease holder's commit can succeed. */
  async saveState(conv: LockedConversation, state: GenieState): Promise<void> {
    const v = await runFenced(null, () =>
      withTx(this.db, (tx) =>
        this.#fenced(
          tx,
          conv,
          { state, stateVersion: conv.stateVersion + 1, updatedAt: this.clock() },
          conv.stateVersion,
        ),
      ),
    );
    conv.stateVersion = v;
    conv.state = state;
  }

  /**
   * The fencing write: updates the conversation only while this turn's lease token is on it
   * (and, for state writes, the state version it read). Locks the row until commit.
   */
  async #fenced(
    tx: Tx,
    conv: LockedConversation,
    set: PgUpdateSetSource<typeof genieConversations>,
    expectVersion?: number,
  ): Promise<number> {
    const [row] = await tx
      .update(genieConversations)
      .set(set)
      .where(
        and(
          eq(genieConversations.id, conv.id),
          eq(genieConversations.userId, conv.userId),
          eq(genieConversations.leaseToken, conv.lease.token),
          ...(expectVersion !== undefined
            ? [eq(genieConversations.stateVersion, expectVersion)]
            : []),
        ),
      )
      .returning({ v: genieConversations.stateVersion });
    if (!row) throw leaseLost();
    return row.v;
  }

  #assistantRow(
    conv: LockedConversation,
    seq: number,
    content: string,
    usage: AssistantUsage,
    now: Date,
  ) {
    return {
      conversationId: conv.id,
      seq,
      role: 'assistant' as const,
      content: content.slice(0, 8_000),
      createdAt: now,
      policy: usage.policy,
      model: usage.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      toolCalls: usage.toolCalls,
      providerMs: usage.providerMs,
      totalMs: usage.totalMs,
    };
  }

  async #row(userId: string, id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new DomainError('NOT_FOUND', 'Conversation not found');
    const [row] = await this.db.orm
      .select()
      .from(genieConversations)
      .where(and(eq(genieConversations.id, id), eq(genieConversations.userId, userId)));
    if (!row) throw new DomainError('NOT_FOUND', 'Conversation not found');
    return row;
  }

  async #purgeExpired(userId: string, now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - this.retentionDays * 86_400_000);
    await this.db.orm
      .delete(genieConversations)
      .where(and(eq(genieConversations.userId, userId), lt(genieConversations.updatedAt, cutoff)));
  }

  /** Housekeeping across all users (safe to run any time). */
  async purgeAllExpired(): Promise<number> {
    const cutoff = new Date(this.clock().getTime() - this.retentionDays * 86_400_000);
    const rows = await this.db.orm
      .delete(genieConversations)
      .where(lt(genieConversations.updatedAt, cutoff))
      .returning({ id: genieConversations.id });
    return rows.length;
  }

  /** Is there any running turn (for tests and diagnostics). */
  async isBusy(userId: string, id: string): Promise<boolean> {
    const [row] = await this.db.orm
      .select({ b: genieConversations.busyUntil })
      .from(genieConversations)
      .where(
        and(
          eq(genieConversations.id, id),
          eq(genieConversations.userId, userId),
          gt(genieConversations.busyUntil, this.clock()),
        ),
      );
    return row !== undefined;
  }
}

/** Internal: aborts startTurn's transaction when the idempotency key is already taken. */
class KeyTaken extends Error {
  constructor(readonly record: IdempotencyRecord) {
    super('idempotency key already used');
  }
}
