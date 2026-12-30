// Streaming media proxy. Every member's player fetches the stream through this
// server: manifests are rewritten so all segment/key/sub-playlist URLs come back
// here, and segments are cached + de-duplicated so the source site is hit once
// per segment no matter how many people are watching.
import { Readable } from 'node:stream';
import { safeFetch, upstreamHeaders } from './netguard.js';

const SEGMENT_EXT = /\.(ts|m4s|m4v|m4a|m4f|aac|ac3|ec3|mp3|cmfv|cmfa|fmp4|m2ts|key|vtt|webvtt|srt|jpe?g|png|gif|html?|txt|js|css|image|bin)$/i;
const MANIFEST_EXT = /\.(m3u8?|mpd)$/i;
const MAX_CACHED_ITEM = 16 * 1024 * 1024;
const CACHE_LIMIT = 512 * 1024 * 1024;
const CACHE_TTL = 30 * 60 * 1000;

export const stats = { upstream: 0, cacheHits: 0, shared: 0, bytesCached: 0 };

// ---------- URL helpers ----------

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url').toString('utf8');

export function proxify(absUrl, referer) {
  const u = new URL(absUrl);
  const token = b64(JSON.stringify({ o: u.origin, r: referer || '' }));
  return `/p/${token}${u.pathname}${u.search}`;
}

function parseProxyPath(originalUrl) {
  const m = originalUrl.match(/^\/p\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (!m) return null;
  let meta;
  try {
    meta = JSON.parse(unb64(m[1]));
  } catch {
    return null;
  }
  if (!meta || typeof meta.o !== 'string') return null;
  return { target: meta.o + (m[2] || '/'), referer: meta.r || '' };
}

// ---------- LRU segment cache ----------

const cache = new Map(); // key -> {status, headers, body, at}
let cacheBytes = 0;
const inflight = new Map(); // key -> Promise<entry | {tooBig:true}>

function cacheGet(key) {
  const e = cache.get(key);
  if (!e) return null;
  if (Date.now() - e.at > CACHE_TTL) {
    cache.delete(key);
    cacheBytes -= e.body.length;
    return null;
  }
  cache.delete(key); // re-insert to mark most recently used
  cache.set(key, e);
  return e;
}

function cachePut(key, entry) {
  if (entry.body.length > MAX_CACHED_ITEM) return;
  if (cache.has(key)) cacheBytes -= cache.get(key).body.length;
  cache.set(key, entry);
  cacheBytes += entry.body.length;
  for (const [k, v] of cache) {
    if (cacheBytes <= CACHE_LIMIT) break;
    cache.delete(k);
    cacheBytes -= v.body.length;
  }
  stats.bytesCached = cacheBytes;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cache) {
    if (now - v.at > CACHE_TTL) {
      cache.delete(k);
      cacheBytes -= v.body.length;
    }
  }
  stats.bytesCached = cacheBytes;
}, 60_000).unref();

const PASS_HEADERS = ['content-type', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

function pickHeaders(upstream) {
  const out = {};
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) out[h] = v;
  }
  // fetch() transparently decompresses, so the upstream length is only valid if it wasn't encoded.
  const len = upstream.headers.get('content-length');
  if (len && !upstream.headers.get('content-encoding')) out['content-length'] = len;
  return out;
}

async function fetchBuffered(target, referer) {
  stats.upstream++;
  const up = await safeFetch(target, { headers: upstreamHeaders(referer) });
  const len = Number(up.headers.get('content-length') || 0);
  if (len > MAX_CACHED_ITEM) {
    up.body?.cancel().catch(() => {});
    return { tooBig: true };
  }
  const body = Buffer.from(await up.arrayBuffer());
  const headers = pickHeaders(up);
  headers['content-length'] = String(body.length);
  return { status: up.status, headers, body, at: Date.now(), finalUrl: up.finalUrl };
}

// ---------- Manifest rewriting ----------

function looksLikeManifest(text) {
  const head = text.slice(0, 512).trimStart();
  return head.startsWith('#EXTM3U') || /<MPD[\s>]/.test(head.replace(/<\?xml[^>]*>/, '').trimStart().slice(0, 64));
}

export function rewriteM3u8(text, baseUrl, referer) {
  const abs = (uri) => {
    if (/^(data|skd):/i.test(uri)) return uri;
    try {
      return proxify(new URL(uri, baseUrl).href, referer);
    } catch {
      return uri;
    }
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${abs(uri)}"`);
      return abs(t);
    })
    .join('\n');
}

