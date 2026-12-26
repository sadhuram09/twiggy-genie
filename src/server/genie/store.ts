import { and, asc, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';

import type { Clock } from '../commerce/context.js';
import { withTx } from '../commerce/context.js';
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

export interface LockedConversation {
  id: string;
  userId: string;
  state: GenieState;
  stateVersion: number;
  nextSeq: number;
  /** A1-08: the lease this turn holds; release() clears the lock only while it still is ours. */
  leaseUntil: Date;
}

const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

export class ConversationStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly retentionDays: number,
  ) {}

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
   * Takes the per-conversation turn lock. A second message while a turn is running gets
   * CONVERSATION_BUSY (409) instead of interleaving with it. The lock expires on its own if
   * the process dies mid-turn.
   */
  async lock(userId: string, id: string, holdMs: number): Promise<LockedConversation> {
    const now = this.clock();
    const until = new Date(now.getTime() + holdMs);
    const [row] = await this.db.orm
      .update(genieConversations)
      .set({ busyUntil: until })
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
    const [{ max } = { max: 0 }] = await this.db.orm
      .select({ max: sql<number>`coalesce(max(${genieMessages.seq}), 0)::int` })
      .from(genieMessages)
      .where(eq(genieMessages.conversationId, id));
    if (max >= MAX_MESSAGES_PER_CONVERSATION - 1) {
      await this.release(userId, id, until);
      throw new DomainError(
        'CONVERSATION_FULL',
        'This conversation is full; start a new conversation to continue',
      );
    }
    return {
      id,
      userId,
      state: readState(row.state),
      stateVersion: row.stateVersion,
      nextSeq: max + 1,
      leaseUntil: until,
    };
  }

  /**
   * Releases the turn lock. With `lease`, only if the lock is still the one this turn took: a
   * turn that outlived its lease never frees a lock a later turn now holds (A1-08).
   */
  async release(userId: string, id: string, lease?: Date): Promise<void> {
    await this.db.orm
      .update(genieConversations)
      .set({ busyUntil: null })
      .where(
        and(
          eq(genieConversations.id, id),
          eq(genieConversations.userId, userId),
          ...(lease ? [eq(genieConversations.busyUntil, lease)] : []),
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
    const seq = conv.nextSeq++;
    const now = this.clock();
    await this.db.orm.insert(genieMessages).values({
      conversationId: conv.id,
      seq,
      role: 'user',
      content: content.slice(0, MAX_MESSAGE_CHARS),
      createdAt: now,
    });
    // The first user message names the conversation (plain text, truncated).
    await this.db.orm
      .update(genieConversations)
      .set({
        title: sql`coalesce(${genieConversations.title}, ${content.slice(0, 80)})`,
        updatedAt: now,
      })
      .where(eq(genieConversations.id, conv.id));
    return seq;
  }

  async appendAssistant(
    conv: LockedConversation,
    content: string,
    usage: AssistantUsage,
  ): Promise<number> {
    const seq = conv.nextSeq++;
    await this.db.orm.insert(genieMessages).values({
      conversationId: conv.id,
      seq,
      role: 'assistant',
      content: content.slice(0, 8_000),
      createdAt: this.clock(),
      policy: usage.policy,
      model: usage.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      toolCalls: usage.toolCalls,
      providerMs: usage.providerMs,
      totalMs: usage.totalMs,
    });
    return seq;
  }

  /** Optimistic write of the trusted state (the lock already serializes turns). */
  async saveState(conv: LockedConversation, state: GenieState): Promise<void> {
    const [row] = await this.db.orm
      .update(genieConversations)
      .set({
        state,
        stateVersion: conv.stateVersion + 1,
        updatedAt: this.clock(),
      })
      .where(
        and(
          eq(genieConversations.id, conv.id),
          eq(genieConversations.userId, conv.userId),
          eq(genieConversations.stateVersion, conv.stateVersion),
        ),
      )
      .returning({ v: genieConversations.stateVersion });
    if (!row) throw new DomainError('CONVERSATION_BUSY', 'The conversation changed concurrently');
    conv.stateVersion = row.v;
    conv.state = state;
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
