import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';

import type { RateLimiter, RateLimits } from '../auth/rate-limit.js';
import type { AuthContext, AuthService } from '../auth/service.js';
import { EvalTokenSchema, LoginSchema, RegisterSchema } from '../auth/service.js';
import type { CartService } from '../commerce/cart.js';
import { CartMutationSchema, SpendingLimitSchema } from '../commerce/cart.js';
import type { CheckoutService } from '../commerce/checkout.js';
import { PlaceInputSchema, PreviewInputSchema } from '../commerce/checkout.js';
import { DomainError } from '../commerce/errors.js';
import { DishId, Quantity, RestaurantId } from '../commerce/inputs.js';
import type { MenuService } from '../commerce/menu.js';
import type { OrderService } from '../commerce/orders.js';
import { CancelInputSchema } from '../commerce/orders.js';
import type { ProfileService } from '../commerce/profile.js';
import { AddressInputSchema, ProfilePatchSchema } from '../commerce/profile.js';
import { SearchInputSchema } from '../domain/search.js';
import { errorBody } from './errors.js';

/**
 * Commerce REST API (/api/*). Thin adapters over the shared domain services: each route
 * authenticates, validates its body with zod, calls one service method and returns its DTO.
 * No route evaluates a business rule itself, so REST and the M3 MCP tools share one engine.
 */
export interface ApiServices {
  auth: AuthService;
  profiles: ProfileService;
  menus: MenuService;
  carts: CartService;
  checkout: CheckoutService;
  orders: OrderService;
}

export interface ApiOptions {
  limits: RateLimits;
  /** Public origin (https://…); cookie requests with another Origin are rejected (CSRF). */
  publicOrigin: string | null;
  /** Use the right-most X-Forwarded-For hop as the client IP (one trusted proxy, e.g. Render). */
  trustProxy: boolean;
  /** Set the Secure attribute on the session cookie. */
  secureCookies: boolean;
}

export const SESSION_COOKIE = 'tg_session';

type Env = {
  Variables: { requestId: string; auth: AuthContext; authVia: 'bearer' | 'cookie' };
};

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function clientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const hops = (c.req.header('x-forwarded-for') ?? '')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1]!;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function limit(c: Context, limiter: RateLimiter, key: string): void {
  const r = limiter.hit(key);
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
    limit(c, limits.apiPerUser, ctx.userId);
    c.set('auth', ctx);
    c.set('authVia', via);
    await next();
  });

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

  // ─── Public ───────────────────────────────────────────────────────────────────────────

  /** Official evaluation contract: {diet, allergens, city, budget} → {token}. */
  api.post('/eval/token', async (c) => {
    const ip = clientIp(c, opts.trustProxy);
    limit(c, limits.evalTokenGlobal, 'global');
    limit(c, limits.evalTokenPerIp, ip);
    const input = parse(EvalTokenSchema, await readJson(c, { lenientType: true }));
    const issued = await services.auth.createEvaluationUser(input);
    return c.json({ token: issued.token }, 201);
  });

  api.post('/auth/register', async (c) => {
    assertSameOrigin(c);
    limit(c, limits.registerPerIp, clientIp(c, opts.trustProxy));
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
    limit(c, limits.loginPerIp, clientIp(c, opts.trustProxy));
    const input = parse(LoginSchema, await readJson(c));
    limit(c, limits.loginPerEmail, input.email);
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
    '/restaurants/*',
    '/cart',
    '/cart/*',
    '/checkout/*',
    '/orders',
    '/orders/*',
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
    limit(c, limits.tokenCreatePerUser, ctx.userId);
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
    return c.json(await services.carts.mutate(uid(c), input));
  });

  api.patch('/cart/items/:dishId', async (c) => {
    const dishId = parse(DishId, c.req.param('dishId'));
    const { quantity } = parse(z.object({ quantity: Quantity }).strict(), await readJson(c));
    return c.json(
      await services.carts.mutate(uid(c), {
        dish_id: dishId,
        quantity,
        mode: 'set',
        replace_cart: false,
      }),
    );
  });

  api.delete('/cart/items/:dishId', async (c) => {
    const dishId = parse(DishId, c.req.param('dishId'));
    return c.json(
      await services.carts.mutate(uid(c), {
        dish_id: dishId,
        quantity: 0,
        mode: 'set',
        replace_cart: false,
      }),
    );
  });

  api.delete('/cart', async (c) => c.json({ cart: await services.carts.clear(uid(c)) }));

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

  api.post('/orders/:id/cancel', async (c) => {
    const { reason } = parse(CancelInputSchema, await readJson(c, { optional: true }));
    return c.json(await services.orders.cancel(uid(c), c.req.param('id'), reason));
  });

  return api;
}
