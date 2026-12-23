import { describe, expect, it } from 'vitest';

import { createLogger, redact, redactString } from '../../src/server/logger.js';

describe('redaction', () => {
  it('redacts sensitive keys at any depth', () => {
    const out = redact({
      headers: { Authorization: 'Bearer abc', cookie: 'sid=1', 'x-request-id': 'r1' },
      nested: [{ password: 'pw', token: 't', safe: 'visible' }],
    });
    expect(out).toEqual({
      headers: { Authorization: '[REDACTED]', cookie: '[REDACTED]', 'x-request-id': 'r1' },
      nested: [{ password: '[REDACTED]', token: '[REDACTED]', safe: 'visible' }],
    });
  });

  it.each([
    ['token tg_AbCdEfGhIjKlMnOpQrSt used', 'tg_AbCdEfGh'],
    ['confirm cnf_AbCdEfGhIjKlMnOpQrStUv now', 'cnf_AbCdEfGh'],
    ['Authorization: Bearer eyJhbGciOi.payload.sig', 'eyJhbGciOi'],
    ['key sk-ant-api03-abcdefghijklmnop', 'abcdefghijklmnop'],
    ['postgres://app:hunter2@db:5432/x', 'hunter2'],
    ['AIzaSyA1234567890abcdefghijklmnop', 'AIzaSyA1234567890'],
  ])('removes secrets from free text: %s', (input, secret) => {
    expect(redactString(input)).not.toContain(secret);
  });

  it('applies redaction to every emitted record and respects the level', () => {
    const lines: string[] = [];
    const logger = createLogger('info', (line) => lines.push(line)).child({ component: 'test' });
    logger.debug('hidden');
    logger.info('login', {
      authorization: 'Bearer secret-value',
      error: new Error('tg_ZZZZZZZZZZZZ'),
    });
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(record).toMatchObject({ level: 'info', msg: 'login', component: 'test' });
    expect(lines[0]).not.toContain('secret-value');
    expect(lines[0]).not.toContain('ZZZZZZZZZZZZ');
  });
});
