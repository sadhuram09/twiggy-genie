import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RateLimiter } from '../../src/server/auth/rate-limit.js';
import { datasetAvailable } from '../helpers/dataset.js';
import { legacyHash } from '../helpers/legacy-hash.js';
import { testDatabaseUrl } from './db-helpers.js';
import type { Harness } from './commerce-harness.js';
import {
  DEFAULT_EVAL,
  call,
  createHarness,
  evalToken,
  generousLimits,
  userIdOf,
} from './commerce-harness.js';

const PASSWORD = 'correct horse battery';

describe.skipIf(!testDatabaseUrl || !datasetAvailable)(
  'authentication and the evaluation token endpoint',
  () => {
    let h: Harness;
    beforeAll(async () => {
      h = await createHarness();
    });
    afterAll(() => h.close());

    const userCount = async (): Promise<number> => {
      const [row] = await h.db.sql<{ n: number }[]>`select count(*)::int as n from users`;
      return row!.n;
    };

    const register = (email: string, extra: Record<string, unknown> = {}) =>
      call(h, 'POST', '/api/auth/register', {
        body: {
          email,
          password: PASSWORD,
          diet: 'veg',
          allergens: ['peanut'],
          city: 'Pune',
          ...extra,
        },
      });

    const sessionCookie = (res: { headers: Headers }): string => {
      const set = res.headers.get('set-cookie') ?? '';
      const m = /tg_session=([^;]+)/.exec(set);
      if (!m) throw new Error('no session cookie');
      return m[1]!;
    };

    describe('POST /api/eval/token (official contract)', () => {
      it('returns exactly {token} and the token authenticates as a fresh user with that profile', async () => {
        const res = await call(h, 'POST', '/api/eval/token', {
          body: { diet: 'jain', allergens: ['Peanut', 'tree nut'], city: 'Bengaluru', budget: 500 },
        });
        expect(res.status).toBe(201);
        expect(Object.keys(res.body)).toEqual(['token']);
        expect(res.body.token).toMatch(/^tg_[A-Za-z0-9_-]{43}$/);
        const me = await call(h, 'GET', '/api/me', { token: res.body.token });
        expect(me.status).toBe(200);
        expect(me.body.user.origin).toBe('eval');
        expect(me.body.user.email).toBeNull();
        expect(me.body.credential.kind).toBe('mcp');
        expect(me.body.profile).toMatchObject({
          diet: 'jain',
          city: 'Bengaluru',
          allergens: ['peanut', 'tree_nut'],
          default_budget_inr: 500,
          version: 1,
          delivery: { address_basis: 'city_centre_assumed', simulated: true },
        });
        expect(me.body.profile.addresses).toEqual([
          expect.objectContaining({ city: 'Bengaluru', is_default: true, simulated: true }),
        ]);
        expect(JSON.stringify(me.body)).not.toMatch(/password|scrypt|token_hash/i);
      });

      it('repeated identical requests create distinct, isolated users', async () => {
        const tokens = await Promise.all([1, 2, 3, 4, 5].map(() => evalToken(h)));
        expect(new Set(tokens).size).toBe(5);
        const ids = await Promise.all(tokens.map((t) => userIdOf(h, t)));
        expect(new Set(ids).size).toBe(5);
      });

      it('converts budgets to exact paise and accepts a missing budget', async () => {
        const t = await evalToken(h, { budget: 1999.99 });
        const p = await call(h, 'GET', '/api/profile', { token: t });
        expect(p.body.profile.default_budget_inr).toBe(1999.99);
        const [row] = await h.db.sql<{ b: number }[]>`
        select default_budget_paise as b from profiles where user_id = ${await userIdOf(h, t)}`;
        expect(row!.b).toBe(199999);
        const res = await call(h, 'POST', '/api/eval/token', {
          body: { diet: 'veg', allergens: [], city: 'Pune' },
        });
        expect(res.status).toBe(201);
        const t2 = res.body.token as string;
        expect(
          (await call(h, 'GET', '/api/profile', { token: t2 })).body.profile.default_budget_inr,
        ).toBeNull();
      });

      it.each([
        ['negative budget', { budget: -5 }],
        ['zero budget', { budget: 0 }],
        ['excessive budget', { budget: 10_000_001 }],
        ['sub-paisa budget', { budget: 10.001 }],
        ['string budget', { budget: '500' }],
        ['unknown diet', { diet: 'pescatarian' }],
        ['unknown city', { city: 'Atlantis' }],
        ['allergens not an array', { allergens: 'peanut' }],
        ['bad allergen term', { allergens: ['<script>'] }],
        ['too many allergens', { allergens: Array.from({ length: 21 }, (_, i) => `a${i}`) }],
      ])('rejects %s with VALIDATION_ERROR and creates no user', async (_label, patch) => {
        const before = await userCount();
        const res = await call(h, 'POST', '/api/eval/token', {
          body: { ...DEFAULT_EVAL, ...patch },
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        const after = await userCount();
        expect(after).toBe(before);
      });

      it('rejects non-finite budgets sent as raw JSON and malformed JSON', async () => {
        for (const raw of [
          '{"diet":"veg","allergens":[],"city":"Pune","budget":1e999}',
          '{not json',
        ]) {
          const res = await call(h, 'POST', '/api/eval/token', {
            raw,
            headers: { 'content-type': 'application/json' },
          });
          expect(res.status).toBe(400);
        }
      });

      it('rate-limits token creation per client', async () => {
        const limits = { ...generousLimits(), evalTokenPerIp: new RateLimiter(2, 60_000) };
        const { createApp } = await import('../../src/server/app.js');
        const { createLogger } = await import('../../src/server/logger.js');
        const app = createApp({
          logger: createLogger('error', () => undefined),
          db: h.db,
          api: {
            services: h.services,
            options: { limits, publicOrigin: null, trustProxy: false, secureCookies: false },
          },
        });
        const post = () =>
          app.request('http://localhost/api/eval/token', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(DEFAULT_EVAL),
          });
        expect((await post()).status).toBe(201);
        expect((await post()).status).toBe(201);
        const third = await post();
        expect(third.status).toBe(429);
        expect(third.headers.get('retry-after')).toMatch(/^\d+$/);
        expect(((await third.json()) as { error: { code: string } }).error.code).toBe(
          'RATE_LIMITED',
        );
      });

      it('client-IP diagnostic reports classes only, and the configured header keys the limit', async () => {
        const limits = { ...generousLimits(), evalTokenPerIp: new RateLimiter(1, 60_000) };
        const { createApp } = await import('../../src/server/app.js');
        const { createLogger } = await import('../../src/server/logger.js');
        const app = createApp({
          logger: createLogger('error', () => undefined),
          db: h.db,
          api: {
            services: h.services,
            options: {
              limits,
              publicOrigin: null,
              trustProxy: true,
              clientIpHeader: 'cf-connecting-ip',
              secureCookies: false,
            },
          },
        });
        const diag = await app.request('http://localhost/api/diag/client-ip', {
          headers: {
            'cf-connecting-ip': '203.0.113.9',
            'x-forwarded-for': '203.0.113.9, 10.0.0.1',
          },
        });
        const text = await diag.text();
        expect(diag.status).toBe(200);
        expect(diag.headers.get('cache-control')).toBe('no-store');
        expect(text).not.toMatch(/203\.0\.113|10\.0\.0/);
        expect(JSON.parse(text)).toMatchObject({
          selected: { source: 'header', class: 'documentation' },
          x_forwarded_for: { hops: 2, classes: ['documentation', 'private'] },
        });
        const post = (ip: string) =>
          app.request('http://localhost/api/eval/token', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
            body: JSON.stringify(DEFAULT_EVAL),
          });
        expect((await post('198.51.100.1')).status).toBe(201);
        expect((await post('198.51.100.1')).status).toBe(429);
        expect((await post('198.51.100.2')).status).toBe(201);
      });

      it('caps new accounts per day across eval tokens and registrations', async () => {
        const limits = {
          ...generousLimits(),
          accountsGlobalPerDay: new RateLimiter(1, 86_400_000),
        };
        const { createApp } = await import('../../src/server/app.js');
        const { createLogger } = await import('../../src/server/logger.js');
        const app = createApp({
          logger: createLogger('error', () => undefined),
          db: h.db,
          api: {
            services: h.services,
            options: { limits, publicOrigin: null, trustProxy: false, secureCookies: false },
          },
        });
        const evalToken = () =>
          app.request('http://localhost/api/eval/token', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(DEFAULT_EVAL),
          });
        expect((await evalToken()).status).toBe(201);
        expect((await evalToken()).status).toBe(429);
        const register = await app.request('http://localhost/api/auth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            email: 'cap@example.test',
            password: 'long enough password',
            city: 'Pune',
            diet: 'veg',
            allergens: [],
          }),
        });
        expect(register.status).toBe(429);
      });
    });

    describe('registration, login and sessions', () => {
      it('registers, stores only a scrypt hash, and sets an httpOnly SameSite=Lax session cookie', async () => {
        const res = await register('Alice@Example.com');
        expect(res.status).toBe(201);
        expect(res.body.user.email).toBe('alice@example.com');
        const cookie = res.headers.get('set-cookie')!;
        expect(cookie).toMatch(/HttpOnly/i);
        expect(cookie).toMatch(/SameSite=Lax/i);
        expect(JSON.stringify(res.body)).not.toMatch(/tg_|scrypt|password/i);
        const [u] = await h.db.sql<{ password_hash: string }[]>`
        select password_hash from users where email = 'alice@example.com'`;
        expect(u!.password_hash).toMatch(
          /^scrypt\$131072\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/,
        );
        expect(u!.password_hash).not.toContain(PASSWORD);
      });

      it('stores only SHA-256 token digests, never the token', async () => {
        const token = sessionCookie(await register('digest@example.com'));
        const rows = await h.db.sql<
          { hex: string }[]
        >`select encode(token_hash, 'hex') as hex from auth_tokens`;
        expect(rows.every((r) => r.hex.length === 64)).toBe(true);
        const { createHash } = await import('node:crypto');
        const digest = createHash('sha256').update(token).digest('hex');
        expect(rows.map((r) => r.hex)).toContain(digest);
        const dump = await h.db.sql`select * from auth_tokens`;
        expect(JSON.stringify(dump)).not.toContain(token);
      });

      it('a duplicate e-mail fails with a generic error', async () => {
        await register('dup@example.com');
        const res = await register('DUP@example.com');
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: 'REGISTRATION_FAILED' });
        expect(res.body.error.message).not.toMatch(/exist|taken|already/i);
      });

      it('logs in with correct credentials; wrong password and unknown e-mail look identical', async () => {
        await register('bob@example.com');
        const ok = await call(h, 'POST', '/api/auth/login', {
          body: { email: 'bob@example.com', password: PASSWORD },
        });
        expect(ok.status).toBe(200);
        const cookie = sessionCookie(ok);
        const me = await call(h, 'GET', '/api/me', { headers: { cookie: `tg_session=${cookie}` } });
        expect(me.body.user.email).toBe('bob@example.com');

        const wrong = await call(h, 'POST', '/api/auth/login', {
          body: { email: 'bob@example.com', password: 'nope nope nope' },
        });
        const unknown = await call(h, 'POST', '/api/auth/login', {
          body: { email: 'nobody@example.com', password: PASSWORD },
        });
        for (const r of [wrong, unknown]) {
          expect(r.status).toBe(401);
          expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
        }
        expect(wrong.body.error.message).toBe(unknown.body.error.message);
      });

      it('accepts an M1/M2-parameter hash and upgrades it on login, not on failure', async () => {
        await register('legacy@example.com');
        const old = legacyHash(PASSWORD);
        await h.db.sql`update users set password_hash = ${old} where email = 'legacy@example.com'`;
        const read = async () =>
          (
            await h.db.sql<{ password_hash: string }[]>`
              select password_hash from users where email = 'legacy@example.com'`
          )[0]!.password_hash;
        const wrong = await call(h, 'POST', '/api/auth/login', {
          body: { email: 'legacy@example.com', password: 'nope nope nope' },
        });
        expect(wrong.status).toBe(401);
        expect(await read()).toBe(old);
        const ok = await call(h, 'POST', '/api/auth/login', {
          body: { email: 'legacy@example.com', password: PASSWORD },
        });
        expect(ok.status).toBe(200);
        const upgraded = await read();
        expect(upgraded).toMatch(/^scrypt\$131072\$8\$1\$/);
        const again = await call(h, 'POST', '/api/auth/login', {
          body: { email: 'legacy@example.com', password: PASSWORD },
        });
        expect(again.status).toBe(200);
        expect(await read()).toBe(upgraded);
      });

      it('MCP and Genie bearer tokens cannot perform web-session-only operations', async () => {
        const t = await evalToken(h);
        const genie = (await h.services.auth.issueToken(await userIdOf(h, t), 'genie')).token;
        const ops: [string, string, unknown][] = [
          ['POST', '/api/auth/tokens', {}],
          ['GET', '/api/auth/tokens', undefined],
          ['POST', '/api/auth/logout-all', undefined],
          ['PATCH', '/api/profile', { diet: 'nonveg' }],
          ['POST', '/api/profile/addresses', { line1: 'Elsewhere', city: 'Pune' }],
          ['PUT', '/api/cart/spending-limit', { max_total_inr: null }],
        ];
        for (const token of [t, genie]) {
          for (const [method, path, body] of ops) {
            const r = await call(h, method, path, { token, ...(body ? { body } : {}) });
            expect(r.status, `${method} ${path}`).toBe(403);
          }
        }
      });

      it.each([
        ['missing credentials', {}],
        ['malformed bearer', { authorization: 'Bearer not-a-token' }],
        ['unknown token', { authorization: `Bearer tg_${'A'.repeat(43)}` }],
        ['basic auth', { authorization: 'Basic dXNlcjpwYXNz' }],
      ])('rejects %s with 401', async (_l, headers) => {
        const res = await call(h, 'GET', '/api/me', { headers: headers });
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('UNAUTHENTICATED');
        expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
      });

      it('expired tokens are rejected', async () => {
        const token = await evalToken(h);
        h.clock.advance(61 * 24 * 3600_000);
        try {
          expect((await call(h, 'GET', '/api/me', { token })).status).toBe(401);
        } finally {
          h.clock.advance(-61 * 24 * 3600_000);
        }
        expect((await call(h, 'GET', '/api/me', { token })).status).toBe(200);
      });

      it('housekeeping purges expired token rows and keeps live ones', async () => {
        const doomed = await evalToken(h);
        const doomedUser = await userIdOf(h, doomed);
        const DAYS_61 = 61 * 24 * 3600_000;
        h.clock.advance(DAYS_61);
        try {
          const live = await evalToken(h);
          expect(await h.services.auth.purgeExpiredTokens()).toBeGreaterThanOrEqual(1);
          const [row] = await h.db.sql<{ n: number }[]>`
            select count(*)::int as n from auth_tokens where user_id = ${doomedUser}`;
          expect(row!.n).toBe(0);
          expect((await call(h, 'GET', '/api/me', { token: live })).status).toBe(200);
        } finally {
          h.clock.advance(-DAYS_61);
        }
      });

      it('logout revokes the presented token only', async () => {
        const a = await evalToken(h);
        const b = await evalToken(h);
        expect((await call(h, 'POST', '/api/auth/logout', { token: a })).status).toBe(200);
        expect((await call(h, 'GET', '/api/me', { token: a })).status).toBe(401);
        expect((await call(h, 'GET', '/api/me', { token: b })).status).toBe(200);
      });

      it('a session can mint and revoke MCP tokens; MCP tokens cannot manage tokens or the profile', async () => {
        const cookie = sessionCookie(await register('carol@example.com'));
        const c = { cookie: `tg_session=${cookie}`, origin: 'http://localhost' };
        const minted = await call(h, 'POST', '/api/auth/tokens', { headers: c, body: {} });
        expect(minted.status).toBe(201);
        const mcp = minted.body.token as string;
        expect((await call(h, 'GET', '/api/profile', { token: mcp })).status).toBe(200);
        for (const [method, path, body] of [
          ['PATCH', '/api/profile', { diet: 'nonveg' }],
          ['POST', '/api/profile/addresses', { label: 'Home', line1: 'X', city: 'Pune' }],
          ['PUT', '/api/cart/spending-limit', { max_total_inr: 5000 }],
          ['POST', '/api/auth/tokens', {}],
          ['GET', '/api/auth/tokens', undefined],
        ] as const) {
          const res = await call(h, method, path, { token: mcp, ...(body ? { body } : {}) });
          expect(res.status, `${method} ${path}`).toBe(403);
          expect(res.body.error.code).toBe('FORBIDDEN');
        }
        const listed = await call(h, 'GET', '/api/auth/tokens', { headers: c });
        expect(listed.body.tokens.map((t: { kind: string }) => t.kind).sort()).toEqual([
          'mcp',
          'session',
        ]);
        expect(JSON.stringify(listed.body)).not.toContain('tg_');
        const del = await call(h, 'DELETE', `/api/auth/tokens/${minted.body.id}`, {
          headers: c,
          body: {},
        });
        expect(del.status).toBe(200);
        expect((await call(h, 'GET', '/api/profile', { token: mcp })).status).toBe(401);
      });

      it('cookie requests are CSRF-checked (Origin, Sec-Fetch-Site and JSON content type)', async () => {
        const cookie = sessionCookie(await register('dave@example.com'));
        const base = { cookie: `tg_session=${cookie}` };
        const patch = (headers: Record<string, string>, raw = '{"diet":"nonveg"}') =>
          call(h, 'PATCH', '/api/profile', { headers: { ...base, ...headers }, raw });
        expect(
          (await patch({ 'content-type': 'application/json', origin: 'https://evil.example' })).body
            .error.code,
        ).toBe('CSRF_REJECTED');
        expect(
          (await patch({ 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' })).body
            .error.code,
        ).toBe('CSRF_REJECTED');
        expect((await patch({ 'content-type': 'text/plain' })).body.error.code).toBe(
          'CSRF_REJECTED',
        );
        const ok = await patch({ 'content-type': 'application/json', origin: 'http://localhost' });
        expect(ok.status).toBe(200);
        expect(ok.body.profile.diet).toBe('nonveg');
        // A cookie never authenticates as anything but a session, and bearer is never CSRF-checked.
        const login = await call(h, 'POST', '/api/auth/login', {
          body: { email: 'dave@example.com', password: PASSWORD },
          headers: { origin: 'https://evil.example' },
        });
        expect(login.body.error.code).toBe('CSRF_REJECTED');
      });

      it('identity comes only from credentials: a user_id in a body is rejected, not used', async () => {
        const a = await evalToken(h);
        const b = await evalToken(h);
        const bId = await userIdOf(h, b);
        const res = await call(h, 'POST', '/api/cart/items', {
          token: a,
          body: { dish_id: 'D0001', user_id: bId },
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      });
    });
  },
);
