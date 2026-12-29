import type { McpHttpHandler } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import type { Context } from 'hono';

import type { Limiter } from '../auth/rate-limit.js';
import type { AuthService } from '../auth/service.js';
import { HttpError } from '../http/errors.js';
import type { Logger } from '../logger.js';
import { toAuthInfo } from './server.js';
import type { McpCaller } from './tools.js';

export interface McpRouteOptions {
  auth: AuthService;
  handler: McpHttpHandler;
  logger: Logger;
  /** Per-token request budget for /mcp (V2.3: shared across instances). */
  limiter: Limiter;
  /**
   * Browser origins allowed to call /mcp (DNS-rebinding / cross-site protection). A request
   * WITHOUT an Origin header is a non-browser client and is allowed; it still needs a token.
   */
  allowedOrigins: readonly string[];
  /** Upper bound for one request (the commerce transactions finish far sooner). */
  timeoutMs: number;
  /** Bytes; checked from Content-Length before the SDK reads the body (it enforces it too). */
  maxBodyBytes: number;
}

const BEARER = /^Bearer\s+(\S+)$/i;
const MCP_KINDS = new Set(['mcp', 'genie']);

/** JSON-RPC error with HTTP status: transport-level failures never reach a tool. */
function rpcError(
  c: Context,
  status: 400 | 401 | 403 | 413 | 429 | 503 | 504,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  for (const [k, v] of Object.entries(headers)) c.header(k, v);
  c.header('Cache-Control', 'no-store');
  return c.json({ jsonrpc: '2.0', error: { code, message }, id: null }, status);
}

const challenge = (error?: string) => ({
  'WWW-Authenticate': `Bearer realm="twiggy-mcp"${error ? `, error="${error}"` : ''}`,
});

export function createMcpRoute(opts: McpRouteOptions): Hono<{ Variables: { requestId: string } }> {
  const app = new Hono<{ Variables: { requestId: string } }>();
  const allowed = new Set(opts.allowedOrigins);

  app.all('/', async (c) => {
    const origin = c.req.header('origin');
    if (origin !== undefined && !allowed.has(origin)) {
      return rpcError(c, 403, -32000, 'Origin not allowed');
    }
    const length = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(length) && length > opts.maxBodyBytes) {
      return rpcError(c, 413, -32600, 'Request body too large');
    }

    // Bearer only: a session cookie is never accepted here (no ambient browser credentials).
    const header = c.req.header('authorization');
    if (!header) return rpcError(c, 401, -32001, 'Authentication required', challenge());
    const token = BEARER.exec(header)?.[1];
    let ctx;
    try {
      ctx = token ? await opts.auth.authenticate(token) : null;
    } catch (error) {
      // V2.3: database unreachable while authenticating. Nothing ran; retry shortly.
      if (error instanceof HttpError && error.status === 503) {
        return rpcError(c, 503, -32000, 'Temporarily unavailable; retry shortly', {
          'Retry-After': '5',
        });
      }
      throw error;
    }
    if (!ctx) {
      return rpcError(c, 401, -32001, 'Invalid or expired token', challenge('invalid_token'));
    }
    if (!MCP_KINDS.has(ctx.kind)) {
      // Web-session tokens are for the browser app; mint an MCP token instead.
      return rpcError(c, 403, -32003, 'This token cannot be used for MCP');
    }
    let r;
    try {
      r = await opts.limiter.hit(ctx.tokenId);
    } catch {
      // V2.3: fail closed when the shared limiter is unreachable (never unlimited).
      opts.logger.warn('mcp rate limiter unavailable', { request_id: c.get('requestId') });
      return rpcError(c, 503, -32000, 'Temporarily unavailable; retry shortly', {
        'Retry-After': '5',
      });
    }
    if (!r.ok) {
      return rpcError(c, 429, -32005, 'Too many requests', {
        'Retry-After': String(r.retryAfterSeconds),
      });
    }

    const caller: McpCaller = {
      userId: ctx.userId,
      tokenId: ctx.tokenId,
      kind: ctx.kind as McpCaller['kind'],
      requestId: c.get('requestId'),
      ...(ctx.fence ? { fence: ctx.fence } : {}),
    };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), opts.timeoutMs);
    });
    try {
      const res = await Promise.race([
        opts.handler.fetch(c.req.raw, { authInfo: toAuthInfo(caller, ctx.expiresAt) }),
        timeout,
      ]);
      if (res === 'timeout') {
        opts.logger.warn('mcp request timed out', { request_id: caller.requestId });
        // A placement that committed meanwhile is safe: retrying replays the same order.
        return rpcError(c, 504, -32603, 'Request timed out; check state before retrying');
      }
      const headers = new Headers(res.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(res.body, { status: res.status, headers });
    } finally {
      clearTimeout(timer);
    }
  });

  return app;
}

/**
 * /mcp while the database or catalogue is unavailable: a JSON-RPC error with 503 and
 * Retry-After, so clients see a temporary outage rather than a missing endpoint (404).
 */
export function createUnavailableMcpRoute(): Hono<{ Variables: { requestId: string } }> {
  const app = new Hono<{ Variables: { requestId: string } }>();
  app.all('*', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Retry-After', '30');
    return c.json(
      {
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'The MCP service is temporarily unavailable; retry shortly',
        },
        id: null,
      },
      503,
    );
  });
  return app;
}
