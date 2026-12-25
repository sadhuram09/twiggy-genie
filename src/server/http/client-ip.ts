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

type Source = 'header' | 'xff-rightmost' | 'socket';

function xffHops(header: (name: string) => string | undefined): string[] {
  return (header('x-forwarded-for') ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
}

function select(
  header: (name: string) => string | undefined,
  socketAddress: string | undefined,
  opts: ClientIpOptions,
): { key: string; source: Source } {
  if (opts.trustProxy) {
    if (opts.header) {
      const v = header(opts.header)?.trim();
      if (v && PLAUSIBLE_IP.test(v)) return { key: v, source: 'header' };
    }
    const hops = xffHops(header);
    if (hops.length > 0) return { key: hops[hops.length - 1]!, source: 'xff-rightmost' };
  }
  return { key: socketAddress ?? 'unknown', source: 'socket' };
}

export function pickClientIp(
  header: (name: string) => string | undefined,
  socketAddress: string | undefined,
  opts: ClientIpOptions,
): string {
  return select(header, socketAddress, opts).key;
}

export type AddressClass =
  | 'absent'
  | 'invalid'
  | 'documentation'
  | 'loopback'
  | 'private'
  | 'shared'
  | 'link-local'
  | 'public';

/** Coarse class of an address, so proxy behaviour can be reported without the address. */
export function classifyAddress(raw: string | undefined): AddressClass {
  const v = raw?.trim().toLowerCase();
  if (!v) return 'absent';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(mapped ? mapped[1]! : v);
  if (v4) {
    const [a, b, c] = v4.slice(1, 4).map(Number) as [number, number, number];
    if (v4.slice(1).some((o) => Number(o) > 255)) return 'invalid';
    if (
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    )
      return 'documentation';
    if (a === 127) return 'loopback';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
    if (a === 100 && b >= 64 && b <= 127) return 'shared';
    if (a === 169 && b === 254) return 'link-local';
    return 'public';
  }
  if (!/^[0-9a-f:]+$/.test(v) || !v.includes(':')) return 'invalid';
  if (v === '::1') return 'loopback';
  if (v.startsWith('2001:db8:') || v.startsWith('2001:0db8:')) return 'documentation';
  if (/^f[cd]/.test(v)) return 'private';
  if (/^fe[89ab]/.test(v)) return 'link-local';
  return 'public';
}

/**
 * Where the rate-limit key comes from on this request and how the proxy headers relate to
 * each other: classes and equalities only, never an address. Used to check on a real host
 * whether a client-supplied header survives the edge (send a documentation-range value and
 * see whether it comes back as `documentation`).
 */
export function clientIpReport(
  header: (name: string) => string | undefined,
  socketAddress: string | undefined,
  opts: ClientIpOptions,
) {
  const sel = select(header, socketAddress, opts);
  const cf = header('cf-connecting-ip')?.trim();
  const tci = header('true-client-ip')?.trim();
  const hops = xffHops(header);
  const all = [cf, tci, header('x-real-ip')?.trim(), ...hops, socketAddress].filter(Boolean);
  return {
    trust_proxy: opts.trustProxy,
    configured_header: opts.header ?? null,
    selected: { source: sel.source, class: classifyAddress(sel.key) },
    cf_connecting_ip: {
      class: classifyAddress(cf),
      equals_xff_first: cf !== undefined && cf === hops[0],
      equals_xff_last: cf !== undefined && cf === hops.at(-1),
      equals_selected: cf !== undefined && cf === sel.key,
    },
    true_client_ip: { class: classifyAddress(tci), equals_cf: tci !== undefined && tci === cf },
    x_real_ip: { class: classifyAddress(header('x-real-ip')) },
    x_forwarded_for: { hops: hops.length, classes: hops.map(classifyAddress) },
    socket: { class: classifyAddress(socketAddress) },
    distinct_addresses: new Set(all).size,
  };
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
