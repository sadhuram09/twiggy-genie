import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../../src/server/config.js';

describe('loadConfig', () => {
  it('applies safe defaults for local development', () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      NODE_ENV: 'development',
      PORT: 3000,
      HOST: '127.0.0.1',
      LOG_LEVEL: 'info',
    });
    expect(config.DATABASE_URL).toBeUndefined();
  });

  it('defaults PUBLIC_URL to the Render external URL; an explicit value wins', () => {
    const render = 'https://twiggy-genie-x1.onrender.com';
    expect(loadConfig({ RENDER_EXTERNAL_URL: render }).PUBLIC_URL).toBe(render);
    expect(
      loadConfig({ RENDER_EXTERNAL_URL: render, PUBLIC_URL: 'https://example.org' }).PUBLIC_URL,
    ).toBe('https://example.org');
    expect(loadConfig({}).PUBLIC_URL).toBeUndefined();
  });

  it('binds all interfaces in production unless HOST is set', () => {
    expect(loadConfig({ NODE_ENV: 'production' }).HOST).toBe('0.0.0.0');
    expect(loadConfig({ NODE_ENV: 'production', HOST: '127.0.0.1' }).HOST).toBe('127.0.0.1');
  });

  it('treats an empty DATABASE_URL as not configured', () => {
    expect(loadConfig({ DATABASE_URL: '' }).DATABASE_URL).toBeUndefined();
  });

  it('rejects invalid values without echoing secrets', () => {
    const secret = 'mysql://user:topsecret@host/db';
    let error: unknown;
    try {
      loadConfig({ DATABASE_URL: secret, PORT: '70000' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as Error).message;
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('PORT');
    expect(message).not.toContain('topsecret');
  });

  it('accepts postgres URLs', () => {
    const url = 'postgres://app:pw@localhost:5432/twiggy';
    expect(loadConfig({ DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });
});
