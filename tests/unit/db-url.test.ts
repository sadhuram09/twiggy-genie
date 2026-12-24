import { describe, expect, it } from 'vitest';

import { normalizeDatabaseUrl } from '../../src/server/db/client.js';

describe('normalizeDatabaseUrl', () => {
  it('drops libpq-only channel_binding and keeps sslmode (hosted Postgres URLs)', () => {
    const out = normalizeDatabaseUrl(
      'postgresql://u:p@ep-x.aws.neon.tech/db?sslmode=require&channel_binding=require',
    );
    const url = new URL(out);
    expect(url.searchParams.get('sslmode')).toBe('require');
    expect(url.searchParams.has('channel_binding')).toBe(false);
    expect(url.username).toBe('u');
    expect(url.password).toBe('p');
    expect(url.pathname).toBe('/db');
  });

  it('leaves other URLs untouched', () => {
    const plain = 'postgres://tg@127.0.0.1:5432/twiggy?sslmode=disable';
    expect(normalizeDatabaseUrl(plain)).toBe(plain);
    expect(normalizeDatabaseUrl('not a url')).toBe('not a url');
  });
});
