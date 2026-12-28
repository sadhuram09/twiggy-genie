import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { SealBinding } from '../../src/server/genie/vault-crypto.js';
import { VaultConfigError, VaultKeyRing, open, seal } from '../../src/server/genie/vault-crypto.js';
import { chooseVault } from '../../src/server/genie/vault-config.js';

const k = () => randomBytes(32);
const b64 = (key: Buffer) => key.toString('base64');
const binding: SealBinding = {
  userId: '11111111-1111-4111-8111-111111111111',
  conversationId: '22222222-2222-4222-8222-222222222222',
  actionId: '33333333-3333-4333-8333-333333333333',
  confirmationRowId: '44444444-4444-4444-8444-444444444444',
  expiresAt: new Date('2026-12-28T12:10:00.000Z'),
};
const secret = Buffer.from(JSON.stringify({ held: { confirmationId: `cnf_${'s'.repeat(43)}` } }));

describe('vault encryption (AES-256-GCM)', () => {
  const ring = VaultKeyRing.of('a', { a: k() });

  it('round-trips, never contains the plaintext, and uses a fresh IV each time', () => {
    const one = seal(ring, binding, secret);
    const two = seal(ring, binding, secret);
    expect(one.keyId).toBe('a');
    expect(one.iv).toHaveLength(12);
    expect(one.iv.equals(two.iv)).toBe(false);
    expect(one.sealed.includes(Buffer.from('cnf_'))).toBe(false);
    const opened = open(ring, binding, one);
    expect(opened.ok && opened.plaintext.equals(secret)).toBe(true);
  });

  it.each([
    ['user', { userId: '55555555-5555-4555-8555-555555555555' }],
    ['conversation', { conversationId: '55555555-5555-4555-8555-555555555555' }],
    ['action', { actionId: '55555555-5555-4555-8555-555555555555' }],
    ['confirmation', { confirmationRowId: '55555555-5555-4555-8555-555555555555' }],
    ['expiry', { expiresAt: new Date('2026-12-29T12:10:00.000Z') }],
  ])('does not open under another %s', (_, change) => {
    const s = seal(ring, binding, secret);
    expect(open(ring, { ...binding, ...change }, s)).toEqual({
      ok: false,
      reason: 'authentication_failed',
    });
  });

  it('detects tampering with the ciphertext, the tag or the IV, and truncation', () => {
    const s = seal(ring, binding, secret);
    const flip = (buf: Buffer, i: number) => {
      const c = Buffer.from(buf);
      c[i] = c[i]! ^ 1;
      return c;
    };
    expect(open(ring, binding, { ...s, sealed: flip(s.sealed, 0) }).ok).toBe(false);
    expect(open(ring, binding, { ...s, sealed: flip(s.sealed, s.sealed.length - 1) }).ok).toBe(
      false,
    );
    expect(open(ring, binding, { ...s, iv: flip(s.iv, 0) }).ok).toBe(false);
    expect(open(ring, binding, { ...s, sealed: s.sealed.subarray(0, 10) })).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(open(ring, binding, { ...s, iv: s.iv.subarray(0, 8) })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('fails with an unknown key id, or with a different key under the same id', () => {
    const s = seal(ring, binding, secret);
    expect(open(ring, binding, { ...s, keyId: 'b' })).toEqual({ ok: false, reason: 'unknown_key' });
    expect(open(VaultKeyRing.of('a', { a: k() }), binding, s)).toEqual({
      ok: false,
      reason: 'authentication_failed',
    });
  });

  it('rotation: the new active key seals, and the previous key still opens older entries', () => {
    const old = k();
    const before = VaultKeyRing.of('k1', { k1: old });
    const sealedBefore = seal(before, binding, secret);
    const after = VaultKeyRing.parse(`k2:${b64(k())},k1:${b64(old)}`, 'k2');
    expect(seal(after, binding, secret).keyId).toBe('k2');
    expect(open(after, binding, sealedBefore).ok).toBe(true);
    // Once k1 is removed, its entries can no longer be opened (they fall back to the
    // order-outcome check in the agent).
    const retired = VaultKeyRing.parse(`k2:${after.key('k2')!.toString('base64')}`, 'k2');
    expect(open(retired, binding, sealedBefore)).toEqual({ ok: false, reason: 'unknown_key' });
  });
});

describe('vault key configuration', () => {
  const good = b64(k());

  it.each([
    ['no keys', '', 'a'],
    ['a missing separator', good, 'a'],
    ['an invalid key id', `bad id:${good}`, 'bad id'],
    ['a duplicate key id', `a:${good},a:${b64(k())}`, 'a'],
    ['a short key', `a:${b64(randomBytes(16))}`, 'a'],
    ['a long key', `a:${b64(randomBytes(48))}`, 'a'],
    ['a key that is not base64', `a:${'!'.repeat(44)}`, 'a'],
    ['a constant key', `a:${b64(Buffer.alloc(32, 7))}`, 'a'],
    ['an active id that is not listed', `a:${good}`, 'b'],
    ['an empty active id', `a:${good}`, ''],
  ])('rejects %s without echoing key material', (_, keys, active) => {
    let error: unknown;
    try {
      VaultKeyRing.parse(keys, active);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(VaultConfigError);
    expect((error as Error).message).not.toContain(good);
    expect((error as Error).message).not.toMatch(/[A-Za-z0-9+/]{40,}/);
  });

  it('accepts base64 and base64url keys with surrounding spaces', () => {
    const key = k();
    const ring = VaultKeyRing.parse(` a:${key.toString('base64url')} , b:${b64(k())} `, 'a');
    expect(ring.keyIds).toEqual(['a', 'b']);
    expect(ring.key('a')?.equals(key)).toBe(true);
  });
});

describe('vault selection at startup (fails closed)', () => {
  const keys = { GENIE_VAULT_KEYS: `k1:${b64(k())}`, GENIE_VAULT_ACTIVE_KEY_ID: 'k1' };

  it('production requires keys unless the memory vault is chosen explicitly', () => {
    expect(() => chooseVault({ NODE_ENV: 'production' })).toThrow(VaultConfigError);
    expect(() => chooseVault({ NODE_ENV: 'production', GENIE_VAULT: 'durable' })).toThrow(
      VaultConfigError,
    );
    expect(chooseVault({ NODE_ENV: 'production', ...keys }).kind).toBe('durable');
    expect(chooseVault({ NODE_ENV: 'production', GENIE_VAULT: 'memory' })).toEqual({
      kind: 'memory',
      reason: 'explicit',
    });
  });

  it('development and tests without keys use the memory vault, unless durable is required', () => {
    expect(chooseVault({ NODE_ENV: 'development' })).toEqual({
      kind: 'memory',
      reason: 'not_configured',
    });
    expect(() => chooseVault({ NODE_ENV: 'test', GENIE_VAULT: 'durable' })).toThrow(
      VaultConfigError,
    );
    expect(chooseVault({ NODE_ENV: 'test', ...keys }).kind).toBe('durable');
  });

  it('malformed or half-configured keys always stop startup, even with the memory vault', () => {
    for (const env of [
      { GENIE_VAULT_KEYS: 'k1:short', GENIE_VAULT_ACTIVE_KEY_ID: 'k1' },
      { GENIE_VAULT_KEYS: keys.GENIE_VAULT_KEYS },
      { GENIE_VAULT_ACTIVE_KEY_ID: 'k1' },
    ]) {
      for (const NODE_ENV of ['development', 'production'] as const) {
        expect(() => chooseVault({ NODE_ENV, ...env })).toThrow(VaultConfigError);
        expect(() => chooseVault({ NODE_ENV, GENIE_VAULT: 'memory', ...env })).toThrow(
          VaultConfigError,
        );
      }
    }
  });
});
