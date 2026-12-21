/**
 * SSRF guard (Prompt 3, B1.5).
 *
 * Every server-side fetch of a user-controlled URL must pass through
 * `assertPublicUrl()` before the request is made. The endpoint URL of an
 * outgoing webhook is business-user-controlled, so without this check a
 * compromised or malicious business account could make the server fetch
 * internal addresses (cloud metadata 169.254.169.254, localhost services,
 * RFC 1918 hosts reachable from the VPC).
 *
 * What it does:
 *  - rejects non-http(s) schemes (no file:, gopher:, ftp:, etc.)
 *  - resolves the hostname with the OS resolver (ALL records) and rejects
 *    when ANY resolved IP falls in a private/loopback/link-local/reserved
 *    range — a multi-record host must not smuggle a private address past
 *    a single-record check (S3, 2026-12-21 architect audit)
 *  - IPv6 literals are parsed properly (URL hostnames keep their [ ]
 *    brackets, which the old textual prefix check never matched)
 *  - callers should ALSO fetch with `redirect: 'manual'` and re-validate
 *    any 3xx Location before following (redirects are resolved by the
 *    receiver's HTTP client, which would bypass this check otherwise)
 *
 * TOCTOU note (DNS rebinding): the IP is validated at request time, but a
 * hostile DNS server could return a public IP for the validation lookup and
 * a private IP for the fetch's own lookup (short TTL). Node's fetch does not
 * expose connection dialing, so the validated IP cannot be pinned without
 * breaking TLS SNI/certificate validation (the cert is issued for the
 * hostname, not the IP). Mitigations in place: validation happens
 * immediately before the fetch (same tick, no caching of the lookup), and
 * webhook endpoints are authenticated-business-user-controlled, not
 * anonymous-attacker-controlled, which bounds the realistic threat. If a
 * future runtime allows IP pinning with SNI override, switch to it.
 *
 * Pure except for the DNS lookup; runs under plain node:test with the
 * loopback allowlist flag enabled for tests.
 */

import { lookup } from 'node:dns/promises';

/**
 * Mutable test hooks. ESM namespace objects are frozen, so tests cannot
 * reassign an exported `let` - they mutate these properties instead.
 * `allowLoopback`: set true in tests to allow 127.0.0.0/8 + ::1. Never true
 * in prod. `lookup`: inject a fake DNS resolver in tests.
 */
export type SsrfLookupResult = { address: string } | Array<{ address: string }>;

export const ssrfHooks: {
  allowLoopback: boolean;
  lookup: (hostname: string) => Promise<SsrfLookupResult>;
} = {
  allowLoopback: false,
  // all:true + verbatim: every A/AAAA record must be public (S3). Test
  // stubs may still return a single { address } — normalized below.
  lookup: async (hostname: string) => lookup(hostname, { all: true, verbatim: true }),
};

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8) + v;
  }
  return n >>> 0;
}

