import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * V2.2: authenticated encryption for held confirmation ids (AES-256-GCM, 96-bit random IV,
 * 128-bit tag). Keys come from the environment, never from the database or the repository.
 *
 *   GENIE_VAULT_KEYS="k2:<base64 of 32 bytes>,k1:<base64 of 32 bytes>"
 *   GENIE_VAULT_ACTIVE_KEY_ID="k2"
 *
 * New rows are sealed with the active key; any listed key can open a row that names it, which
 * is what makes rotation possible without downtime. Error messages never contain key material.
 */

const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const AAD_VERSION = 'tg-genie-vault-v1';

export class VaultConfigError extends Error {
  override readonly name = 'VaultConfigError';
}

export class VaultKeyRing {
  private constructor(
    readonly activeKeyId: string,
    readonly keyIds: readonly string[],
    private readonly keys: ReadonlyMap<string, Buffer>,
  ) {}

  /** Parses the two environment values; throws VaultConfigError (without key material). */
  static parse(keys: string, activeKeyId: string): VaultKeyRing {
    const map = new Map<string, Buffer>();
    const entries = keys
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean);
    if (entries.length === 0) throw new VaultConfigError('GENIE_VAULT_KEYS lists no keys');
    entries.forEach((entry, i) => {
      const colon = entry.indexOf(':');
      const id = colon > 0 ? entry.slice(0, colon) : '';
      const encoded = colon > 0 ? entry.slice(colon + 1) : '';
      if (!KEY_ID_RE.test(id)) {
        throw new VaultConfigError(
          `GENIE_VAULT_KEYS entry ${i + 1}: expected <key id>:<base64 key>, with a key id of 1-32 letters, digits, "_" or "-"`,
        );
      }
      if (map.has(id))
        throw new VaultConfigError(`GENIE_VAULT_KEYS: key id "${id}" is listed twice`);
      const key = BASE64_RE.test(encoded) ? Buffer.from(encoded, 'base64') : Buffer.alloc(0);
      if (key.length !== 32) {
        throw new VaultConfigError(
          `GENIE_VAULT_KEYS: key "${id}" must be 32 random bytes, base64-encoded`,
        );
      }
      if (key.every((b) => b === key[0])) {
        throw new VaultConfigError(`GENIE_VAULT_KEYS: key "${id}" is not random`);
      }
      map.set(id, key);
    });
    if (!KEY_ID_RE.test(activeKeyId) || !map.has(activeKeyId)) {
      throw new VaultConfigError('GENIE_VAULT_ACTIVE_KEY_ID must name one of GENIE_VAULT_KEYS');
    }
    return new VaultKeyRing(activeKeyId, [...map.keys()], map);
  }

  /** Test and tooling helper: a ring from raw keys. */
  static of(activeKeyId: string, keys: Record<string, Buffer>): VaultKeyRing {
    return VaultKeyRing.parse(
      Object.entries(keys)
        .map(([id, k]) => `${id}:${k.toString('base64')}`)
        .join(','),
      activeKeyId,
    );
  }

  key(id: string): Buffer | undefined {
    return this.keys.get(id);
  }
}

/** Every plaintext column of the row: a sealed value only opens under the same binding. */
export interface SealBinding {
  userId: string;
  conversationId: string;
  actionId: string;
  confirmationRowId: string;
  expiresAt: Date;
}

export interface Sealed {
  keyId: string;
  iv: Buffer;
  /** Ciphertext followed by the 16-byte authentication tag. */
  sealed: Buffer;
}

function aad(b: SealBinding, keyId: string): Buffer {
  return Buffer.from(
    [
      AAD_VERSION,
      b.userId,
      b.conversationId,
      b.actionId,
      b.confirmationRowId,
      keyId,
      b.expiresAt.toISOString(),
    ].join('|'),
    'utf8',
  );
}

export function seal(ring: VaultKeyRing, binding: SealBinding, plaintext: Buffer): Sealed {
  const keyId = ring.activeKeyId;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ring.key(keyId)!, iv, { authTagLength: 16 });
  cipher.setAAD(aad(binding, keyId));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { keyId, iv, sealed: Buffer.concat([body, cipher.getAuthTag()]) };
}

export type OpenResult =
  | { ok: true; plaintext: Buffer }
  | { ok: false; reason: 'unknown_key' | 'malformed' | 'authentication_failed' };

/** Opens a sealed value; any change to the binding, the IV, the ciphertext or the tag fails. */
export function open(ring: VaultKeyRing, binding: SealBinding, value: Sealed): OpenResult {
  const key = ring.key(value.keyId);
  if (!key) return { ok: false, reason: 'unknown_key' };
  if (value.iv.length !== 12 || value.sealed.length < 17) return { ok: false, reason: 'malformed' };
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, value.iv, { authTagLength: 16 });
    decipher.setAAD(aad(binding, value.keyId));
    decipher.setAuthTag(value.sealed.subarray(value.sealed.length - 16));
    const plaintext = Buffer.concat([
      decipher.update(value.sealed.subarray(0, value.sealed.length - 16)),
      decipher.final(),
    ]);
    return { ok: true, plaintext };
  } catch {
    return { ok: false, reason: 'authentication_failed' };
  }
}
