import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/server/app.js';
import type { Database } from '../../src/server/db/client.js';
import { HttpError } from '../../src/server/http/errors.js';
import { createLogger } from '../../src/server/logger.js';

const lines: string[] = [];
const logger = createLogger('debug', (line) => lines.push(line));

const fakeDb = (ping: () => Promise<void>): Pick<Database, 'ping' | 'close'> => ({
  ping,
  close: () => Promise.resolve(),
});

describe('GET /healthz', () => {
  it('reports liveness without touching the database', async () => {
    let pinged = false;
    const app = createApp({
      logger,
      db: fakeDb(() => {
        pinged = true;
        return Promise.resolve();
      }),
    });
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(pinged).toBe(false);
  });
});

describe('GET /readyz', () => {
  it('is not ready when no database is configured (never fakes readiness)', async () => {
    const res = await createApp({ logger, db: null }).request('/readyz');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: 'not_ready',
      checks: { database: { status: 'not_configured' } },
    });
  });

  it('is not ready when the database ping fails, without leaking connection details', async () => {
    const app = createApp({
      logger,
      db: fakeDb(() =>
        Promise.reject(new Error('connect ECONNREFUSED postgres://app:hunter2@db.internal:5432')),
      ),
    });
    const res = await app.request('/readyz');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { checks: { database: Record<string, unknown> } };
    expect(body.checks.database).toMatchObject({ status: 'error', error: 'database unreachable' });
    expect(JSON.stringify(body)).not.toContain('hunter2');
    expect(lines.join('\n')).not.toContain('hunter2');
  });

  it('is ready only when the database ping succeeds', async () => {
    const res = await createApp({ logger, db: fakeDb(() => Promise.resolve()) }).request('/readyz');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: 'ready',
      checks: { database: { status: 'ok' } },
    });
  });
});

describe('error handling', () => {
  it('returns a JSON 404 envelope with a request id for unknown API routes', async () => {
    const res = await createApp({ logger, db: null }).request('/api/does-not-exist');
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; request_id: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.request_id).toBe(res.headers.get('x-request-id'));
  });

  it('hides internal error details behind INTERNAL_ERROR', async () => {
    const app = createApp({ logger, db: null });
    app.get('/api/boom', () => {
      throw new Error('secret internal detail tg_abcdefghijklmnop');
    });
    const res = await app.request('/api/boom');
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain('INTERNAL_ERROR');
    expect(text).not.toContain('secret internal detail');
    expect(lines.join('\n')).not.toContain('tg_abcdefghijklmnop');
  });

  it('maps HttpError to its status and code', async () => {
    const app = createApp({ logger, db: null });
    app.get('/api/teapot', () => {
      throw new HttpError(409, 'CONFLICT_EXAMPLE', 'Conflict happened');
    });
    const res = await app.request('/api/teapot');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'CONFLICT_EXAMPLE' } });
  });

  it('sets security headers', async () => {
    const res = await createApp({ logger, db: null }).request('/healthz');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });
});

describe('SPA serving', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tg-web-'));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log(1)');
  const app = createApp({ logger, db: null, webDistDir: dir });

  it('serves index.html for client-side routes', async () => {
    const res = await app.request('/orders/123');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="root"');
  });

  it('serves hashed assets with immutable caching', async () => {
    const res = await app.request('/assets/app.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('immutable');
  });

  it('keeps JSON 404s for API, MCP and /.well-known paths (no OAuth metadata is served)', async () => {
    for (const p of [
      '/api/unknown',
      '/mcp',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
    ]) {
      const res = await app.request(p);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
    }
  });
});
