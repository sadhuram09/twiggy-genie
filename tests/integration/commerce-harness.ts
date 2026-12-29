import type { Hono } from 'hono';

import { serve } from '@hono/node-server';

import type { LanguageModel } from 'ai';

import { createApp } from '../../src/server/app.js';
import type { GenieLimits } from '../../src/server/genie/agent.js';
import { DEFAULT_LIMITS, GenieAgent } from '../../src/server/genie/agent.js';
import type { ToolOutcome } from '../../src/server/genie/mcp-client.js';
import { GenieMcpSession } from '../../src/server/genie/mcp-client.js';
import { ConversationStore } from '../../src/server/genie/store.js';
import type { ConfirmationVault } from '../../src/server/genie/vault.js';
import { DurableVault, MemoryVault } from '../../src/server/genie/vault.js';
import { VaultKeyRing } from '../../src/server/genie/vault-crypto.js';
import { randomBytes } from 'node:crypto';
import { createMcpRoute } from '../../src/server/mcp/http.js';
import { createMcpEndpoint } from '../../src/server/mcp/server.js';
import type { RateLimits } from '../../src/server/auth/rate-limit.js';
import { RateLimiter } from '../../src/server/auth/rate-limit.js';
import { ingestCatalog } from '../../src/server/catalog/ingest.js';
import { CatalogService } from '../../src/server/catalog/service.js';
import { createCommerceServices } from '../../src/server/commerce/index.js';
import type { Database, DbTimeouts } from '../../src/server/db/client.js';
import { createDatabase } from '../../src/server/db/client.js';
import { runMigrations } from '../../src/server/db/migrate.js';
import type { ApiServices } from '../../src/server/http/api.js';
import { createLogger } from '../../src/server/logger.js';
import { officialDataset } from '../helpers/dataset.js';
import { resetTestDatabase, testDatabaseUrl } from './db-helpers.js';

/**
 * Real-PostgreSQL commerce harness: fresh schema, official catalogue, the production service
 * graph and the production Hono app (HTTP requests go through app.request, the same handler
 * the server uses). Time is controlled by a test clock.
 */
export interface TestClock {
  now: () => Date;
  advance(ms: number): void;
  set(d: Date): void;
}

export function testClock(start = new Date()): TestClock {
  let t = start.getTime();
  return {
    now: () => new Date(t),
    advance: (ms) => {
      t += ms;
    },
    set: (d) => {
      t = d.getTime();
    },
  };
}

export function generousLimits(): RateLimits {
  const big = () => new RateLimiter(1_000_000, 60_000);
  return {
    evalTokenPerIp: big(),
    evalTokenGlobal: big(),
    loginPerIp: big(),
    loginPerEmail: big(),
    registerPerIp: big(),
    tokenCreatePerUser: big(),
    apiPerUser: big(),
    mcpPerToken: big(),
    genieTurnsPerUser: big(),
    accountsGlobalPerDay: big(),
  };
}

export interface Harness {
  db: Database;
  services: ApiServices;
  catalog: CatalogService;
  clock: TestClock;
  app: Hono;
  logs: string[];
  /** Serves the app over real HTTP on an ephemeral loopback port. */
  listen(): Promise<{ url: string; close(): Promise<void> }>;
  close(): Promise<void>;
  /** Re-creates the service graph (e.g. to simulate a process restart). */
  restartServices(): ApiServices;
  /** Present when created with `genie`: the agent wired to the real /mcp over HTTP. */
  genie?: GenieHarness;
}

export interface GenieHarness {
  agent: GenieAgent;
  store: ConversationStore;
  vault: ConfirmationVault;
  /** V2.2: the test key ring of the durable vault (random per harness). */
  ring: VaultKeyRing;
  /** Must be called with the listen() URL before a turn runs. */
  setBaseUrl(url: string): void;
  /**
   * A fresh agent and vault instance on the same database (simulated process restart). The
   * durable vault keeps its rows (they are in PostgreSQL); the memory vault starts empty.
   */
  restart(opts?: { vault?: 'durable' | 'memory'; ring?: VaultKeyRing }): void;
  /**
   * A1-06 fault injection: the next N place_order / add_to_cart requests reach the server (and
   * take effect) but their replies are lost (TIMEOUT), as when a connection drops after commit.
   * V2.2: the next N order-outcome checks fail (as when the database is briefly unreachable).
   */
  faults: {
    lostPlaceReplies: number;
    lostAddReplies: number;
    outcomeFailures: number;
    lostCode: 'TIMEOUT' | 'OUTCOME_UNKNOWN';
  };
}

