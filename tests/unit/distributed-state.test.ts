import { randomUUID } from 'node:crypto';

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';

import { defaultRateLimits, PgRateLimiter, RateLimiter } from '../../src/server/auth/rate-limit.js';
import { withTx } from '../../src/server/commerce/context.js';
import {
  canonicalJson,
  parseIdempotencyKey,
  requestDigest,
} from '../../src/server/commerce/idempotency.js';
import type { Database } from '../../src/server/db/client.js';
import { classifyDbError } from '../../src/server/db/errors.js';
import { currentFence, runFenced } from '../../src/server/db/fence.js';
import { createLogger, redact } from '../../src/server/logger.js';
import { storedEvents } from '../../src/server/genie/agent.js';

const pgError = (code: string) => Object.assign(new Error(`pg ${code}`), { code });
const wrapped = (code: string) =>
  Object.assign(new Error('Failed query'), { cause: pgError(code) });

describe('classifyDbError (V2.3, O-01)', () => {
  it.each([
    ['ECONNRESET', 'connection'],
    ['CONNECTION_CLOSED', 'connection'],
    ['CONNECTION_DESTROYED', 'connection'],
    ['57P01', 'connection'],
    ['08006', 'connection'],
    ['57014', 'rolled_back'],
    ['55P03', 'rolled_back'],
    ['40P01', 'rolled_back'],
    ['40001', 'rolled_back'],
    ['25P03', 'rolled_back'],
    ['23505', 'other'],
  ])('%s → %s (also when wrapped by the ORM)', (code, kind) => {
    expect(classifyDbError(pgError(code))).toBe(kind);
    expect(classifyDbError(wrapped(code))).toBe(kind);
  });

  it('non-errors and errors without a code are "other"', () => {
    expect(classifyDbError('boom')).toBe('other');
    expect(classifyDbError(new Error('x'))).toBe('other');
  });
});

/** A Database whose transaction runs `fn` and then fails (or not) as scripted. */
function fakeDb(script: { before?: Error; afterBody?: Error }): Database {
  return {
    acquireTimeoutMs: null,
    orm: {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        if (script.before) throw script.before;
        const out = await fn({});
        if (script.afterBody) throw script.afterBody; // the COMMIT failed
        return out;
      },
    },
  } as unknown as Database;
}

describe('withTx: a known rollback versus an unknown outcome (V2.3)', () => {
  it('a connection lost before COMMIT is a known rollback: retryable', async () => {
    const db = fakeDb({});
    await expect(withTx(db, () => Promise.reject(pgError('ECONNRESET')))).rejects.toMatchObject({
      reason: 'SERVICE_UNAVAILABLE',
      retryable: true,
      details: { rolled_back: true },
    });
  });

  it('a connection lost during COMMIT leaves the outcome unknown: never reported as retryable', async () => {
    const db = fakeDb({ afterBody: pgError('ECONNRESET') });
    await expect(withTx(db, () => Promise.resolve('done'))).rejects.toMatchObject({
      reason: 'OUTCOME_UNKNOWN',
      retryable: false,
    });
  });

  it('a server-side cancellation is a known rollback even when it surfaces at COMMIT', async () => {
    await expect(
      withTx(fakeDb({ afterBody: pgError('25P03') }), () => Promise.resolve('done')),
    ).rejects.toMatchObject({ reason: 'SERVICE_UNAVAILABLE', retryable: true });
    await expect(withTx(fakeDb({}), () => Promise.reject(wrapped('57014')))).rejects.toMatchObject({
      reason: 'SERVICE_UNAVAILABLE',
      retryable: true,
    });
  });

  it('a failure before the transaction starts is a known rollback', async () => {
    await expect(
      withTx(fakeDb({ before: pgError('CONNECT_TIMEOUT') }), () => Promise.resolve('x')),
    ).rejects.toMatchObject({ reason: 'SERVICE_UNAVAILABLE', retryable: true });
  });

  it('other errors pass through unchanged', async () => {
    const e = pgError('23505');
    await expect(withTx(fakeDb({}), () => Promise.reject(e))).rejects.toBe(e);
  });
});

describe('write fence context', () => {
  it('applies inside runFenced and is cleared by runFenced(null)', async () => {
    const f = { conversationId: 'c', leaseToken: 't' };
    expect(currentFence()).toBeNull();
    await runFenced(f, async () => {
      await Promise.resolve();
      expect(currentFence()).toEqual(f);
      runFenced(null, () => expect(currentFence()).toBeNull());
      expect(currentFence()).toEqual(f);
    });
    expect(currentFence()).toBeNull();
  });
});

