import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../http/errors.js';

/**
 * Password hashing with node:crypto scrypt (RFC 7914); no native dependency.
 * Parameters: N = 2^17, r = 8, p = 1 (the OWASP Password Storage Cheat Sheet minimum for
 * scrypt), 16-byte random salt, 32-byte key: 128 MiB of memory per derivation. Stored as
 * `scrypt$N$r$p$<salt b64url>$<key b64url>`, so hashes made with the M1/M2 parameters
 * (N = 2^15) still verify and are upgraded on the next successful login (`needsRehash`).
 * Comparison is constant-time.
 *
 * At most `maxConcurrent` derivations run at once: each needs 128 MiB, and an unbounded burst
 * of logins could exhaust a small instance's memory. Excess calls wait their turn, up to a
 * bounded queue (M7B).
 */
export const SCRYPT_PARAMS = { N: 2 ** 17, r: 8, p: 1, keyLen: 32, saltLen: 16 } as const;
const MAX_N = 2 ** 17;
const MAXMEM = 128 * MAX_N * 8 + 16 * 1024 * 1024;
let maxConcurrent = 2;

/**
 * Peak password-hashing memory is about 128 MiB × this value. Set from AUTH_HASH_CONCURRENCY at
 * startup; 1 suits a 512 MB free-tier instance (logins then queue briefly instead of failing).
 */
export function setHashConcurrency(n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > 8) throw new RangeError('hash concurrency must be 1–8');
  maxConcurrent = n;
}

/**
 * M7B: at most this many derivations wait for a slot. Beyond that a login or sign-up fails fast
 * with a retryable 429 instead of queueing without bound (each waits ~0.3 s per derivation ahead).
 */
let maxWaiting = 16;

/** For tests. */
export function setHashQueueLimit(n: number): void {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('hash queue limit must be >= 0');
  maxWaiting = n;
}

let running = 0;
const waiting: (() => void)[] = [];
async function gated<T>(work: () => Promise<T>): Promise<T> {
  if (running >= maxConcurrent) {
    if (waiting.length >= maxWaiting) {
      throw new HttpError(
        429,
        'RATE_LIMITED',
        'Sign-in is busy right now. Please try again in a few seconds.',
        { retry_after_seconds: 5 },
        true,
      );
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running++;
  try {
    return await work();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;

function derive(
  password: string,
  salt: Buffer,
  params: { N: number; r: number; p: number },
  len: number,
): Promise<Buffer> {
  return gated(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        scryptCb(
          password.normalize('NFKC'),
          salt,
          len,
          { ...params, maxmem: MAXMEM },
          (err, key) => (err ? reject(err) : resolve(key)),
        );
      }),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const { N, r, p, keyLen, saltLen } = SCRYPT_PARAMS;
  const salt = randomBytes(saltLen);
  const key = await derive(password, salt, { N, r, p }, keyLen);
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = parts.slice(1, 4).map(Number) as [number, number, number];
  if (![N, r, p].every((n) => Number.isSafeInteger(n) && n > 0) || N > MAX_N) return false;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const expected = Buffer.from(parts[5]!, 'base64url');
  if (salt.length < 16 || expected.length < 16) return false;
  const actual = await derive(password, salt, { N, r, p }, expected.length);
  return timingSafeEqual(actual, expected);
}

/** True when a stored hash was made with parameters other than the current ones. */
export function needsRehash(stored: string): boolean {
  const { N, r, p } = SCRYPT_PARAMS;
  return !stored.startsWith(`scrypt$${N}$${r}$${p}$`);
}

/** A real hash of a random secret, used to equalise timing when an e-mail is unknown. */
let dummy: Promise<string> | null = null;
export function dummyHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(24).toString('base64url'));
  return dummy;
}
