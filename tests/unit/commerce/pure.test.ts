import { describe, expect, it } from 'vitest';

import {
  BEARER_TOKEN_RE,
  CONFIRMATION_ID_RE,
  canonicalJson,
  newOrderId,
  randomOpaque,
  sha256,
} from '../../../src/server/auth/crypto.js';
import { hashPassword, needsRehash, verifyPassword } from '../../../src/server/auth/passwords.js';
import { RateLimiter } from '../../../src/server/auth/rate-limit.js';
import { DomainError, throwViolations } from '../../../src/server/commerce/errors.js';
import { CityInput, DietInput, inrToPaise } from '../../../src/server/commerce/inputs.js';
import {
  buildSchedule,
  dueTransitions,
  scheduledAt,
} from '../../../src/server/commerce/lifecycle.js';
import { legacyHash } from '../../helpers/legacy-hash.js';

describe('passwords (scrypt, N = 2^17: slow by design)', { timeout: 60_000 }, () => {
  it('hashes with a random salt and verifies only the right password', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^scrypt\$131072\$8\$1\$/);
    expect(needsRehash(a)).toBe(false);
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('correct horse batterz', a)).toBe(false);
  });

  it('rejects malformed or downgraded stored hashes instead of throwing', async () => {
    const good = await hashPassword('x'.repeat(12));
    for (const bad of [
      '',
      'plain',
      good.replace('scrypt', 'md5'),
      good.split('$').slice(0, 5).join('$'),
      'scrypt$0$8$1$aaaa$bbbb',
      'scrypt$9999999999$8$1$aaaaaaaaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbb',
    ]) {
      expect(await verifyPassword('x'.repeat(12), bad)).toBe(false);
    }
  });

  it('still verifies M1/M2 hashes (N = 2^15) and marks them for upgrade', async () => {
    const old = legacyHash('correct horse battery');
    expect(await verifyPassword('correct horse battery', old)).toBe(true);
    expect(await verifyPassword('correct horse batterz', old)).toBe(false);
    expect(needsRehash(old)).toBe(true);
  });

  it('bounds concurrent derivations without deadlocking or mixing results', async () => {
    const pw = Array.from({ length: 3 }, (_, i) => `password-number-${i}`);
    const hashes = await Promise.all(pw.map((p) => hashPassword(p)));
    const checks = await Promise.all(hashes.map((h, i) => verifyPassword(pw[i]!, h)));
    expect(checks).toEqual([true, true, true]);
    expect(await verifyPassword(pw[0]!, hashes[1]!)).toBe(false);
  });
});

describe('opaque credentials', () => {
  it('have 256 bits of randomness, a type prefix and stable digests', () => {
    const t = randomOpaque('tg_');
    const c = randomOpaque('cnf_');
    expect(t).toMatch(BEARER_TOKEN_RE);
    expect(c).toMatch(CONFIRMATION_ID_RE);
    expect(new Set(Array.from({ length: 200 }, () => randomOpaque('tg_'))).size).toBe(200);
    expect(sha256(t).equals(sha256(t))).toBe(true);
    expect(sha256(t)).toHaveLength(32);
    expect(newOrderId()).toMatch(/^ord_[A-Za-z0-9_-]{22}$/);
  });

  it('canonical JSON is key-order independent', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: 'x' } })).toBe(
      canonicalJson({ a: { c: 'x', d: [1, 2] }, b: 1 }),
    );
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
  });
});

describe('rate limiter', () => {
  it('allows the limit per window, then reports when to retry', () => {
    const r = new RateLimiter(2, 60_000);
    expect(r.hit('k', 0).ok).toBe(true);
    expect(r.hit('k', 1).ok).toBe(true);
    expect(r.hit('k', 2)).toEqual({ ok: false, retryAfterSeconds: 60 });
    expect(r.hit('other', 2).ok).toBe(true);
    expect(r.hit('k', 60_000).ok).toBe(true);
  });

  it('stays bounded under a flood of distinct keys', () => {
    const r = new RateLimiter(1, 60_000, 100);
    for (let i = 0; i < 10_000; i++) r.hit(`ip-${i}`, i);
    expect(r.hit('ip-9999', 10_001).ok).toBe(false);
  });
});

describe('money input', () => {
  it.each([
    [500, 50_000],
    [1999.99, 199_999],
    [2000, 200_000],
    [2000.01, 200_001],
    [0.01, 1],
  ])('%d rupees → %d paise', (inr, paise) => {
    expect(inrToPaise(inr)).toBe(paise);
  });

  it.each([0, -1, 10.001, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000.01])(
    'rejects %d',
    (v) => {
      expect(inrToPaise(v)).toBeNull();
    },
  );

  it('normalises city and diet spellings, rejecting unknown values', () => {
    expect(CityInput.parse(' bangalore ')).toBe('Bengaluru');
    expect(CityInput.parse('New Delhi')).toBe('Delhi');
    expect(CityInput.safeParse('Paris').success).toBe(false);
    expect(DietInput.parse('Non-Veg')).toBe('nonveg');
    expect(DietInput.parse('vegetarian')).toBe('veg');
    expect(DietInput.safeParse('vegan').success).toBe(false);
  });
});

describe('lifecycle schedule', () => {
  it('scales real minutes, keeps offsets strictly increasing and ends at the ETA', () => {
    const s = buildSchedule(43, 20, 0.1);
    expect(s.offsets_s).toEqual({
      ACCEPTED: 12,
      PREPARING: 30,
      OUT_FOR_DELIVERY: 120,
      DELIVERED: 258,
    });
    const tiny = buildSchedule(1, 0, 0.001);
    const values = Object.values(tiny.offsets_s);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    expect(new Set(values).size).toBe(4);
    expect(() => buildSchedule(10, 5, 0)).toThrow();
  });

  it('returns only due, not-yet-reached transitions, in order, with scheduled times', () => {
    const placed = new Date('2026-12-27T10:00:00Z');
    const s = buildSchedule(43, 20, 0.1);
    expect(dueTransitions(placed, s, 'PLACED', new Date(placed.getTime() + 11_999))).toEqual([]);
    const due = dueTransitions(placed, s, 'PLACED', new Date(placed.getTime() + 121_000));
    expect(due.map((d) => d.status)).toEqual(['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY']);
    expect(due[0]!.at).toEqual(scheduledAt(placed, s, 'ACCEPTED'));
    expect(
      dueTransitions(placed, s, 'PREPARING', new Date(placed.getTime() + 121_000)).map(
        (d) => d.status,
      ),
    ).toEqual(['OUT_FOR_DELIVERY']);
    expect(dueTransitions(placed, s, 'CANCELLED', new Date(placed.getTime() + 999_999))).toEqual(
      [],
    );
  });
});

describe('violation reporting', () => {
  it('headlines the most fundamental violation but carries all of them', () => {
    try {
      throwViolations([
        { code: 'BUDGET_EXCEEDED', message: 'b' },
        { code: 'ALLERGEN_UNVERIFIABLE', message: 'u' },
        { code: 'DIET_CONFLICT', message: 'd' },
      ]);
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      const e = error as DomainError;
      expect(e.code).toBe('DIET_CONFLICT');
      expect(e.status).toBe(422);
      expect((e.details!['violations'] as { code: string }[]).map((v) => v.code)).toEqual([
        'DIET_CONFLICT',
        'ALLERGEN_UNVERIFIABLE',
        'BUDGET_EXCEEDED',
      ]);
      return;
    }
    throw new Error('expected a throw');
  });
});
