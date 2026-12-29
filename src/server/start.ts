import { serve } from '@hono/node-server';

import { createApp } from './app.js';
import { CatalogService } from './catalog/service.js';
import { setHashConcurrency } from './auth/passwords.js';
import { defaultRateLimits, limiterHashKey, purgeRateLimitBuckets } from './auth/rate-limit.js';
import { createCommerceServices } from './commerce/index.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase } from './db/client.js';
import { describeDbError } from './db/errors.js';
import { createLogger } from './logger.js';
import { GenieAgent } from './genie/agent.js';
import { DEFAULT_LIMITS } from './genie/agent.js';
import type { GenieProvider } from './genie/provider.js';
import { modelChain, resolveProvider } from './genie/provider.js';
import { ConversationStore } from './genie/store.js';
import { chooseVault, createVault } from './genie/vault-config.js';
import { createMcpRoute, createUnavailableMcpRoute } from './mcp/http.js';
import { createMcpEndpoint } from './mcp/server.js';

const CATALOG_SYNC_MS = 60_000;
const TOKEN_PURGE_MS = 3_600_000;
const LIFECYCLE_SWEEP_MS = 5_000;

export interface StartOptions {
  /**
   * Replaces the configured LLM provider. Used only by the browser end-to-end entry
   * (scripts/e2e/server.ts) to run the identical server with a deterministic model;
   * the production entry (main.ts) never passes it.
   */
  genieProvider?: GenieProvider;
  /**
   * Account registrations per client IP per hour (default 20). Raised only by the browser
   * end-to-end entry, whose suite registers many isolated users from 127.0.0.1.
   */
  registerPerIpPerHour?: number;
}