describe('Idempotency-Key parsing and request digests', () => {
  it('accepts opaque ids, rejects malformed ones, and stores only a digest', () => {
    expect(parseIdempotencyKey(undefined)).toBeNull();
    const key = randomUUID();
    const d = parseIdempotencyKey(key);
    expect(d).toHaveLength(32);
    expect(d!.toString('utf8')).not.toContain(key.slice(0, 8));
    expect(parseIdempotencyKey(key)!.equals(d!)).toBe(true);
    for (const bad of ['short', 'has space inside', 'x'.repeat(129), 'émoji-key-123'])
      expect(() => parseIdempotencyKey(bad)).toThrow(/Idempotency-Key/);
  });

  it('canonical JSON ignores key order and undefined fields', () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe('{"a":[1,{"c":3,"d":2}],"b":1}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(requestDigest({ a: 1, b: 2 }).equals(requestDigest({ b: 2, a: 1 }))).toBe(true);
    expect(requestDigest({ a: 1 }).equals(requestDigest({ a: 2 }))).toBe(false);
  });
});

describe('rate-limit tiers (V2.3)', () => {
  it('with a database every sensitive limiter is shared; the per-request API budget stays local', () => {
    const db = {} as Database;
    const limits = defaultRateLimits({ shared: { db }, apiInstances: 3 });
    for (const name of [
      'evalTokenPerIp',
      'evalTokenGlobal',
      'loginPerIp',
      'loginPerEmail',
      'registerPerIp',
      'tokenCreatePerUser',
      'mcpPerToken',
      'genieTurnsPerUser',
      'accountsGlobalPerDay',
    ] as const) {
      expect(limits[name]).toBeInstanceOf(PgRateLimiter);
    }
    expect(limits.apiPerUser).toBeInstanceOf(RateLimiter);
    expect(limits.apiPerUser.limit).toBe(100); // 300 per minute split over 3 instances
  });

  it('without one (rollback) every limiter is the V1 in-memory limiter, with V1 limits', () => {
    const limits = defaultRateLimits({ genieTurnsPerHour: 60 });
    expect(limits.genieTurnsPerUser).toBeInstanceOf(RateLimiter);
    expect(limits.loginPerIp.limit).toBe(30);
    expect(limits.evalTokenPerIp.limit).toBe(60);
    expect(limits.accountsGlobalPerDay.limit).toBe(5_000);
  });
});

describe('stored Genie outcomes', () => {
  it('are re-validated and marked replayed; invalid events are dropped', () => {
    const events = storedEvents({
      events: [
        { type: 'turn-start', turn_id: 't', conversation_id: 'c' },
        { type: 'text-delta', text: 'Added one bowl.' },
        { type: 'nonsense' },
        { type: 'done', turn_id: 't', policy: 'B', usage: null },
      ],
    });
    expect(events.map((e) => e.type)).toEqual(['turn-start', 'text-delta', 'done']);
    expect(events[0]).toMatchObject({ replayed: true });
    expect(events[2]).toMatchObject({ replayed: true });
    expect(storedEvents(null)).toEqual([]);
  });
});

describe('database failures outside a transaction (V2.3, O-01)', () => {
  const connectionError = () =>
    Object.assign(
      new Error('Failed query: select 1 from users where email = $1\nparams: person@example.com'),
      { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) },
    );

  function appThatFails(error: () => Error) {
    const lines: string[] = [];
    const logger = createLogger('debug', (l) => lines.push(l));
    const mcp = new Hono<{ Variables: { requestId: string } }>();
    mcp.all('/', () => {
      throw error();
    });
    return { app: createApp({ logger, db: null, mcp }), lines };
  }

  it('a safe request answers 503 SERVICE_UNAVAILABLE, retryable', async () => {
    const { app } = appThatFails(connectionError);
    const res = await app.request('/mcp', { method: 'GET' });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: unknown }).error).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryable: true,
    });
  });

  it('any other request answers 503 OUTCOME_UNKNOWN, never claiming a rollback', async () => {
    const { app } = appThatFails(connectionError);
    const res = await app.request('/mcp', { method: 'POST' });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: unknown }).error).toMatchObject({
      code: 'OUTCOME_UNKNOWN',
      retryable: false,
    });
  });

  it('other errors are still a generic 500', async () => {
    const { app } = appThatFails(() => new Error('bug'));
    expect((await app.request('/mcp', { method: 'GET' })).status).toBe(500);
  });

  it('never logs the bound parameters of a failed query, but keeps the error code', async () => {
    const { app, lines } = appThatFails(connectionError);
    await app.request('/mcp', { method: 'POST' });
    const log = lines.join('\n');
    expect(log).not.toContain('person@example.com');
    expect(log).toContain('ECONNREFUSED');
    expect(redact(connectionError())).toMatchObject({
      message: 'Failed query: select 1 from users where email = $1\nparams: [REDACTED]',
      code: 'ECONNREFUSED',
    });
  });
});
