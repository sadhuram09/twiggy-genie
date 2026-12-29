import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * V2.3 write fencing for Genie turns. A turn holds a conversation lease identified by a random
 * fencing token. While the turn runs, every commerce transaction it causes (in process, or over
 * MCP with the turn's lease-bound token) first checks, inside the same transaction, that the
 * lease still carries that token, and keeps a share lock on the conversation row until commit.
 * A turn that lost its lease (expired and taken over) therefore cannot change anything, and a
 * takeover waits for a fenced transaction already in flight to finish.
 */
export interface WriteFence {
  readonly conversationId: string;
  readonly leaseToken: string;
}

const storage = new AsyncLocalStorage<WriteFence>();

/**
 * Runs `fn` with `fence` applied to every `withTx` it reaches. Without a fence, `fn` runs outside
 * any fence (used by code that fences its own statements and must not take the share lock).
 */
export function runFenced<T>(fence: WriteFence | null | undefined, fn: () => T): T {
  return fence ? storage.run(fence, fn) : storage.exit(fn);
}

export function currentFence(): WriteFence | null {
  return storage.getStore() ?? null;
}