export function startServer(opts: StartOptions = {}): void {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger(config.LOG_LEVEL).child({ service: 'twiggy-genie' });
  setHashConcurrency(config.AUTH_HASH_CONCURRENCY);
  const db = config.DATABASE_URL
    ? createDatabase(config.DATABASE_URL, {
        max: config.DB_POOL_MAX,
        timeouts: {
          statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
          lockTimeoutMs: config.DB_LOCK_TIMEOUT_MS,
          idleInTransactionTimeoutMs: config.DB_IDLE_TX_TIMEOUT_MS,
          acquireTimeoutMs: config.DB_ACQUIRE_TIMEOUT_MS,
        },
      })
    : null;
  if (!db) logger.warn('DATABASE_URL is not set; /readyz will report not_ready');

  // Catalogue cache: loaded in the background; /readyz stays 503 until it is ready. While not
  // ready it retries; once ready it reloads only when a newer catalogue import is recorded.
  const catalog = db ? new CatalogService(db) : null;
  const syncCatalog = async (): Promise<void> => {
    if (!catalog) return;
    try {
      if (catalog.state === 'ready') {
        if (await catalog.refreshIfChanged()) logger.info('catalogue reloaded');
      } else {
        const loaded = await catalog.load();
        logger.info('catalogue loaded', {
          version: loaded.version,
          restaurants: loaded.restaurants.size,
          dishes: loaded.dishes.size,
        });
      }
    } catch (error) {
      logger.warn('catalogue load failed; will retry', {
        error: describeDbError(error),
      });
    }
  };
  void syncCatalog();
  const catalogTimer = setInterval(() => void syncCatalog(), CATALOG_SYNC_MS);
  catalogTimer.unref();

  const services =
    db && catalog
      ? createCommerceServices({
          db,
          catalog,
          config: {
            simTimeScale: config.SIM_TIME_SCALE,
            confirmationTtlSeconds: config.CONFIRMATION_TTL_SECONDS,
          },
        })
      : null;

  // Lifecycle sweep: materialises due order events (reads do the same lazily, so this timer
  // is not needed for correctness; state lives in PostgreSQL and survives restarts).
  let sweeping = false;
  const sweepTimer = setInterval(() => {
    if (!services || sweeping) return;
    sweeping = true;
    services.orders
      .advanceDue()
      .catch((error: unknown) =>
        logger.warn('lifecycle sweep failed', { error: describeDbError(error) }),
      )
      .finally(() => {
        sweeping = false;
      });
  }, LIFECYCLE_SWEEP_MS);
  sweepTimer.unref();

  // Housekeeping: delete expired (and long-revoked) bearer-token rows. Only digests are stored.
  const purgeTimer = setInterval(() => {
    services?.auth
      .purgeExpiredTokens()
      .catch((error: unknown) =>
        logger.warn('token purge failed', { error: describeDbError(error) }),
      );
  }, TOKEN_PURGE_MS);
  purgeTimer.unref();

  const publicUrl = config.PUBLIC_URL ? new URL(config.PUBLIC_URL) : null;
  const sharedLimits = db && config.RATE_LIMIT_STORE === 'postgres';
  if (!sharedLimits) {
    logger.warn('rate limits are per instance (RATE_LIMIT_STORE=memory or no database)');
  }
  // V2.2: decided before anything listens, so a bad key configuration stops startup.
  const vaultChoice = chooseVault(config);
  // V2.3: stored limiter keys are HMAC digests under a secret derived from the vault key.
  const activeVaultKey =
    vaultChoice.kind === 'durable' ? vaultChoice.ring.key(vaultChoice.ring.activeKeyId) : undefined;
  const limits = defaultRateLimits({
    genieTurnsPerHour: config.GENIE_TURNS_PER_HOUR,
    ...(opts.registerPerIpPerHour !== undefined
      ? { registerPerIpPerHour: opts.registerPerIpPerHour }
      : {}),
    accountsPerDay: config.ACCOUNTS_PER_DAY,
    shared:
      sharedLimits && db
        ? { db, hashKey: activeVaultKey ? limiterHashKey(activeVaultKey) : null }
        : null,
    apiInstances: config.RATE_LIMIT_INSTANCES,
  });
  // V2.3 housekeeping: expired rate-limit windows (every 5 minutes, batched).
  const bucketTimer = setInterval(() => {
    if (!db || !sharedLimits) return;
    purgeRateLimitBuckets(db).catch((error: unknown) =>
      logger.warn('rate-limit purge failed', { error: describeDbError(error) }),
    );
  }, 300_000);
  bucketTimer.unref();
  const mcpHandler = services && db ? createMcpEndpoint({ api: services, db, logger }) : null;

  // Genie (M4): talks to this server's own /mcp over HTTP like any other MCP client.
  const resolved = opts.genieProvider
    ? ({ ok: true, value: opts.genieProvider } as const)
    : resolveProvider(config);
  if (!resolved.ok) logger.warn('genie language model not configured', { reason: resolved.reason });
  else {
    logger.info('genie model chain', {
      models: modelChain(resolved.value).map((m) => `${m.provider}:${m.modelId}`),
      ...('skipped' in resolved && resolved.skipped ? { skipped: resolved.skipped } : {}),
    });
  }
  const genieStore = db
    ? new ConversationStore(db, () => new Date(), config.GENIE_RETENTION_DAYS)
    : null;
  const genieVault =
    db && genieStore
      ? createVault(vaultChoice, db, () => new Date(), logger.child({ component: 'genie' }))
      : null;
  const genie =
    services && genieStore && genieVault
      ? {
          agent: new GenieAgent({
            store: genieStore,
            vault: genieVault,
            outcomes: {
              ref: (userId, confirmationId) =>
                services.checkout.confirmationRef(userId, confirmationId),
              outcome: (userId, ref, o) => services.checkout.confirmationOutcome(userId, ref, o),
            },
            mcpUrl: config.GENIE_MCP_URL ?? `http://127.0.0.1:${config.PORT}/mcp`,
            issueToken: async (userId, fence) => {
              const t = await services.auth.issueToken(userId, 'genie', fence ? { fence } : {});
              return { token: t.token, tokenId: t.tokenId };
            },
            revokeToken: async (userId, tokenId) => {
              await services.auth.revoke(userId, tokenId);
            },
            provider: resolved.ok ? resolved.value : null,
            limits: {
              ...DEFAULT_LIMITS,
              maxSteps: config.GENIE_MAX_STEPS,
              maxOutputTokens: config.GENIE_MAX_OUTPUT_TOKENS,
              turnTimeoutMs: config.GENIE_TURN_TIMEOUT_MS,
              maxConcurrentTurns: config.GENIE_MAX_CONCURRENT_TURNS,
              leaseMs: config.GENIE_LEASE_MS,
              // The model's time limit plus the trusted calls around it (V1 lease length).
              maxTurnMs: config.GENIE_TURN_TIMEOUT_MS + 75_000,
            },
            logger: logger.child({ component: 'genie' }),
            suggest: async (userId) => ({
              time: await services.suggestions.forTime(userId),
              history: await services.suggestions.fromHistory(userId),
            }),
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
          }),
          store: genieStore,
          status: {
            configured: resolved.ok,
            provider: resolved.ok ? resolved.value.provider : null,
            model: resolved.ok ? resolved.value.modelId : null,
            models: resolved.ok
              ? modelChain(resolved.value).map((m) => `${m.provider}:${m.modelId}`)
              : [],
            skipped: resolved.ok && 'skipped' in resolved ? (resolved.skipped ?? []) : [],
          },
        }
      : undefined;
  const genieRetention = setInterval(() => {
    genieStore
      ?.purgeAllExpired()
      .catch((error: unknown) =>
        logger.warn('genie retention purge failed', { error: describeDbError(error) }),
      );
    genieVault
      ?.purgeExpired()
      .catch((error: unknown) =>
        logger.warn('genie vault purge failed', { error: describeDbError(error) }),
      );
    services?.idempotency
      .purgeExpired()
      .catch((error: unknown) =>
        logger.warn('idempotency purge failed', { error: describeDbError(error) }),
      );
  }, TOKEN_PURGE_MS);
  genieRetention.unref();
  const app = createApp({
    logger,
    db,
    catalog,
    commit: config.RENDER_GIT_COMMIT?.slice(0, 7) ?? null,
    api: services
      ? {
          services: genie ? { ...services, genie } : services,
          options: {
            limits,
            publicOrigin: publicUrl ? publicUrl.origin : null,
            trustProxy: config.TRUST_PROXY,
            clientIpHeader: config.CLIENT_IP_HEADER ?? null,
            secureCookies: config.NODE_ENV === 'production' || publicUrl?.protocol === 'https:',
          },
        }
      : null,
    mcp:
      services && mcpHandler
        ? createMcpRoute({
            auth: services.auth,
            handler: mcpHandler,
            logger,
            limiter: limits.mcpPerToken,
            allowedOrigins: [
              ...(publicUrl ? [publicUrl.origin] : []),
              ...config.MCP_ALLOWED_ORIGINS.map((o) => new URL(o).origin),
            ],
            timeoutMs: config.MCP_TIMEOUT_MS,
            maxBodyBytes: 64 * 1024,
          })
        : createUnavailableMcpRoute(),
    ...(config.NODE_ENV === 'production' ? { webDistDir: config.WEB_DIST_DIR } : {}),
  });

  const server = serve({ fetch: app.fetch, hostname: config.HOST, port: config.PORT }, (info) => {
    logger.info('server listening', {
      host: info.address,
      port: info.port,
      node_env: config.NODE_ENV,
    });
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown started', { signal });

    const force = setTimeout(() => {
      logger.error('shutdown timed out; forcing exit', { timeout_ms: config.SHUTDOWN_TIMEOUT_MS });
      process.exit(1);
    }, config.SHUTDOWN_TIMEOUT_MS);
    force.unref();

    // Stop accepting connections, let in-flight requests finish, then release the pool.
    server.close((closeError) => {
      void (async () => {
        if (closeError) logger.error('http server close failed', { error: closeError });
        try {
          // Abort in-flight MCP exchanges (each is one request; nothing to resume).
          await mcpHandler?.close();
        } catch (error) {
          logger.error('mcp handler close failed', { error });
        }
        try {
          await db?.close();
        } catch (error) {
          logger.error('database close failed', { error });
        }
        logger.info('shutdown complete');
        process.exit(closeError ? 1 : 0);
      })();
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled promise rejection', { error: reason });
  });
}
