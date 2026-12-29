import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';

import type { ClientIpOptions } from './client-ip.js';
import { pickClientIp } from './client-ip.js';
import type { Limiter, RateLimits } from '../auth/rate-limit.js';
import type { AuthContext, AuthService } from '../auth/service.js';
import { EvalTokenSchema, LoginSchema, RegisterSchema } from '../auth/service.js';
import type { CartService } from '../commerce/cart.js';
import { CartMutationSchema, SpendingLimitSchema } from '../commerce/cart.js';
import type { CheckoutService } from '../commerce/checkout.js';
import { PlaceInputSchema, PreviewInputSchema } from '../commerce/checkout.js';
import type { Tx } from '../commerce/context.js';
import { DomainError } from '../commerce/errors.js';
import type { IdempotencyService } from '../commerce/idempotency.js';
import { parseIdempotencyKey, requestDigest } from '../commerce/idempotency.js';
import { DishId, Quantity, RestaurantId } from '../commerce/inputs.js';
import type { MenuService } from '../commerce/menu.js';
import type { SuggestionService } from '../commerce/suggestions.js';
import type { OrderService } from '../commerce/orders.js';
import { CancelInputSchema } from '../commerce/orders.js';
import type { ProfileService } from '../commerce/profile.js';
import { AddressInputSchema, ProfilePatchSchema } from '../commerce/profile.js';
import { SearchInputSchema } from '../domain/search.js';
import type { GenieAgent, GenieIdempotency } from '../genie/agent.js';
import { storedEvents } from '../genie/agent.js';
import type { ConversationStore } from '../genie/store.js';
import type { GenieEvent } from '../../shared/genie-events.js';
import { streamSSE } from 'hono/streaming';
import { errorBody, HttpError } from './errors.js';

/**
 * Commerce REST API (/api/*). Thin adapters over the shared domain services: each route
 * authenticates, validates its body with zod, calls one service method and returns its DTO.
 * No route evaluates a business rule itself, so REST and the M3 MCP tools share one engine.
 */
export interface ApiServices {
  auth: AuthService;
  profiles: ProfileService;
  menus: MenuService;
  /** M7A time-of-day and order-history suggestions (read-only). */
  suggestions: SuggestionService;
  carts: CartService;
  checkout: CheckoutService;
  orders: OrderService;
  /** V2.3 Idempotency-Key records (cart mutations and Genie turns). */
  idempotency: IdempotencyService;
  /** Genie (M4); absent when the server runs without it. */
  genie?: { agent: GenieAgent; store: ConversationStore; status: GenieStatus };
}

export interface GenieStatus {
  configured: boolean;
  provider: string | null;
  model: string | null;
  /** M7B: the whole model chain in order ("provider:model"), never keys. */
  models?: string[];
  /** Chain entries left out because their provider key is not set. */
  skipped?: string[];
}

export interface ApiOptions {
  limits: RateLimits;
  /** Public origin (https://…); cookie requests with another Origin are rejected (CSRF). */
  publicOrigin: string | null;
  /** Use the right-most X-Forwarded-For hop as the client IP (one trusted proxy, e.g. Render). */
  trustProxy: boolean;
  /** Edge header holding the client address (with trustProxy), e.g. cf-connecting-ip. */
  clientIpHeader?: string | null;
  /** Set the Secure attribute on the session cookie. */
  secureCookies: boolean;
  /** Server-side tick for the order-tracking stream (default 2000 ms). */
  trackPollMs?: number;
}

export const SESSION_COOKIE = 'tg_session';

type Env = {
  Variables: { requestId: string; auth: AuthContext; authVia: 'bearer' | 'cookie' };
};

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function clientIp(c: Context, opts: ClientIpOptions): string {
  let socket: string | undefined;
  try {
    socket = getConnInfo(c).remote.address;
  } catch {
    socket = undefined;
  }
  return pickClientIp((n) => c.req.header(n), socket, opts);
}