export async function createHarness(
  opts: {
    limits?: RateLimits;
    mcpTimeoutMs?: number;
    mcpAllowedOrigins?: string[];
    /** Pool size (default 12). Small pools expose transactions that wait for a second connection. */
    dbMax?: number;
    /**
     * V2.3: a second application instance on the same database (no reset, no catalogue import),
     * sharing the given clock, as two processes behind a load balancer would.
     */
    attachTo?: Harness;
    /** V2.3: server-side database timeouts (none by default, as for scripts). */
    dbTimeouts?: DbTimeouts;
    genie?: {
      model: LanguageModel;
      modelId?: string;
      limits?: Partial<GenieLimits>;
      /** V2.2: the confirmation vault (default durable, as in production). */
      vault?: 'durable' | 'memory';
    };
  } = {},
): Promise<Harness> {
  if (!opts.attachTo) {
    await resetTestDatabase();
    await runMigrations(testDatabaseUrl);
  }
  const db = createDatabase(testDatabaseUrl, {
    max: opts.dbMax ?? 12,
    timeouts: opts.dbTimeouts ?? null,
  });
  if (!opts.attachTo) {
    const { parsed, datasetSha256 } = await officialDataset();
    await ingestCatalog(db, parsed, datasetSha256);
  }
  const catalog = new CatalogService(db);
  await catalog.load();
  const clock = opts.attachTo?.clock ?? testClock();
  const make = () =>
    createCommerceServices({ db, catalog, clock: clock.now, config: { simTimeScale: 0.1 } });
  const services = make();
  const logs: string[] = [];
  const logger = createLogger('debug', (line) => logs.push(line));
  const limits = opts.limits ?? generousLimits();
  const mcpHandler = createMcpEndpoint({ api: services, db, logger, clock: clock.now });
  let genie: GenieHarness | undefined;
  if (opts.genie) {
    const g = opts.genie;
    let baseUrl = '';
    const store = new ConversationStore(db, clock.now, 30);
    const faults = {
      lostPlaceReplies: 0,
      lostAddReplies: 0,
      outcomeFailures: 0,
      /** V2.3: the code a lost reply reports (TIMEOUT, or OUTCOME_UNKNOWN for a lost commit). */
      lostCode: 'TIMEOUT' as 'TIMEOUT' | 'OUTCOME_UNKNOWN',
    };
    const lostReply = (): ToolOutcome => ({
      ok: false,
      error: {
        code: faults.lostCode,
        message: 'The tool did not answer in time.',
        retryable: true,
        next_action: 'The outcome is unknown.',
      },
    });
    const openSession = async (o: Parameters<typeof GenieMcpSession.open>[0]) => {
      const s = await GenieMcpSession.open(o);
      const place = s.placeApproved.bind(s);
      s.placeApproved = async (previewId, signal) => {
        if (faults.lostPlaceReplies <= 0) return place(previewId, signal);
        faults.lostPlaceReplies--;
        // Same confirmation, separate connection: the request takes effect, the reply is lost.
        const side = await GenieMcpSession.open(o);
        try {
          await side.placeApproved(previewId, signal);
        } finally {
          await side.close();
        }
        return lostReply();
      };
      const model = s.callModelTool.bind(s);
      s.callModelTool = async (name, args, signal) => {
        if (name !== 'add_to_cart' || faults.lostAddReplies <= 0) return model(name, args, signal);
        faults.lostAddReplies--;
        await model(name, args, signal);
        return lostReply();
      };
      return s;
    };
    const build = (vault: ConfirmationVault) =>
      new GenieAgent({
        store,
        vault,
        outcomes: {
          ref: (userId, confirmationId) =>
            services.checkout.confirmationRef(userId, confirmationId),
          outcome: (userId, ref, o) => {
            if (faults.outcomeFailures > 0) {
              faults.outcomeFailures--;
              return Promise.reject(new Error('injected: outcome check failed'));
            }
            return services.checkout.confirmationOutcome(userId, ref, o);
          },
        },
        openSession,
        mcpUrl: () => {
          if (!baseUrl) throw new Error('call genie.setBaseUrl(listen().url) first');
          return `${baseUrl}/mcp`;
        },
        issueToken: async (userId, fence) => {
          const t = await services.auth.issueToken(userId, 'genie', fence ? { fence } : {});
          return { token: t.token, tokenId: t.tokenId };
        },
        revokeToken: async (userId, tokenId) => {
          await services.auth.revoke(userId, tokenId);
        },
        provider: { provider: 'mock', modelId: g.modelId ?? 'mock-model', model: g.model },
        limits: { ...DEFAULT_LIMITS, ...g.limits },
        logger: logger.child({ component: 'genie' }),
        clock: clock.now,
        setSpendingLimit: async (userId, limitInr) => {
          await services.carts.setSpendingLimitByUser(
            userId,
            limitInr === null ? null : limitInr * 100,
          );
        },
        replaceCart: async (userId, dishId, quantity, expectedVersion) => ({
          ...(await services.carts.mutate(
            userId,
            { dish_id: dishId, quantity, mode: 'add', replace_cart: true },
            { expectedVersion },
          )),
        }),
        restrictions: {
          conflicts: (userId, dishIds, extra) =>
            services.suggestions.restrictionConflicts(userId, dishIds, extra),
          profile: (userId) => services.suggestions.profileRestrictions(userId),
          save: async (userId, add) => {
            await services.profiles.addRestrictions(userId, add);
          },
        },
      });
    // Instances of one deployment share the vault keys, as they share the database.
    const ring = opts.attachTo?.genie?.ring ?? VaultKeyRing.of('test', { test: randomBytes(32) });
    const newVault = (
      kind: 'durable' | 'memory' = g.vault ?? 'durable',
      keys: VaultKeyRing = ring,
    ): ConfirmationVault =>
      kind === 'memory'
        ? new MemoryVault(() => clock.now().getTime())
        : new DurableVault(db, keys, clock.now, logger.child({ component: 'genie' }));
    const vault = newVault();
    const holder: GenieHarness = {
      agent: build(vault),
      store,
      vault,
      ring,
      faults,
      setBaseUrl: (url) => {
        baseUrl = url;
      },
      restart: (o = {}) => {
        faults.lostPlaceReplies = 0;
        faults.lostAddReplies = 0;
        faults.outcomeFailures = 0;
        faults.lostCode = 'TIMEOUT';
        holder.vault = newVault(o.vault, o.ring);
        holder.agent = build(holder.vault);
        if (apiServices.genie) apiServices.genie.agent = holder.agent;
      },
    };
    genie = holder;
  }
  const apiServices: ApiServices = genie
    ? {
        ...services,
        genie: {
          agent: genie.agent,
          store: genie.store,
          status: {
            configured: true,
            provider: 'mock',
            model: opts.genie?.modelId ?? 'mock-model',
          },
        },
      }
    : services;
  const app = createApp({
    logger,
    db,
    catalog,
    mcp: createMcpRoute({
      auth: services.auth,
      handler: mcpHandler,
      logger,
      limiter: limits.mcpPerToken,
      allowedOrigins: opts.mcpAllowedOrigins ?? ['http://localhost'],
      timeoutMs: opts.mcpTimeoutMs ?? 30_000,
      maxBodyBytes: 64 * 1024,
    }),
    api: {
      services: apiServices,
      options: {
        limits,
        publicOrigin: 'http://localhost',
        trustProxy: false,
        secureCookies: false,
      },
    },
  });
  return {
    db,
    services,
    catalog,
    clock,
    app,
    logs,
    listen: () =>
      new Promise((resolve) => {
        const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) => {
          const { port } = info;
          resolve({
            url: `http://127.0.0.1:${port}`,
            close: () =>
              new Promise<void>((done) => {
                server.close(() => done());
              }),
          });
        });
      }),
    close: async () => {
      await mcpHandler.close();
      await db.close();
    },
    restartServices: make,
    ...(genie ? { genie } : {}),
  };
}

