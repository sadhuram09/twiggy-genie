import { createHash, createHmac, hkdfSync } from 'node:crypto';

import type { Database } from '../db/client.js';

/**
 * In-memory fixed-window rate limiter (single instance; R02 security §rate limits). Bounded:
 * when the key table is full, expired windows are pruned and, if still full, the oldest are
 * dropped, so a flood of distinct keys cannot exhaust memory.
 */
export interface RateLimitResult {
  readonly ok: boolean;
  readonly retryAfterSeconds: number;
}

/** V2.3: a limiter that may be shared across instances (async) or local (sync). */
export interface Limiter {
  readonly limit: number;
  readonly windowMs: number;
  hit(key: string): RateLimitResult | Promise<RateLimitResult>;
}

export class RateLimiter implements Limiter {
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    readonly maxKeys = 20_000,
  ) {}

  hit(key: string, nowMs: number = Date.now()): RateLimitResult {
    let w = this.#windows.get(key);
    if (!w || nowMs - w.start >= this.windowMs) {
      if (!w && this.#windows.size >= this.maxKeys) this.#prune(nowMs);
      w = { start: nowMs, count: 0 };
      this.#windows.set(key, w);
    }
    w.count += 1;
    if (w.count > this.limit) {
      const retry = Math.ceil((w.start + this.windowMs - nowMs) / 1000);
      return { ok: false, retryAfterSeconds: Math.max(1, retry) };
    }
    return { ok: true, retryAfterSeconds: 0 };
  }

  reset(): void {
    this.#windows.clear();
  }

  #prune(nowMs: number): void {
    for (const [k, w] of this.#windows) {
      if (nowMs - w.start >= this.windowMs) this.#windows.delete(k);
    }
    const excess = this.#windows.size - Math.floor(this.maxKeys * 0.9);
    let i = 0;
    for (const k of this.#windows.keys()) {
      if (i++ >= excess) break;
      this.#windows.delete(k);
    }
  }
}

export interface RateLimits {
  evalTokenPerIp: Limiter;
  evalTokenGlobal: Limiter;
  loginPerIp: Limiter;
  loginPerEmail: Limiter;
  registerPerIp: Limiter;
  tokenCreatePerUser: Limiter;
  /** Per-request budget for the REST API: local to each instance (see `apiInstances`). */
  apiPerUser: Limiter;
  /** /mcp requests per bearer token (one tool call or list per request). */
  mcpPerToken: Limiter;
  /** Genie turns (chat messages and approvals) per user. */
  genieTurnsPerUser: Limiter;
  /** New accounts (eval tokens + registrations) per day in total: bounds storage abuse. */
  accountsGlobalPerDay: Limiter;
}

/**
 * V2.3: a fixed-window counter in PostgreSQL, shared by every application instance. One
 * statement per hit: an upsert that increments the window's counter atomically and returns it,
 * so concurrent hits from any number of instances are counted exactly. Windows are aligned to
 * the epoch (V1 started them at the first hit); a burst can still straddle two windows, as in V1.
 * Keys are stored as SHA-256 digests of the limiter name and key. A database error is thrown:
 * callers fail closed (the request is refused with 503), never unlimited.
 */
export class PgRateLimiter implements Limiter {
  constructor(
    private readonly db: Database,
    readonly name: string,
    readonly limit: number,
    readonly windowMs: number,
    private readonly nowMs: () => number = Date.now,
    /**
     * Secret for the stored key digest (HMAC-SHA-256), shared by every instance. Without it the
     * digest is a plain SHA-256, which hides the key but can be reversed by brute force for small
     * key spaces such as IPv4 addresses.
     */
    private readonly hashKey: Buffer | null = null,
  ) {}

