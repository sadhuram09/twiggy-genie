import { withTx } from '../commerce/context.js';
import { and, eq, lte } from 'drizzle-orm';
import { z } from 'zod';

import type { PreviewView } from '../../shared/genie-events.js';
import type { Database } from '../db/client.js';
import { genieHeldConfirmations } from '../db/schema.js';
import type { Logger } from '../logger.js';
import type { HeldPreview } from './mcp-client.js';
import type { SealBinding, VaultKeyRing } from './vault-crypto.js';
import { open, seal } from './vault-crypto.js';

/**
 * Where Genie keeps a confirmation id between showing a preview and the user's approval. Entries
 * are bound to the user, the conversation and the pending action id, expire with the
 * confirmation, and are released at most once (`take`). They never reach the model, the browser,
 * logs or events.
 *
 * - `DurableVault` (V2.2): PostgreSQL, AES-256-GCM. A pending approval survives a restart.
 * - `MemoryVault` (V1 behaviour): process memory; a restart loses pending approvals (K-05).
 *
 * Neither is needed to learn what became of an order: the agent asks the database for the
 * outcome of the confirmation (`confirmationRef` in conversation state), so a lost, expired or
 * unreadable entry can never turn into a wrong "nothing was ordered" (K-01).
 */
export interface VaultEntry {
  userId: string;
  conversationId: string;
  actionId: string;
  /** Row id of the server-side confirmation (not a credential: it cannot place an order). */
  confirmationRef: string;
  held: HeldPreview;
  /** The card the user saw, to show it again after a dictated "yes" (never the confirmation id). */
  view?: PreviewView | undefined;
  expiresAtMs: number;
}

export interface ConfirmationVault {
  readonly kind: 'durable' | 'memory';
  /** Holds the entry; it replaces any entry held for the same conversation. */
  put(entry: VaultEntry): Promise<void>;
  /** The live entry for this exact user, conversation and action, without removing it. */
  peek(userId: string, conversationId: string, actionId: string): Promise<VaultEntry | null>;
  /** Removes and returns the entry: a confirmation id can be used at most once from here. */
  take(userId: string, conversationId: string, actionId: string): Promise<VaultEntry | null>;
  /** The held preview of this conversation (any action), for resuming the MCP session. */
  heldFor(userId: string, conversationId: string): Promise<HeldPreview | null>;
  drop(userId: string, conversationId: string): Promise<void>;
  /** Deletes expired entries; returns how many. */
  purgeExpired(): Promise<number>;
}

export class MemoryVault implements ConfirmationVault {
  readonly kind = 'memory' as const;
  readonly #entries = new Map<string, VaultEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  static key(userId: string, conversationId: string): string {
    return `${userId}:${conversationId}`;
  }

  put(entry: VaultEntry): Promise<void> {
    this.#prune();
    this.#entries.set(MemoryVault.key(entry.userId, entry.conversationId), entry);
    return Promise.resolve();
  }

  peek(userId: string, conversationId: string, actionId: string): Promise<VaultEntry | null> {
    return Promise.resolve(this.#peek(userId, conversationId, actionId));
  }

  take(userId: string, conversationId: string, actionId: string): Promise<VaultEntry | null> {
    const e = this.#peek(userId, conversationId, actionId);
    if (e) this.#entries.delete(MemoryVault.key(userId, conversationId));
    return Promise.resolve(e);
  }

  heldFor(userId: string, conversationId: string): Promise<HeldPreview | null> {
    const e = this.#entries.get(MemoryVault.key(userId, conversationId));
    return Promise.resolve(e && e.userId === userId && e.expiresAtMs > this.now() ? e.held : null);
  }

  drop(userId: string, conversationId: string): Promise<void> {
    this.#entries.delete(MemoryVault.key(userId, conversationId));
    return Promise.resolve();
  }

  purgeExpired(): Promise<number> {
    return Promise.resolve(this.#prune());
  }

  get size(): number {
    this.#prune();
    return this.#entries.size;
  }

  #peek(userId: string, conversationId: string, actionId: string): VaultEntry | null {
    const e = this.#entries.get(MemoryVault.key(userId, conversationId));
    if (!e || e.userId !== userId || e.actionId !== actionId) return null;
    if (e.expiresAtMs <= this.now()) {
      this.#entries.delete(MemoryVault.key(userId, conversationId));
      return null;
    }
    return e;
  }

  #prune(): number {
    const now = this.now();
    let n = 0;
    for (const [k, e] of this.#entries) {
      if (e.expiresAtMs <= now) {
        this.#entries.delete(k);
        n++;
      }
    }
    return n;
  }
}

/** What is encrypted: everything that is not already a plaintext column of the row. */
const SealedPayload = z.object({
  held: z.object({
    confirmationId: z.string().regex(/^cnf_[A-Za-z0-9_-]{20,100}$/),
    previewId: z.string().min(1).max(100),
    totalInr: z.number(),
    expiresAt: z.string().max(64),
    cartVersion: z.number().int().nullable(),
  }),
  view: z.unknown().optional(),
});

type Row = typeof genieHeldConfirmations.$inferSelect;

/** PostgreSQL-backed vault. Each method is a single SQL statement. */
export class DurableVault implements ConfirmationVault {
  readonly kind = 'durable' as const;