/**
 * Applies a limiter. V2.3: a shared limiter that cannot reach the database fails CLOSED (503,
 * retryable): an expensive or sensitive operation never becomes unlimited during an outage.
 */
export async function limit(c: Context, limiter: Limiter, key: string): Promise<void> {
  let r;
  try {
    r = await limiter.hit(key);
  } catch {
    c.header('Retry-After', '5');
    throw new DomainError(
      'SERVICE_UNAVAILABLE',
      'This request cannot be accepted right now. Please retry shortly.',
      { limiter: 'unavailable' },
    );
  }
  if (!r.ok) {
    c.header('Retry-After', String(r.retryAfterSeconds));
    throw new DomainError('RATE_LIMITED', 'Too many requests. Try again shortly.', {
      retry_after_seconds: r.retryAfterSeconds,
    });
  }
}

const isJson = (c: Context) => /^application\/json\b/i.test(c.req.header('content-type') ?? '');

async function readJson(
  c: Context,
  opts: { optional?: boolean; lenientType?: boolean } = {},
): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === '') {
    if (opts.optional) return {};
    throw new DomainError('VALIDATION_ERROR', 'A JSON request body is required');
  }
  if (!opts.lenientType && !isJson(c)) {
    throw new DomainError(
      'UNSUPPORTED_MEDIA_TYPE',
      'Send the body as JSON with Content-Type: application/json',
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'The request body is not valid JSON');
  }
}

const GenieMessageSchema = z
  .object({
    message: z.string().min(1).max(2_000),
    /** 'voice' when the text was dictated: it then cannot approve a pending action (V-001). */
    input: z.enum(['text', 'voice']).optional(),
  })
  .strict();