function inCidr(ipInt: number, cidr: string): boolean {
  const [base, bitsStr] = cidr.split('/');
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return false;
  const bits = Number(bitsStr);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/** IPv4 ranges that must never be fetched server-side. */
const BLOCKED_V4_CIDRS = [
  '10.0.0.0/8', // RFC 1918
  '172.16.0.0/12', // RFC 1918
  '192.168.0.0/16', // RFC 1918
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local incl. cloud metadata 169.254.169.254
  '192.0.2.0/24', // TEST-NET-1 (documentation)
  '198.51.100.0/24', // TEST-NET-2
  '203.0.113.0/24', // TEST-NET-3
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved (incl. 255.255.255.255 broadcast)
  '0.0.0.0/8', // "this network"
  '100.64.0.0/10', // CGNAT shared address space (RFC 6598) — S3
  '192.0.0.0/24', // IETF protocol assignments (RFC 6890)
  '198.18.0.0/15', // benchmarking (RFC 2544)
];

/**
 * Parse an IPv6 address into its 8 16-bit groups, or null when invalid.
 * Handles `::` compression and an embedded dotted-quad tail
 * (`::ffff:127.0.0.1`). Zone ids (`fe80::1%en0`) are rejected (null):
 * a zoned address names a local interface by definition.
 */
function parseIpv6(ip: string): number[] | null {
  let addr = ip.trim().toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  if (!addr.includes(':') || addr.includes('%')) return null;
  // Embedded IPv4 tail -> two hex groups.
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const groups: number[] = [];
    for (const part of side.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };
  if (halves.length === 1) {
    const groups = parseSide(halves[0]);
    return groups !== null && groups.length === 8 ? groups : null;
  }
  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (left === null || right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null; // '::' must compress at least one group
  return [...left, ...Array(missing).fill(0), ...right];
}

function isBlockedV4Int(v4: number): boolean {
  if (ssrfHooks.allowLoopback && inCidr(v4, '127.0.0.0/8')) return false;
  return BLOCKED_V4_CIDRS.some((c) => inCidr(v4, c));
}

/** True when the 8 IPv6 groups fall in a range that must never be fetched. */
function isBlockedV6Groups(g: number[]): boolean {
  const [a, b, c, d, e, f, hi, lo] = g;
  const embeddedV4 = ((hi << 16) | lo) >>> 0;
  // :: unspecified, ::1 loopback
  if (g.every((x) => x === 0)) return true;
  if (g.slice(0, 7).every((x) => x === 0) && lo === 1) {
    return !ssrfHooks.allowLoopback;
  }
  // ::ffff:0:0/96 IPv4-mapped (dotted or hex tail, e.g. ::ffff:7f00:1):
  // the embedded IPv4 decides.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) {
    return isBlockedV4Int(embeddedV4);
  }
  // 64:ff9b::/96 NAT64 well-known + 64:ff9b:1::/48 local-use NAT64:
  // both embed an IPv4 target — block outright (no legit webhook/push
  // endpoint is a NAT64 literal).
  if (a === 0x0064 && b === 0xff9b) return true;
  // 2002::/16 6to4 embeds an IPv4 in groups 2-3.
  if (a === 0x2002) return isBlockedV4Int(((b << 16) | c) >>> 0);
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((a & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true; // 100::/64 discard
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if (a === 0x2001 && (b & 0xfff0) === 0x0020) return true; // 2001:20::/28 ORCHIDv2
  if (a === 0x2001 && b === 0x0002) return true; // 2001:2::/48 benchmarking
  if (a === 0x2001 && b === 0x0000) return true; // 2001::/32 Teredo (embeds IPv4)
  if (a === 0x5f00) return true; // 5f00::/16 SRv6 SIDs (RFC 9603, non-global)
  return false;
}

/**
 * True when `ip` must never be fetched server-side. Accepts bracketed
 * IPv6 (`[::1]`, as `new URL().hostname` returns it — S3). Fail-closed:
 * anything that is not a parseable public IP is blocked.
 */
export function isBlockedIp(rawIp: string): boolean {
  let ip = rawIp.trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const v4 = ipv4ToInt(ip);
  if (v4 !== null) return isBlockedV4Int(v4);
  const groups = parseIpv6(ip);
  if (groups === null) return true; // fail closed on unparseable input
  return isBlockedV6Groups(groups);
}

/**
 * Validate a user-controlled URL for server-side fetching. Resolves the
 * hostname and rejects private/internal targets. Throws SsrfError on any
 * problem; returns the normalized URL string when safe.
 */
export async function assertPublicUrl(
  rawUrl: string,
  opts: { httpsOnly?: boolean } = {}
): Promise<string> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError('URL is not parseable.');
  }
  if (opts.httpsOnly) {
    if (url.protocol !== 'https:') {
      throw new SsrfError(`URL scheme "${url.protocol}" is not allowed.`);
    }
  } else if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfError(`URL scheme "${url.protocol}" is not allowed.`);
  }
  if (!url.hostname) throw new SsrfError('URL has no hostname.');
  // S3: URL hostnames keep IPv6 brackets ('[::1]'); strip before checks.
  const hostname =
    url.hostname.startsWith('[') && url.hostname.endsWith(']')
      ? url.hostname.slice(1, -1)
      : url.hostname;
  const lowerHost = hostname.toLowerCase().replace(/\.$/, '');
  if (!ssrfHooks.allowLoopback && (lowerHost === 'localhost' || lowerHost.endsWith('.localhost'))) {
    throw new SsrfError('URL resolves to a blocked (private/internal) address.');
  }
  // Literal IP in the URL: check directly without DNS.
  if (ipv4ToInt(hostname) !== null || hostname.includes(':')) {
    if (isBlockedIp(hostname)) {
      throw new SsrfError('URL resolves to a blocked (private/internal) address.');
    }
    return url.toString();
  }
  let addresses: string[];
  try {
    const resolved = await ssrfHooks.lookup(hostname);
    addresses = (Array.isArray(resolved) ? resolved : [resolved]).map((r) => r.address);
  } catch {
    throw new SsrfError('Hostname could not be resolved.');
  }
  // S3: EVERY resolved address must be public — one private record in a
  // multi-record answer is enough for the fetch to land internally.
  if (addresses.length === 0 || addresses.some((address) => isBlockedIp(address))) {
    throw new SsrfError('URL resolves to a blocked (private/internal) address.');
  }
  return url.toString();
}

/**
 * Validate a redirect target during manual-redirect handling: same rules as
 * assertPublicUrl, but returns false instead of throwing so the caller can
 * fail the delivery with a clean error.
 */
export async function isSafeRedirectTarget(location: string): Promise<boolean> {
  try {
    await assertPublicUrl(location);
    return true;
  } catch {
    return false;
  }
}
