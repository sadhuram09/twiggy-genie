import { serve } from '@hono/node-server';

import { createApp } from './app.js';
import { CatalogService } from './catalog/service.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase } from './db/client.js';
import { describeDbError } from './db/errors.js';
import { createLogger } from './logger.js';

const CATALOG_SYNC_MS = 60_000;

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

  const app = createApp({
    logger,
    db,
    catalog,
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
