import { getConnInfo } from '@hono/node-server/conninfo';
import { proxyHeaderShape } from './http/client-ip.js';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { serveStatic } from '@hono/node-server/serve-static';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import { secureHeaders } from 'hono/secure-headers';

import type { CatalogState } from './catalog/service.js';
import type { Database } from './db/client.js';
import { classifyDbError } from './db/errors.js';
import type { ApiOptions, ApiServices } from './http/api.js';
import { createApiRoutes } from './http/api.js';
import { HttpError, errorBody } from './http/errors.js';
import type { Logger } from './logger.js';

export interface AppDeps {
  logger: Logger;
  /** null when DATABASE_URL is not configured; readiness then reports not_ready truthfully. */
  db: Pick<Database, 'ping'> | null;
  /** In-memory catalogue; when provided, readiness also requires it to be loaded. */
  catalog?: { readonly state: CatalogState } | null;
  /** Directory containing the built SPA (index.html + assets). Absent in dev and in tests. */
  webDistDir?: string;
  /** Commerce REST API; mounted at /api when a database is configured. */
  api?: { services: ApiServices; options: ApiOptions } | null;
  /** Remote MCP endpoint (Streamable HTTP); mounted at /mcp when the API is available. */
  mcp?: Hono<{ Variables: { requestId: string } }> | null;
  /** Deployed commit (short SHA) for /healthz; null when unknown (local runs). */
  commit?: string | null;
}

type DatabaseCheck =
  | { status: 'ok'; latency_ms: number }
  | { status: 'not_configured' }
  | { status: 'error'; latency_ms: number; error: string };

// /.well-known/* must never fall through to the SPA: OAuth-probing MCP clients expect a 404,
// not an HTML page with status 200.
const API_PREFIXES = ['/api/', '/mcp', '/.well-known/'];
const isApiPath = (p: string): boolean =>
  p === '/api' || API_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix));

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function createApp({ logger, db, catalog, webDistDir, api, mcp, commit }: AppDeps): Hono {
  const app = new Hono();

  app.use('*', requestId());
  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
      referrerPolicy: 'no-referrer',
    }),
  );

  // Deployment diagnostics: the shape (never the values) of proxy headers on the first few
  // requests, so the client-address source for rate limits can be checked on a real host.
  let proxyShapesLeft = 5;
  app.use('*', async (c: Context, next) => {
    if (proxyShapesLeft > 0 && c.req.path !== '/healthz') {
      proxyShapesLeft -= 1;
      let socket: string | undefined;
      try {
        socket = getConnInfo(c).remote.address;
      } catch {
        socket = undefined;
      }
      logger.info(
        'proxy headers',
        proxyHeaderShape(
          (n) => c.req.header(n),
          socket,
          api
            ? { trustProxy: api.options.trustProxy, header: api.options.clientIpHeader ?? null }
            : undefined,
        ),
      );
    }
    await next();
  });

  // Access log: path only (query strings may carry secrets), never headers or bodies.
  app.use('*', async (c, next) => {
    const started = performance.now();
    await next();
    const fields = {
      request_id: c.get('requestId'),
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Math.round(performance.now() - started),
    };
    if (c.req.path === '/healthz') logger.debug('request', fields);
    else logger.info('request', fields);
  });

  /** Liveness: the process is up and serving. Deliberately does not touch the database. */
  app.get('/healthz', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({
      status: 'ok',
      uptime_s: Math.round(process.uptime()),
      commit: commit ?? null,
    });
  });

  /** Readiness: reports each dependency truthfully; 503 unless every check passes. */
  app.get('/readyz', async (c) => {
    c.header('Cache-Control', 'no-store');
    const database = await checkDatabase(db, logger, c.get('requestId'));
    const catalogCheck = catalog ? { status: catalog.state } : undefined;
    const ready = database.status === 'ok' && (!catalog || catalog.state === 'ready');
    return c.json(
      {
        status: ready ? 'ready' : 'not_ready',
        checks: { database, ...(catalogCheck ? { catalog: catalogCheck } : {}) },
      },
      ready ? 200 : 503,
    );
  });

  if (api) app.route('/api', createApiRoutes(api.services, api.options));
  if (mcp) app.route('/mcp', mcp);

  if (webDistDir) mountWebApp(app, webDistDir, logger);

  app.notFound((c) => c.json(errorBody('NOT_FOUND', 'Route not found', c.get('requestId')), 404));

  app.onError((err, c) => {
    const reqId = c.get('requestId');
    if (err instanceof HttpError) {
      if (err.status >= 500) logger.warn('request failed', { request_id: reqId, code: err.code });
      return c.json(
        errorBody(err.code, err.message, reqId, err.details, err.retryable),
        err.status,
      );
    }
    // V2.3 (O-01): a database failure outside a transaction (withTx translates its own). A safe
    // method changed nothing and may be retried; for any other method this layer cannot know
    // whether an earlier statement of the request was applied, so it never claims a rollback.
    const kind = classifyDbError(err);
    if (kind !== 'other') {
      const safe = SAFE_METHODS.has(c.req.method);
      logger.warn('database unavailable', {
        request_id: reqId,
        path: c.req.path,
        kind,
        error: err,
      });
      c.header('Retry-After', '5');
      return safe
        ? c.json(
            errorBody(
              'SERVICE_UNAVAILABLE',
              'The database was briefly unavailable. Please retry.',
              reqId,
              undefined,
              true,
            ),
            503,
          )
        : c.json(
            errorBody(
              'OUTCOME_UNKNOWN',
              'The database became unavailable during this request, so whether it completed is unknown. Check the current state before trying again.',
              reqId,
            ),
            503,
          );
    }
    logger.error('unhandled error', { request_id: reqId, path: c.req.path, error: err });
    return c.json(errorBody('INTERNAL_ERROR', 'Internal server error', reqId), 500);
  });

  return app;
}

async function checkDatabase(
  db: Pick<Database, 'ping'> | null,
  logger: Logger,
  reqId: string,
): Promise<DatabaseCheck> {
  if (!db) return { status: 'not_configured' };
  const started = performance.now();
  try {
    await db.ping();
    return { status: 'ok', latency_ms: Math.round(performance.now() - started) };
  } catch (error) {
    logger.warn('readiness: database ping failed', { request_id: reqId, error });
    // Generic message: connection errors can include host names and user names.
    return {
      status: 'error',
      latency_ms: Math.round(performance.now() - started),
      error: 'database unreachable',
    };
  }
}

function mountWebApp(app: Hono, webDistDir: string, logger: Logger): void {
  const indexPath = path.join(webDistDir, 'index.html');
  if (!existsSync(indexPath)) {
    logger.warn('web build not found; SPA will not be served', { web_dist_dir: webDistDir });
    return;
  }
  const indexHtml = readFileSync(indexPath, 'utf8');

  app.use(
    '/assets/*',
    serveStatic({
      root: webDistDir,
      onFound: (_path, c) => {
        c.header('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }),
  );
  app.use('*', serveStatic({ root: webDistDir }));

  // SPA fallback for client-side routes; API paths keep their JSON 404s.
  app.get('*', (c, next) => {
    if (isApiPath(c.req.path)) return next();
    c.header('Cache-Control', 'no-cache');
    return c.html(indexHtml);
  });
}