function rewriteMpd(text, baseUrl, referer, redirected) {
  const px = (u) => proxify(u, referer).replace(/&/g, '&amp;');
  let out = text
    .replace(/<BaseURL([^>]*)>\s*(https?:\/\/[^<\s]+)\s*<\/BaseURL>/g, (_, attrs, u) => `<BaseURL${attrs}>${px(u.replace(/&amp;/g, '&'))}</BaseURL>`)
    .replace(/\b(media|initialization|sourceURL)="(https?:\/\/[^"]+)"/g, (_, attr, u) => {
      // SegmentTemplate placeholders like $Number$ must survive; proxify keeps path/query verbatim.
      return `${attr}="${px(u.replace(/&amp;/g, '&'))}"`;
    });
  if (redirected && !/<BaseURL/.test(out)) {
    const dir = new URL('.', baseUrl).href;
    out = out.replace(/(<MPD\b[^>]*>)/, `$1<BaseURL>${px(dir)}</BaseURL>`);
  }
  return out;
}

function sendManifest(res, text, finalUrl, requestedUrl, referer, ct) {
  const isHls = text.trimStart().startsWith('#EXTM3U');
  const body = isHls
    ? rewriteM3u8(text, finalUrl, referer)
    : rewriteMpd(text, finalUrl, referer, finalUrl !== requestedUrl);
  res.set({
    'content-type': isHls ? 'application/vnd.apple.mpegurl' : ct || 'application/dash+xml',
    'cache-control': 'no-cache',
  });
  res.send(body);
}

// ---------- Express handler ----------

export async function proxyHandler(req, res) {
  const parsed = parseProxyPath(req.originalUrl);
  if (!parsed) return res.status(400).send('Bad proxy URL');
  const { target, referer } = parsed;
  const pathname = new URL(target).pathname;
  const range = req.headers.range;

  const ac = new AbortController();
  res.on('close', () => ac.abort());

  try {
    // Segments: serve from cache / share a single in-flight upstream download.
    if (!range && SEGMENT_EXT.test(pathname)) {
      let entry = cacheGet(target);
      if (entry) {
        stats.cacheHits++;
      } else {
        let p = inflight.get(target);
        if (p) stats.shared++;
        else {
          p = fetchBuffered(target, referer).finally(() => inflight.delete(target));
          inflight.set(target, p);
        }
        entry = await p;
        if (!entry.tooBig && entry.status === 200) cachePut(target, entry);
      }
      if (!entry.tooBig) {
        const text = entry.body.length < 2_000_000 ? entry.body.toString('utf8', 0, 600) : '';
        if (text && looksLikeManifest(text)) {
          return sendManifest(res, entry.body.toString('utf8'), entry.finalUrl || target, target, referer, entry.headers['content-type']);
        }
        res.status(entry.status).set(entry.headers).set('cache-control', 'public, max-age=600');
        return res.end(entry.body);
      }
    }

    stats.upstream++;
    const up = await safeFetch(target, {
      headers: upstreamHeaders(referer, range ? { range } : {}),
      signal: ac.signal,
    });
    const ct = (up.headers.get('content-type') || '').toLowerCase();
    const len = Number(up.headers.get('content-length') || 0);
    const isManifestType = /mpegurl|dash\+xml/.test(ct) || MANIFEST_EXT.test(pathname);
    const ambiguous = !range && !/^(video|audio)\//.test(ct) && !SEGMENT_EXT.test(pathname) && len < 2_000_000;

    if (isManifestType || ambiguous) {
      const buf = Buffer.from(await up.arrayBuffer());
      const text = buf.toString('utf8');
      if (up.ok && looksLikeManifest(text)) return sendManifest(res, text, up.finalUrl, target, referer, ct);
      res.status(up.status).set(pickHeaders(up)).set('content-length', String(buf.length));
      return res.end(buf);
    }

    res.status(up.status).set(pickHeaders(up));
    if (!up.body) return res.end();
    Readable.fromWeb(up.body)
      .on('error', () => res.destroy())
      .pipe(res);
  } catch (err) {
    if (ac.signal.aborted) return;
    if (!res.headersSent) res.status(err.status || 502).send(`Proxy error: ${err.message}`);
    else res.destroy();
  }
}
