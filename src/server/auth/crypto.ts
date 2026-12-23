import { createHash, randomBytes } from 'node:crypto';

/**
 * Opaque credentials: a short type prefix plus 32 bytes from the OS CSPRNG, base64url-encoded
 * (43 characters). Only the SHA-256 digest is stored; a database leak yields no usable token.
 * SHA-256 (not a slow hash) is appropriate because the input has 256 bits of entropy.
 */
export const BEARER_TOKEN_RE = /^tg_[A-Za-z0-9_-]{43}$/;
export const CONFIRMATION_ID_RE = /^cnf_[A-Za-z0-9_-]{43}$/;

export function randomOpaque(prefix: 'tg_' | 'cnf_', bytes = 32): string {
  return prefix + randomBytes(bytes).toString('base64url');
}

export function sha256(value: string | Buffer): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Order ids: public but unguessable (128 bits), matching R02 `^ord_[A-Za-z0-9_-]{16,40}$`. */
export function newOrderId(): string {
  return 'ord_' + randomBytes(16).toString('base64url');
}

/** Deterministic JSON (sorted keys, undefined dropped) for hashing structured snapshots. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
