import type { PreviewView } from '../../shared/genie-events.js';
import type { HeldPreview } from './mcp-client.js';

/**
 * Process-memory store for confirmation ids between turns. Entries are bound to the user, the
 * conversation and the pending action id, and expire with the confirmation. They are never
 * written to the database, logs, events or model context; after a restart they are gone and the
 * user simply gets a fresh preview (the server-side confirmation also expires on its own).
 */
export interface VaultEntry {
  userId: string;
  conversationId: string;
  actionId: string;
  held: HeldPreview;
  /** The card the user saw, to show it again after a dictated "yes" (never the confirmation id). */
  view?: PreviewView;
  expiresAtMs: number;
}

export class ConfirmationVault {
  readonly #entries = new Map<string, VaultEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  static key(userId: string, conversationId: string): string {
    return `${userId}:${conversationId}`;
  }

  put(entry: VaultEntry): void {
    this.#prune();
    this.#entries.set(ConfirmationVault.key(entry.userId, entry.conversationId), entry);
  }

  /** The live entry for this exact user, conversation and action, without removing it. */
  peek(userId: string, conversationId: string, actionId: string): VaultEntry | null {
    const e = this.#entries.get(ConfirmationVault.key(userId, conversationId));
    if (!e || e.userId !== userId || e.actionId !== actionId) return null;
    if (e.expiresAtMs <= this.now()) {
      this.#entries.delete(ConfirmationVault.key(userId, conversationId));
      return null;
    }
    return e;
  }

  /** Removes and returns the entry: a confirmation id can be used at most once from here. */
  take(userId: string, conversationId: string, actionId: string): VaultEntry | null {
    const e = this.peek(userId, conversationId, actionId);
    if (e) this.#entries.delete(ConfirmationVault.key(userId, conversationId));
    return e;
  }

  /** The held preview of this conversation (any action), for resuming the MCP session. */
  heldFor(userId: string, conversationId: string): HeldPreview | null {
    const e = this.#entries.get(ConfirmationVault.key(userId, conversationId));
    return e && e.userId === userId && e.expiresAtMs > this.now() ? e.held : null;
  }

  drop(userId: string, conversationId: string): void {
    this.#entries.delete(ConfirmationVault.key(userId, conversationId));
  }

  get size(): number {
    this.#prune();
    return this.#entries.size;
  }

  #prune(): void {
    const now = this.now();
    for (const [k, e] of this.#entries) if (e.expiresAtMs <= now) this.#entries.delete(k);
  }
}