  async hit(key: string): Promise<RateLimitResult> {
    const now = this.nowMs();
    const start = Math.floor(now / this.windowMs) * this.windowMs;
    const end = start + this.windowMs;
    const material = `${this.name}\0${key}`;
    const keyHash = this.hashKey
      ? createHmac('sha256', this.hashKey).update(material, 'utf8').digest()
      : createHash('sha256').update(material, 'utf8').digest();
    const [row] = await this.db.sql<{ hits: number }[]>`
      insert into rate_limit_buckets as b (name, key_hash, window_start, hits, expires_at)
      values (${this.name}, ${keyHash}, ${new Date(start).toISOString()}::timestamptz, 1,
              ${new Date(end).toISOString()}::timestamptz)
      on conflict (name, key_hash, window_start)
      do update set hits = least(b.hits + 1, 2147483647)
      returning hits`;
    if ((row?.hits ?? 1) > this.limit) {
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((end - now) / 1000)) };
    }
    return { ok: true, retryAfterSeconds: 0 };
  }
}

/**
 * The limiter-key secret, derived (HKDF-SHA-256, its own label) from a server secret that every
 * instance already shares, such as the active vault key. Rotating that secret only starts the
 * current windows afresh.
 */
export function limiterHashKey(secret: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'twiggy rate-limit keys v1', 32));
}

/** Deletes expired shared counters in batches (index on expires_at); returns how many. */
export async function purgeRateLimitBuckets(
  db: Database,
  nowMs: number = Date.now(),
  batch = 10_000,
): Promise<number> {
  let total = 0;
  const now = new Date(nowMs).toISOString();
  for (let round = 0; round < 100; round++) {
    const rows = await db.sql<{ n: number }[]>`
      with doomed as (
        select ctid from rate_limit_buckets where expires_at < ${now}::timestamptz limit ${batch})
      delete from rate_limit_buckets where ctid in (select ctid from doomed) returning 1 as n`;
    total += rows.length;
    if (rows.length < batch) break;
  }
  return total;
}

export interface RateLimitOptions {
  genieTurnsPerHour?: number;
  registerPerIpPerHour?: number;
  accountsPerDay?: number;
  /**
   * V2.3: where shared limits live. 'postgres' (default when a database is given) counts across
   * every instance; 'memory' is the V1 per-instance behaviour (rollback).
   */
  shared?: { db: Database; nowMs?: () => number; hashKey?: Buffer | null } | null;
  /** Instances behind the load balancer; the local per-request API budget is divided by it. */
  apiInstances?: number;
}

/**
 * Defaults. The evaluation endpoint allows 60 users/minute per client IP and 600/minute in
 * total: generous for an organiser's batch run, but it bounds automated account creation.
 * Tiers (V2.3): everything that is expensive, sensitive or bounds storage is shared; the
 * high-volume per-request API budget stays in memory per instance.
 */
export function defaultRateLimits(opts: RateLimitOptions = {}): RateLimits {
  const MIN = 60_000;
  const shared = opts.shared ?? null;
  const make = (name: string, limit: number, windowMs: number): Limiter =>
    shared
      ? new PgRateLimiter(shared.db, name, limit, windowMs, shared.nowMs, shared.hashKey ?? null)
      : new RateLimiter(limit, windowMs);
  const instances = Math.max(1, opts.apiInstances ?? 1);
  return {
    evalTokenPerIp: make('eval_token_ip', 60, MIN),
    evalTokenGlobal: make('eval_token_global', 600, MIN),
    loginPerIp: make('login_ip', 30, MIN),
    loginPerEmail: make('login_email', 10, 15 * MIN),
    registerPerIp: make('register_ip', opts.registerPerIpPerHour ?? 20, 60 * MIN),
    tokenCreatePerUser: make('token_create_user', 10, 60 * MIN),
    apiPerUser: new RateLimiter(Math.max(1, Math.floor(300 / instances)), MIN),
    mcpPerToken: make('mcp_token', 300, MIN),
    genieTurnsPerUser: make('genie_turns_user', opts.genieTurnsPerHour ?? 60, 60 * MIN),
    accountsGlobalPerDay: make('accounts_global', opts.accountsPerDay ?? 5_000, 24 * 60 * MIN),
  };
}
