// Guards outgoing requests so the proxy/sniffer can't be used to reach the host's
// own network (SSRF): only http(s), only public IPs, redirects re-checked hop by hop.
import dns from 'node:dns/promises';
import net from 'node:net';

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => [ipv4ToInt(base), bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0]);

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return V4_BLOCKS.some(([base, mask]) => ((n & mask) >>> 0) === base);
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === '::' || v === '::1') return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
  }
  return true;
}

export class BlockedError extends Error {
  constructor(msg) {
    super(msg);
    this.status = 403;
  }
}

export async function assertPublicUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new BlockedError('Invalid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BlockedError('Only http(s) URLs are allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new BlockedError('Local addresses are not allowed');
  }
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => {
    throw new BlockedError(`Could not resolve ${host}`);
  });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw new BlockedError('Private network addresses are not allowed');
  }
  return u;
}

// fetch() that follows redirects manually so every hop is validated.
export async function safeFetch(url, init = {}, maxRedirects = 5) {
  let current = url;
  for (let i = 0; i <= maxRedirects; i++) {
    await assertPublicUrl(current);
    const res = await fetch(current, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      res.body?.cancel().catch(() => {});
      current = new URL(res.headers.get('location'), current).href;
      continue;
    }
    Object.defineProperty(res, 'finalUrl', { value: current });
    return res;
  }
  throw new BlockedError('Too many redirects');
}

// True only for requests made on the PC running Watchparty. Traffic through the
// Cloudflare tunnel also arrives from 127.0.0.1, but carries cf-* headers.
export function isHostRequest(remoteAddress, headers = {}) {
  const ip = remoteAddress || '';
  const local = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  const forwarded = headers['cf-connecting-ip'] || headers['cf-ray'] || headers['x-forwarded-for'];
  return local && !forwarded;
}

export function upstreamHeaders(referer, extra = {}) {
  const h = {
    'user-agent': BROWSER_UA,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
    ...extra,
  };
  if (referer) {
    try {
      const r = new URL(referer);
      h.referer = r.href;
      h.origin = r.origin;
    } catch { /* ignore bad referer */ }
  }
  return h;
}
