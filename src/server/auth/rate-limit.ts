/**
 * In-memory fixed-window rate limiter (single instance; R02 security §rate limits). Bounded:
 * when the key table is full, expired windows are pruned and, if still full, the oldest are
 * dropped, so a flood of distinct keys cannot exhaust memory.
 */
export interface RateLimitResult {
  readonly ok: boolean;
  readonly retryAfterSeconds: number;
}

export class RateLimiter {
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
  evalTokenPerIp: RateLimiter;
  evalTokenGlobal: RateLimiter;
  loginPerIp: RateLimiter;
  loginPerEmail: RateLimiter;
  registerPerIp: RateLimiter;
  tokenCreatePerUser: RateLimiter;
  apiPerUser: RateLimiter;
  /** /mcp requests per bearer token (one tool call or list per request). */
  mcpPerToken: RateLimiter;
  /** Genie turns (chat messages and approvals) per user. */
  genieTurnsPerUser: RateLimiter;
  /** New accounts (eval tokens + registrations) per day in total: bounds storage abuse. */
  accountsGlobalPerDay: RateLimiter;
}

/**
 * Defaults. The evaluation endpoint allows 60 users/minute per client IP and 600/minute in
 * total: generous for an organiser's batch run, but it bounds automated account creation.
 */
export function defaultRateLimits(
  genieTurnsPerHour = 60,
  registerPerIpPerHour = 20,
  accountsPerDay = 5_000,
): RateLimits {
  const MIN = 60_000;
  return {
    evalTokenPerIp: new RateLimiter(60, MIN),
    evalTokenGlobal: new RateLimiter(600, MIN),
    loginPerIp: new RateLimiter(30, MIN),
    loginPerEmail: new RateLimiter(10, 15 * MIN),
    registerPerIp: new RateLimiter(registerPerIpPerHour, 60 * MIN),
    tokenCreatePerUser: new RateLimiter(10, 60 * MIN),
    apiPerUser: new RateLimiter(300, MIN),
    mcpPerToken: new RateLimiter(300, MIN),
    genieTurnsPerUser: new RateLimiter(genieTurnsPerHour, 60 * MIN),
    accountsGlobalPerDay: new RateLimiter(accountsPerDay, 24 * 60 * MIN),
  };
}
