import { serve } from '@hono/node-server';

import { createApp } from './app.js';
import { CatalogService } from './catalog/service.js';
import { defaultRateLimits } from './auth/rate-limit.js';
import { createCommerceServices } from './commerce/index.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase } from './db/client.js';
import { describeDbError } from './db/errors.js';
import { createLogger } from './logger.js';
import { createMcpRoute } from './mcp/http.js';
import { createMcpEndpoint } from './mcp/server.js';

const CATALOG_SYNC_MS = 60_000;
const TOKEN_PURGE_MS = 3_600_000;
const LIFECYCLE_SWEEP_MS = 5_000;

function main(): void {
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
  const db = config.DATABASE_URL ? createDatabase(config.DATABASE_URL) : null;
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
  const limits = defaultRateLimits();
  const mcpHandler = services && db ? createMcpEndpoint({ api: services, db, logger }) : null;
  const app = createApp({
    logger,
    db,
    catalog,
    api: services
      ? {
          services,
          options: {
            limits,
            publicOrigin: publicUrl ? publicUrl.origin : null,
            trustProxy: config.TRUST_PROXY,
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
        : null,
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

main();