  constructor(
    private readonly db: Database,
    private readonly ring: VaultKeyRing,
    private readonly now: () => Date = () => new Date(),
    private readonly logger?: Logger,
  ) {}

  async put(entry: VaultEntry): Promise<void> {
    const expiresAt = new Date(entry.expiresAtMs);
    const binding: SealBinding = {
      userId: entry.userId,
      conversationId: entry.conversationId,
      actionId: entry.actionId,
      confirmationRowId: entry.confirmationRef,
      expiresAt,
    };
    const payload = Buffer.from(JSON.stringify({ held: entry.held, view: entry.view }), 'utf8');
    const s = seal(this.ring, binding, payload);
    const values = {
      conversationId: entry.conversationId,
      userId: entry.userId,
      actionId: entry.actionId,
      confirmationRowId: entry.confirmationRef,
      keyId: s.keyId,
      iv: s.iv,
      sealed: s.sealed,
      expiresAt,
      createdAt: this.now(),
    };
    // V2.3: writes run in a transaction so a Genie turn's lease fence applies to them.
    await withTx(this.db, (tx) =>
      tx
        .insert(genieHeldConfirmations)
        .values(values)
        .onConflictDoUpdate({
          target: genieHeldConfirmations.conversationId,
          set: {
            userId: values.userId,
            actionId: values.actionId,
            confirmationRowId: values.confirmationRowId,
            keyId: values.keyId,
            iv: values.iv,
            sealed: values.sealed,
            expiresAt: values.expiresAt,
            createdAt: values.createdAt,
          },
        }),
    );
  }

  async peek(userId: string, conversationId: string, actionId: string): Promise<VaultEntry | null> {
    const [row] = await this.db.orm
      .select()
      .from(genieHeldConfirmations)
      .where(this.#match(userId, conversationId, actionId));
    return row ? this.#open(row) : null;
  }

  async take(userId: string, conversationId: string, actionId: string): Promise<VaultEntry | null> {
    // DELETE … RETURNING: of two concurrent takes, exactly one receives the row.
    const [row] = await withTx(this.db, (tx) =>
      tx
        .delete(genieHeldConfirmations)
        .where(this.#match(userId, conversationId, actionId))
        .returning(),
    );
    return row ? this.#open(row) : null;
  }

  async heldFor(userId: string, conversationId: string): Promise<HeldPreview | null> {
    const [row] = await this.db.orm
      .select()
      .from(genieHeldConfirmations)
      .where(
        and(
          eq(genieHeldConfirmations.conversationId, conversationId),
          eq(genieHeldConfirmations.userId, userId),
        ),
      );
    return row ? (this.#open(row)?.held ?? null) : null;
  }

  async drop(userId: string, conversationId: string): Promise<void> {
    await withTx(this.db, (tx) =>
      tx
        .delete(genieHeldConfirmations)
        .where(
          and(
            eq(genieHeldConfirmations.conversationId, conversationId),
            eq(genieHeldConfirmations.userId, userId),
          ),
        ),
    );
  }

  async purgeExpired(): Promise<number> {
    const rows = await this.db.orm
      .delete(genieHeldConfirmations)
      .where(lte(genieHeldConfirmations.expiresAt, this.now()))
      .returning({ id: genieHeldConfirmations.conversationId });
    return rows.length;
  }

  #match(userId: string, conversationId: string, actionId: string) {
    if (!UUID_RE.test(actionId)) return eq(genieHeldConfirmations.conversationId, NO_ROW);
    return and(
      eq(genieHeldConfirmations.conversationId, conversationId),
      eq(genieHeldConfirmations.userId, userId),
      eq(genieHeldConfirmations.actionId, actionId),
    );
  }

  /** null when expired, sealed under an unknown key, tampered with, or copied to another row. */
  #open(row: Row): VaultEntry | null {
    if (row.expiresAt.getTime() <= this.now().getTime()) return null;
    const opened = open(
      this.ring,
      {
        userId: row.userId,
        conversationId: row.conversationId,
        actionId: row.actionId,
        confirmationRowId: row.confirmationRowId,
        expiresAt: row.expiresAt,
      },
      { keyId: row.keyId, iv: row.iv, sealed: row.sealed },
    );
    if (!opened.ok) {
      // Identifiers and the reason only: never key material, ciphertext or plaintext.
      this.logger?.warn('genie vault entry unreadable', {
        reason: opened.reason,
        key_id: row.keyId,
        conversation_id: row.conversationId,
      });
      return null;
    }
    let json: unknown;
    try {
      json = JSON.parse(opened.plaintext.toString('utf8'));
    } catch {
      json = null;
    }
    const parsed = SealedPayload.safeParse(json);
    if (!parsed.success) {
      this.logger?.warn('genie vault entry unreadable', {
        reason: 'payload',
        key_id: row.keyId,
        conversation_id: row.conversationId,
      });
      return null;
    }
    return {
      userId: row.userId,
      conversationId: row.conversationId,
      actionId: row.actionId,
      confirmationRef: row.confirmationRowId,
      held: parsed.data.held,
      view: parsed.data.view as PreviewView | undefined,
      expiresAtMs: row.expiresAt.getTime(),
    };
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_ROW = '00000000-0000-0000-0000-000000000000';
