import { afterAll, describe, expect, it } from 'vitest';

import {
  hashPassword,
  setHashConcurrency,
  setHashQueueLimit,
  verifyPassword,
} from '../../src/server/auth/passwords.js';

describe('password hashing queue is bounded (M7B release hardening)', () => {
  afterAll(() => {
    setHashConcurrency(2);
    setHashQueueLimit(16);
  });

  it('runs one derivation, lets one wait, and refuses the rest with a retryable 429', async () => {
    const stored = await hashPassword('correct horse battery');
    setHashConcurrency(1);
    setHashQueueLimit(1);
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => verifyPassword('correct horse battery', stored)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(2);
    expect(refused).toHaveLength(2);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      retryable: true,
    });
    // The queue drains: a later call succeeds.
    await expect(verifyPassword('correct horse battery', stored)).resolves.toBeTruthy();
  }, 30_000);
});