export interface CallResult {
  status: number;
  body: any;
  headers: Headers;
}

export async function call(
  h: Harness,
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string>; raw?: string } = {},
): Promise<CallResult> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  let body: string | undefined = opts.raw;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['content-type'] ??= 'application/json';
  }
  const res = await h.app.request(`http://localhost${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

export const DEFAULT_EVAL = {
  diet: 'veg',
  allergens: [] as string[],
  city: 'Bengaluru',
  budget: 500,
};

export async function evalToken(
  h: Harness,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await call(h, 'POST', '/api/eval/token', { body: { ...DEFAULT_EVAL, ...overrides } });
  if (res.status !== 201)
    throw new Error(`eval token failed: ${res.status} ${JSON.stringify(res.body)}`);
  return (res.body as { token: string }).token;
}

/** User id behind a token (test-only lookup through the service). */
export async function userIdOf(h: Harness, token: string): Promise<string> {
  const ctx = await h.services.auth.authenticate(token);
  if (!ctx) throw new Error('token did not authenticate');
  return ctx.userId;
}

/** Finds open dishes in a city matching structured criteria (cheapest first, then id). */
export async function findDishes(
  h: Harness,
  q: {
    city: string;
    vegType?: string;
    open?: boolean;
    withoutAllergens?: string[];
    withAllergen?: string;
    restaurantId?: string;
    excludeRestaurant?: string;
    limit?: number;
  },
): Promise<{ id: string; restaurant_id: string; price_paise: number; name: string }[]> {
  const rows = await h.db.sql<
    { id: string; restaurant_id: string; price_paise: number; name: string; allergens: string }[]
  >`
    select d.id, d.restaurant_id, d.price_paise, d.name, array_to_string(d.allergens, ',') as allergens
    from dishes d join restaurants r on r.id = d.restaurant_id
    where r.city = ${q.city}
      and r.is_open = ${q.open ?? true}
      and (${q.vegType ?? null}::text is null or d.veg_type::text = ${q.vegType ?? null})
      and (${q.restaurantId ?? null}::text is null or d.restaurant_id = ${q.restaurantId ?? null})
      and (${q.excludeRestaurant ?? null}::text is null or d.restaurant_id <> ${q.excludeRestaurant ?? null})
    order by d.price_paise, d.id`;
  return rows
    .filter((r) => {
      const a = r.allergens ? r.allergens.split(',') : [];
      if (q.withoutAllergens?.some((x) => a.includes(x))) return false;
      if (q.withAllergen && !a.includes(q.withAllergen)) return false;
      return true;
    })
    .slice(0, q.limit ?? 50);
}

/**
 * Adds a synthetic open restaurant (R99x) in Bengaluru at the assumed city centre, with dishes
 * at chosen paise prices, directly in PostgreSQL (for exact money-boundary tests).
 */
export async function addSyntheticRestaurant(
  h: Harness,
  id: string,
  dishes: {
    id: string;
    pricePaise: number;
    vegType?: string;
    allergens?: string[];
    name?: string;
  }[],
): Promise<void> {
  await h.db.sql`
    insert into restaurants (id, name, city, cuisine, description_raw, lat, lng, rating, open_hours, is_open, price_band)
    values (${id}, ${'Test Kitchen ' + id}, 'Bengaluru', 'Healthy', 'Synthetic test restaurant.',
            12.9715, 77.5877, 4.0, '00:00-23:59', true, 2)`;
  for (const d of dishes) {
    await h.db.sql`
      insert into dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens,
                          price_paise, prep_minutes, rating)
      values (${d.id}, ${id}, ${d.name ?? 'Test Bowl ' + d.id}, ${d.vegType ?? 'veg'}, false, 1,
              ${d.allergens ?? []}, ${d.pricePaise}, 10, 4.0)`;
  }
}
