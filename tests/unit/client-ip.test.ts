import { describe, expect, it } from 'vitest';

import {
  classifyAddress,
  clientIpReport,
  pickClientIp,
  proxyHeaderShape,
} from '../../src/server/http/client-ip.js';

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

describe('classifyAddress', () => {
  it.each([
    ['203.0.113.7', 'documentation'],
    ['2001:db8::1', 'documentation'],
    ['10.1.2.3', 'private'],
    ['172.20.0.1', 'private'],
    ['100.64.0.1', 'shared'],
    ['127.0.0.1', 'loopback'],
    ['::ffff:192.168.1.1', 'private'],
    ['fd00::1', 'private'],
    ['8.8.8.8', 'public'],
    ['2606:4700::1', 'public'],
    ['999.1.1.1', 'invalid'],
    ['not-an-ip', 'invalid'],
    [undefined, 'absent'],
  ])('%s is %s', (ip, cls) => expect(classifyAddress(ip)).toBe(cls));
});

describe('clientIpReport (diagnostic, never addresses)', () => {
  it('shows that a spoofed documentation-range value would be selected', () => {
    const h = headers({
      'cf-connecting-ip': '203.0.113.9',
      'x-forwarded-for': '203.0.113.9, 8.8.8.8, 10.0.0.5',
    });
    const r = clientIpReport(h, '10.0.0.9', { trustProxy: true, header: 'cf-connecting-ip' });
    expect(r.selected).toEqual({ source: 'header', class: 'documentation' });
    expect(r.cf_connecting_ip).toMatchObject({ class: 'documentation', equals_xff_first: true });
    expect(r.x_forwarded_for).toEqual({ hops: 3, classes: ['documentation', 'public', 'private'] });
    expect(r.distinct_addresses).toBe(4);
    expect(JSON.stringify(r)).not.toMatch(/\d+\.\d+\.\d+\.\d+|2001:db8/);
  });
  it('reports the rightmost hop as the key without a configured header', () => {
    const h = headers({ 'x-forwarded-for': '8.8.8.8, 10.0.0.5' });
    expect(clientIpReport(h, '10.0.0.9', { trustProxy: true }).selected).toEqual({
      source: 'xff-rightmost',
      class: 'private',
    });
  });
});
