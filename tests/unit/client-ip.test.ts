import { describe, expect, it } from 'vitest';

import { pickClientIp, proxyHeaderShape } from '../../src/server/http/client-ip.js';

const headers = (h: Record<string, string>) => (n: string) => h[n];

describe('pickClientIp', () => {
  it('uses the socket address when proxies are not trusted (spoofed headers ignored)', () => {
    const h = headers({ 'x-forwarded-for': '1.1.1.1', 'cf-connecting-ip': '2.2.2.2' });
    expect(pickClientIp(h, '9.9.9.9', { trustProxy: false, header: 'cf-connecting-ip' })).toBe(
      '9.9.9.9',
    );
  });

  it('prefers the configured edge header, then the rightmost forwarded hop', () => {
    const h = headers({ 'x-forwarded-for': 'spoofed, 3.3.3.3', 'cf-connecting-ip': '4.4.4.4' });
    expect(pickClientIp(h, '9.9.9.9', { trustProxy: true, header: 'cf-connecting-ip' })).toBe(
      '4.4.4.4',
    );
    expect(pickClientIp(h, '9.9.9.9', { trustProxy: true })).toBe('3.3.3.3');
  });

  it('ignores an implausible edge header value', () => {
    const h = headers({ 'x-forwarded-for': '3.3.3.3', 'cf-connecting-ip': 'a, b' });
    expect(pickClientIp(h, undefined, { trustProxy: true, header: 'cf-connecting-ip' })).toBe(
      '3.3.3.3',
    );
  });

  it('describes proxy headers without addresses', () => {
    const shape = proxyHeaderShape(
      headers({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2', 'true-client-ip': '1.1.1.1' }),
    );
    expect(shape).toEqual({
      xff_hops: 2,
      cf_connecting_ip: false,
      true_client_ip: true,
      x_real_ip: false,
    });
    expect(JSON.stringify(shape)).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  });
});