const GenieDecisionSchema = z.object({ decision: z.enum(['approve', 'decline']) }).strict();

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const r = schema.safeParse(raw);
  if (!r.success) {
    // Issue paths and messages only; input values are never echoed back.
    throw new DomainError('VALIDATION_ERROR', 'The request is invalid', {
      issues: r.error.issues
        .slice(0, 20)
        .map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

export function createApiRoutes(services: ApiServices, opts: ApiOptions): Hono<Env> {
  const api = new Hono<Env>();
  const { limits } = opts;

  api.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  api.use(
    '*',
    bodyLimit({
      maxSize: 32 * 1024,
      onError: (c) =>
        c.json(errorBody('VALIDATION_ERROR', 'Request body too large', c.get('requestId')), 413),
    }),
  );

  /** CSRF defence for cookie-authenticated (and login/register) requests. */
  const assertSameOrigin = (c: Context): void => {
    const site = c.req.header('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') {
      throw new DomainError('CSRF_REJECTED', 'Cross-site request rejected');
    }
    const origin = c.req.header('origin');
    if (origin && origin !== (opts.publicOrigin ?? new URL(c.req.url).origin)) {
      throw new DomainError('CSRF_REJECTED', 'Cross-origin request rejected');
    }
    // Cross-site HTML forms cannot send application/json without a CORS preflight.
    if (UNSAFE.has(c.req.method) && !isJson(c)) {
      throw new DomainError(
        'CSRF_REJECTED',
        'Browser requests must send Content-Type: application/json',
      );
    }
  };

  const setSession = (c: Context, token: string, expiresAt: Date): void => {
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: opts.secureCookies,
      sameSite: 'Lax',
      path: '/',
      expires: expiresAt,
    });
  };

  const authenticate = createMiddleware<Env>(async (c, next) => {
    const header = c.req.header('authorization');
    let token: string | undefined;
    let via: 'bearer' | 'cookie';
    if (header !== undefined) {
      // An Authorization header is authoritative; a bad one never falls back to the cookie.
      token = /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
      via = 'bearer';
    } else {
      token = getCookie(c, SESSION_COOKIE);
      via = 'cookie';
      if (token && UNSAFE.has(c.req.method)) assertSameOrigin(c);
    }
    const ctx = token ? await services.auth.authenticate(token) : null;
    if (!ctx || (via === 'cookie' && ctx.kind !== 'session')) {
      c.header('WWW-Authenticate', 'Bearer realm="twiggy-genie"');
      throw new DomainError(
        'UNAUTHENTICATED',
        token ? 'Invalid or expired credentials' : 'Authentication required',
      );
    }
    await limit(c, limits.apiPerUser, ctx.userId);
    c.set('auth', ctx);
    c.set('authVia', via);
    await next();
  });

  /**
   * V2.3 (K-03): a cart mutation with an Idempotency-Key is applied at most once. The key is
   * claimed and the change made in one transaction, and a retry (even concurrent) receives the
   * first response with `Idempotent-Replayed: true`. Without the header: V1 behaviour.
   */
  const idempotentMutation = async (
    c: Context<Env>,
    body: unknown,
    run: (tx: Tx | undefined) => Promise<unknown>,
  ) => {
    const keyHash = parseIdempotencyKey(c.req.header('idempotency-key'));
    if (!keyHash) return c.json(await run(undefined));
    try {
      const r = await services.idempotency.run(
        {
          userId: uid(c),
          scope: 'cart.mutation',
          keyHash,
          requestHash: requestDigest({ method: c.req.method, path: c.req.path, body }),
        },
        async (tx) => ({ status: 200, body: await run(tx) }),
      );
      if (r.replayed) c.header('Idempotent-Replayed', 'true');
      return c.json(r.body as Record<string, unknown>, r.status as 200);
    } catch (error) {
      if (error instanceof DomainError && error.reason === 'OUTCOME_UNKNOWN') {
        // With a key the retry is safe: it replays the change if it committed, else applies it.
        throw new HttpError(
          503,
          'OUTCOME_UNKNOWN',
          'The connection was lost while saving. Retry with the same Idempotency-Key: the change is applied at most once.',
          undefined,
          true,
        );
      }
      throw error;
    }
  };

  /** Profile, address, spending-limit and token management need the user's own session. */
  const requireSession = (c: Context<Env>): AuthContext => {
    const ctx = c.get('auth');
    if (ctx.kind !== 'session') {
      throw new DomainError(
        'FORBIDDEN',
        'This action needs the account holder signed in to the Twiggy app; API and MCP tokens cannot perform it.',
      );
    }
    return ctx;
  };
  const uid = (c: Context<Env>) => c.get('auth').userId;
  const ipOpts: ClientIpOptions = {
    trustProxy: opts.trustProxy,
    header: opts.clientIpHeader ?? null,
  };

  // ─── Public ───────────────────────────────────────────────────────────────────────────

  /** Official evaluation contract: {diet, allergens, city, budget} → {token}. */
  api.post('/eval/token', async (c) => {
    const ip = clientIp(c, ipOpts);
    await limit(c, limits.evalTokenPerIp, ip);
    await limit(c, limits.evalTokenGlobal, 'global');
    await limit(c, limits.accountsGlobalPerDay, 'global');
    const input = parse(EvalTokenSchema, await readJson(c, { lenientType: true }));
    const issued = await services.auth.createEvaluationUser(input);
    return c.json({ token: issued.token }, 201);
  });

  api.post('/auth/register', async (c) => {
    assertSameOrigin(c);
    await limit(c, limits.registerPerIp, clientIp(c, ipOpts));
    await limit(c, limits.accountsGlobalPerDay, 'global');
    const input = parse(RegisterSchema, await readJson(c));
    const issued = await services.auth.register(input);
    setSession(c, issued.token, issued.expiresAt);
    return c.json(
      {
        user: await services.auth.getUser(issued.userId),
        profile: await services.profiles.getProfile(issued.userId),
      },
      201,
    );
  });

  api.post('/auth/login', async (c) => {
    assertSameOrigin(c);
    await limit(c, limits.loginPerIp, clientIp(c, ipOpts));
    const input = parse(LoginSchema, await readJson(c));
    await limit(c, limits.loginPerEmail, input.email);
    const issued = await services.auth.login(input);
    setSession(c, issued.token, issued.expiresAt);
    return c.json({ user: await services.auth.getUser(issued.userId) });
  });

  // ─── Authenticated ────────────────────────────────────────────────────────────────────
  api.use('/auth/logout', authenticate);
  api.use('/auth/logout-all', authenticate);
  api.use('/auth/tokens', authenticate);
  api.use('/auth/tokens/*', authenticate);
  for (const p of [
    '/me',
    '/profile',
    '/profile/*',
    '/search',
    '/suggestions',
    '/restaurants/*',
    '/cart',
    '/cart/*',
    '/checkout/*',
    '/orders',
    '/orders/*',
    '/genie/*',
  ]) {
    api.use(p, authenticate);
  }

  api.post('/auth/logout', async (c) => {
    const ctx = c.get('auth');
    await services.auth.revoke(ctx.userId, ctx.tokenId);
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: opts.secureCookies });
    return c.json({ revoked: true });
  });

  api.post('/auth/logout-all', async (c) => {
    const ctx = requireSession(c);
    const revoked = await services.auth.revokeAll(ctx.userId);
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: opts.secureCookies });
    return c.json({ revoked });
  });

  api.get('/auth/tokens', async (c) => {
    const ctx = requireSession(c);
    return c.json({ tokens: await services.auth.listTokens(ctx.userId) });
  });

  /** Creates an MCP bearer token for connecting an external client; shown once. */
  api.post('/auth/tokens', async (c) => {
    const ctx = requireSession(c);
    await limit(c, limits.tokenCreatePerUser, ctx.userId);
    parse(
      z.object({ kind: z.literal('mcp').default('mcp') }).strict(),
      await readJson(c, { optional: true }),
    );
    const issued = await services.auth.issueToken(ctx.userId, 'mcp');
    return c.json(
      {
        token: issued.token,
        id: issued.tokenId,
        kind: issued.kind,
        expires_at: issued.expiresAt.toISOString(),
      },
      201,
    );
  });

  api.delete('/auth/tokens/:id', async (c) => {
    const ctx = requireSession(c);
    if (!(await services.auth.revoke(ctx.userId, c.req.param('id')))) {
      throw new DomainError('NOT_FOUND', 'Token not found');
    }
    return c.json({ revoked: true });
  });

  api.get('/me', async (c) => {
    const ctx = c.get('auth');
    return c.json({
      user: await services.auth.getUser(ctx.userId),
      credential: { kind: ctx.kind, expires_at: ctx.expiresAt.toISOString() },
      profile: await services.profiles.getProfile(ctx.userId),
    });
  });

  api.get('/profile', async (c) => c.json({ profile: await services.profiles.getProfile(uid(c)) }));

  api.patch('/profile', async (c) => {
    const ctx = requireSession(c);
    const patch = parse(ProfilePatchSchema, await readJson(c));
    const profile = await services.profiles.updateProfile(ctx.userId, patch);
    // Re-validate the existing cart against the new profile; unsafe lines block checkout.
    return c.json({ profile, cart: await services.carts.view(ctx.userId) });
  });

  api.post('/profile/addresses', async (c) => {
    const ctx = requireSession(c);
    const input = parse(AddressInputSchema, await readJson(c));
    return c.json({ profile: await services.profiles.addAddress(ctx.userId, input) }, 201);
  });

  api.put('/profile/addresses/:id', async (c) => {
    const ctx = requireSession(c);
    const input = parse(AddressInputSchema, await readJson(c));
    return c.json({
      profile: await services.profiles.updateAddress(ctx.userId, c.req.param('id'), input),
    });
  });

  api.delete('/profile/addresses/:id', async (c) => {
    const ctx = requireSession(c);
    return c.json({
      profile: await services.profiles.deleteAddress(ctx.userId, c.req.param('id')),
    });
  });

  api.post('/search', async (c) => {
    const input = parse(SearchInputSchema, await readJson(c, { optional: true }));
    return c.json(await services.menus.search(uid(c), input));
  });

  /** M7A: read-only picks for the signed-in user (own orders only), revalidated now. */
  api.get('/suggestions', async (c) => {
    const userId = uid(c);
    const [time, history] = await Promise.all([
      services.suggestions.forTime(userId),
      services.suggestions.fromHistory(userId),
    ]);
    return c.json({ time, history });
  });

  api.get('/restaurants/:id/menu', async (c) => {
    const id = parse(RestaurantId, c.req.param('id'));
    const compatibleOnly = parse(
      z.enum(['true', 'false']).default('false'),
      c.req.query('compatible_only'),
    );
    return c.json(await services.menus.menu(uid(c), id, compatibleOnly === 'true'));
  });

  api.get('/cart', async (c) => c.json({ cart: await services.carts.view(uid(c)) }));

  /** add_to_cart contract: add / set / replace (plus subtract for the web UI). */
  api.post('/cart/items', async (c) => {
    const input = parse(CartMutationSchema, await readJson(c));
    return idempotentMutation(c, input, (tx) =>
      services.carts.mutate(uid(c), input, tx ? { tx } : {}),
    );
  });

  api.patch('/cart/items/:dishId', async (c) => {
    const dishId = parse(DishId, c.req.param('dishId'));
    const { quantity } = parse(z.object({ quantity: Quantity }).strict(), await readJson(c));
    const input = { dish_id: dishId, quantity, mode: 'set' as const, replace_cart: false };
    return idempotentMutation(c, input, (tx) =>
      services.carts.mutate(uid(c), input, tx ? { tx } : {}),
    );
  });

  api.delete('/cart/items/:dishId', async (c) => {
    const dishId = parse(DishId, c.req.param('dishId'));
    const input = { dish_id: dishId, quantity: 0, mode: 'set' as const, replace_cart: false };
    return idempotentMutation(c, input, (tx) =>
      services.carts.mutate(uid(c), input, tx ? { tx } : {}),
    );
  });

  api.delete('/cart', async (c) =>
    idempotentMutation(c, {}, async (tx) => ({
      cart: await services.carts.clear(uid(c), tx ? { tx } : {}),
    })),
  );

  api.put('/cart/spending-limit', async (c) => {
    const ctx = requireSession(c);
    const { max_total_inr } = parse(SpendingLimitSchema, await readJson(c));
    return c.json({ cart: await services.carts.setSpendingLimitByUser(ctx.userId, max_total_inr) });
  });

  api.post('/checkout/preview', async (c) => {
    const input = parse(PreviewInputSchema, await readJson(c, { optional: true }));
    return c.json(await services.checkout.preview(uid(c), input));
  });

  api.post('/orders', async (c) => {
    const { confirmation_id } = parse(PlaceInputSchema, await readJson(c));
    const result = await services.checkout.place(uid(c), confirmation_id);
    return c.json(result, result.replayed ? 200 : 201);
  });

  api.get('/orders', async (c) => {
    const n = parse(z.coerce.number().int().min(1).max(50).default(20), c.req.query('limit'));
    return c.json(await services.orders.list(uid(c), n));
  });

  api.get('/orders/latest/track', async (c) => c.json(await services.orders.track(uid(c))));
  api.get('/orders/:id', async (c) =>
    c.json({ order: await services.orders.get(uid(c), c.req.param('id')) }),
  );
  api.get('/orders/:id/track', async (c) =>
    c.json(await services.orders.track(uid(c), c.req.param('id'))),
  );

  /**
   * Live tracking (SSE). Status comes only from the server's persisted lifecycle: each tick
   * calls the same `track` as GET …/track (which advances and stores due status events).
   * Event ids are the history length, so a reconnect with Last-Event-ID never repeats one.
   */
  api.get('/orders/:id/events', async (c) => {
    const userId = uid(c);
    const id = c.req.param('id');
    const first = await services.orders.track(userId, id); // 404 before the stream starts
    const sinceHeader = Number(c.req.header('last-event-id') ?? '0');
    const since = Number.isInteger(sinceHeader) && sinceHeader >= 0 ? sinceHeader : 0;
    return streamSSE(c, async (stream) => {
      let closed = false;
      stream.onAbort(() => {
        closed = true;
      });
      let sent = since;
      let current = first;
      const deadline = Date.now() + 30 * 60_000;
      for (;;) {
        if (current.status_history.length > sent || sent === 0) {
          sent = current.status_history.length;
          await stream.writeSSE({
            id: String(sent),
            event: 'track',
            data: JSON.stringify(current),
          });
        }
        const terminal = current.status === 'DELIVERED' || current.status === 'CANCELLED';
        if (terminal || closed || Date.now() > deadline) break;
        await stream.sleep(opts.trackPollMs ?? 2_000);
        if (closed) break;
        try {
          current = await services.orders.track(userId, id);
        } catch {
          break; // the client falls back to polling GET …/track
        }
      }
    });
  });

  api.post('/orders/:id/cancel', async (c) => {
    const { reason } = parse(CancelInputSchema, await readJson(c, { optional: true }));
    return c.json(await services.orders.cancel(uid(c), c.req.param('id'), reason));
  });

  // ─── Genie (M4) ───────────────────────────────────────────────────────────────────────
  // Session (browser) or MCP-kind tokens only: Genie's own short-lived tokens are for /mcp.

  const genie = services.genie;
  const requireGenie = (c: Context<Env>) => {
    if (!genie) throw new DomainError('GENIE_UNAVAILABLE', 'Genie is not enabled on this server');
    if (c.get('auth').kind === 'genie') {
      throw new DomainError('FORBIDDEN', 'Genie tokens cannot call the Genie chat API');
    }
    return genie;
  };

  api.get('/genie/status', (c) => c.json(requireGenie(c).status));

  api.post('/genie/conversations', async (c) => {
    const g = requireGenie(c);
    return c.json({ conversation: await g.store.create(uid(c)) }, 201);
  });

  api.get('/genie/conversations', async (c) => {
    const g = requireGenie(c);
    const n = parse(z.coerce.number().int().min(1).max(50).default(20), c.req.query('limit'));
    return c.json({ conversations: await g.store.list(uid(c), n) });
  });

  api.get('/genie/conversations/:id', async (c) => {
    const g = requireGenie(c);
    const { summary, state } = await g.store.get(uid(c), c.req.param('id'));
    const messages = await g.store.history(uid(c), c.req.param('id'));
    return c.json({
      conversation: summary,
      state: {
        phase: state.phase,
        limit_inr: state.limit_inr,
        last_order_id: state.last_order_id,
        // Pending action handle and amounts only; never a confirmation id.
        pending: state.pending
          ? {
              action_id: state.pending.id,
              kind: state.pending.kind,
              total_inr: 'total_inr' in state.pending ? state.pending.total_inr : null,
            }
          : null,
      },
      messages,
    });
  });

  /**
   * V2.3 (K-02): an Idempotency-Key on a Genie request makes a retry safe. Checked here first so
   * common cases get a proper HTTP status; the agent re-checks authoritatively under the
   * conversation lease. A completed (or interrupted) request is answered from its record, never
   * run again; one still running gets 409 IDEMPOTENCY_IN_PROGRESS.
   */
  const genieKey = async (
    c: Context<Env>,
    scope: 'genie.message' | 'genie.action' | 'genie.preview',
    parts: Record<string, unknown>,
  ): Promise<{ idem: GenieIdempotency | undefined; stored: GenieEvent[] | null }> => {
    const keyHash = parseIdempotencyKey(c.req.header('idempotency-key'));
    if (!keyHash) return { idem: undefined, stored: null };
    const idem = { scope, keyHash, requestHash: requestDigest({ scope, ...parts }) };
    const row = await services.idempotency.find({ userId: uid(c), scope, keyHash });
    if (!row) return { idem, stored: null };
    if (!row.requestHash.equals(idem.requestHash)) {
      throw new DomainError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different request. Use a new key for a new request.',
      );
    }
    if (row.status !== 'in_progress' && row.response) {
      c.header('Idempotent-Replayed', 'true');
      return { idem, stored: storedEvents(row.response) };
    }
    if (await services.idempotency.turnAlive(row)) {
      c.header('Retry-After', '2');
      throw new DomainError(
        'IDEMPOTENCY_IN_PROGRESS',
        'Genie is still working on this request. Retry shortly to get its reply.',
      );
    }
    return { idem, stored: null }; // interrupted: the agent records and reports it
  };

  api.post('/genie/conversations/:id/messages', async (c) => {
    const g = requireGenie(c);
    const { message, input } = parse(GenieMessageSchema, await readJson(c));
    const userId = uid(c);
    const id = c.req.param('id');
    await g.store.get(userId, id); // 404 before the stream starts
    const { idem, stored } = await genieKey(c, 'genie.message', {
      conversation_id: id,
      message: message.trim(),
      input: input ?? 'text',
    });
    // A replay is not a new turn: it does not count against the turn limit.
    if (!stored) await limit(c, limits.genieTurnsPerUser, userId);
    return streamSSE(c, async (stream) => {
      if (stored) {
        for (const e of stored) await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
        return;
      }
      const ac = new AbortController();
      stream.onAbort(() => ac.abort());
      // Writes are chained so events keep their order and the stream ends after the last one.
      let chain: Promise<void> = Promise.resolve();
      const send = (e: GenieEvent) => {
        chain = chain
          .then(() => stream.writeSSE({ event: e.type, data: JSON.stringify(e) }))
          .catch(() => undefined);
      };
      try {
        await g.agent.sendMessage(userId, id, message, send, ac.signal, input ?? 'text', idem);
      } catch (error) {
        const code = error instanceof DomainError ? error.reason : 'INTERNAL_ERROR';
        const msg = error instanceof DomainError ? error.message : 'Genie hit an unexpected error';
        send({ type: 'error', code, message: msg, recoverable: code !== 'INTERNAL_ERROR' });
      }
      await chain;
    });
  });

  /** Review-order button: trusted preview of the current cart (no model call). */
  api.post('/genie/conversations/:id/preview', async (c) => {
    const g = requireGenie(c);
    await readJson(c, { optional: true });
    const userId = uid(c);
    const id = c.req.param('id');
    const { idem, stored } = await genieKey(c, 'genie.preview', { conversation_id: id });
    if (stored) return c.json({ events: stored, replayed: true });
    await limit(c, limits.genieTurnsPerUser, userId);
    const events: GenieEvent[] = [];
    await g.agent.requestPreview(userId, id, (e) => events.push(e), idem);
    return c.json({ events, ...(replayedRun(events) ? { replayed: true } : {}) });
  });

  api.post('/genie/conversations/:id/actions/:actionId', async (c) => {
    const g = requireGenie(c);
    const { decision } = parse(GenieDecisionSchema, await readJson(c));
    const userId = uid(c);
    const id = c.req.param('id');
    const actionId = c.req.param('actionId');
    const { idem, stored } = await genieKey(c, 'genie.action', {
      conversation_id: id,
      action_id: actionId,
      decision,
    });
    if (stored) return c.json({ events: stored, replayed: true });
    await limit(c, limits.genieTurnsPerUser, userId);
    const events: GenieEvent[] = [];
    await g.agent.resolveAction(userId, id, actionId, decision, (e) => events.push(e), idem);
    return c.json({ events, ...(replayedRun(events) ? { replayed: true } : {}) });
  });

  return api;
}

/** True when the agent answered from an idempotency record (it marks `turn-start` replayed). */
function replayedRun(events: readonly GenieEvent[]): boolean {
  const first = events[0];
  return first?.type === 'turn-start' && first.replayed === true;
}
