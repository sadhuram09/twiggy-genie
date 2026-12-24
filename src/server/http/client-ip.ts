/**
 * Client address used as the rate-limit key.
 *
 * - Without TRUST_PROXY the socket address is used (direct exposure, local runs).
 * - With TRUST_PROXY and CLIENT_IP_HEADER (e.g. `cf-connecting-ip` / `true-client-ip`, set by
 *   the hosting edge and overwritten there), that header wins when it holds one address.
 * - Otherwise the rightmost X-Forwarded-For hop: the address our own proxy appended (anything
 *   to its left can be spoofed by the client).
 */
export interface ClientIpOptions {
  readonly trustProxy: boolean;
  readonly header?: string | null;
}

const PLAUSIBLE_IP = /^[0-9A-Fa-f:.]{2,45}$/;

export function pickClientIp(
  header: (name: string) => string | undefined,
  socketAddress: string | undefined,
  opts: ClientIpOptions,
): string {
  if (opts.trustProxy) {
    if (opts.header) {
      const v = header(opts.header)?.trim();
      if (v && PLAUSIBLE_IP.test(v)) return v;
    }
    const hops = (header('x-forwarded-for') ?? '')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1]!;
  }
  return socketAddress ?? 'unknown';
}

/** Shape of the proxy headers on a request, without any address (deployment diagnostics). */
export function proxyHeaderShape(header: (name: string) => string | undefined) {
  const xff = header('x-forwarded-for');
  return {
    xff_hops: xff ? xff.split(',').filter((h) => h.trim()).length : 0,
    cf_connecting_ip: header('cf-connecting-ip') !== undefined,
    true_client_ip: header('true-client-ip') !== undefined,
    x_real_ip: header('x-real-ip') !== undefined,
  };
}
