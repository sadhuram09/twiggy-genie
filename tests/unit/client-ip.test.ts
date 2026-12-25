import { describe, expect, it } from 'vitest';

import {
  classifyAddress,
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

describe('proxyHeaderShape with key selection (startup log, never addresses)', () => {
  it('reports the configured edge header as the key source and its class only', () => {
    const h = headers({
      'cf-connecting-ip': '8.8.8.8',
      'x-forwarded-for': '8.8.8.8, 1.1.1.1, 10.0.0.5',
    });
    const shape = proxyHeaderShape(h, '127.0.0.1', {
      trustProxy: true,
      header: 'cf-connecting-ip',
    });
    expect(shape).toMatchObject({ xff_hops: 3, key_source: 'header', key_class: 'public' });
    expect(JSON.stringify(shape)).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  });
  it('without a header the rightmost hop (the host proxy) is the key', () => {
    const h = headers({ 'x-forwarded-for': '8.8.8.8, 1.1.1.1, 10.0.0.5' });
    expect(proxyHeaderShape(h, '127.0.0.1', { trustProxy: true })).toMatchObject({
      key_source: 'xff-rightmost',
      key_class: 'private',
    });
  });
});
