// Finds playable media for a pasted link: YouTube/Vimeo (their own players), direct media
// URLs, video tags, og:video meta, URLs buried in page scripts/JSON, embedded iframes, and
// as a last resort a headless-browser network capture (see browser.js).
import { safeFetch, upstreamHeaders, BlockedError } from './netguard.js';
import { deepSniff, findBrowser } from './browser.js';
import { proxify } from './proxy.js';
import { typeFromUrl, decodeText, URL_IN_TEXT_RE, findSubtitleUrls, isThumbVtt, subtitleEntry, dropSegmentVtts } from './media.js';
import { embedFromUrl, isEmbedKind, siteName, pageUrl, oembedUrl } from '../public/js/sites.js';

export { typeFromUrl, embedFromUrl };

const MAX_PAGE = 5 * 1024 * 1024;

export function youtubeId(url) {
  const e = embedFromUrl(url);
  return e?.site === 'youtube' ? e.id : null;
}

// A video on a site with its own player (YouTube, Vimeo): everyone plays it in that player.
export function embedCandidate(e, how, embedded = false) {
  const name = siteName(e.site);
  return {
    type: e.site, videoId: e.id, hash: e.hash, url: pageUrl(e),
    label: `${embedded ? 'Embedded ' : ''}${name} video`, how, host: new URL(pageUrl(e)).hostname.replace(/^www\./, ''),
  };
}

// The video's title from the site's oEmbed endpoint (best effort, quick).
async function embedTitle(e) {
  try {
    const res = await safeFetch(oembedUrl(e), { headers: upstreamHeaders('', { accept: 'application/json' }), signal: AbortSignal.timeout(4000) });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      return null;
    }
    const j = JSON.parse(await readText(res, 256 * 1024));
    return typeof j.title === 'string' && j.title.trim() ? j.title.trim().slice(0, 200) : null;
  } catch {
    return null;
  }
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[2] ?? m[3] ?? m[4]) : null;
}

function abs(u, base) {
  try {
    const r = new URL(decodeText(u.trim()), base);
    return r.protocol === 'http:' || r.protocol === 'https:' ? r.href : null;
  } catch {
    return null;
  }
}

export function extractFromHtml(html, baseUrl) {
  const media = new Map(); // url -> source hint
  const iframes = [];
  const embeds = new Map(); // `${site}:${id}` -> {site, id, hash?}
  const subs = new Map(); // url -> {label, lang}
  const addEmbed = (e) => { if (!embeds.has(`${e.site}:${e.id}`)) embeds.set(`${e.site}:${e.id}`, e); };
  const add = (u, how) => {
    const a = u && abs(u, baseUrl);
    if (!a) return;
    const e = embedFromUrl(a);
    if (e) return addEmbed(e);
    if (!media.has(a)) media.set(a, how);
  };
  const addSub = (u, label = '', lang = '') => {
    const a = u && abs(u, baseUrl);
    if (!a || isThumbVtt(a)) return;
    const old = subs.get(a);
    if (!old || (!old.label && label)) subs.set(a, { label: decodeText(String(label)).trim(), lang });
  };

  // <base href> changes how relative URLs resolve.
  const baseTag = html.match(/<base\b[^>]*>/i);
  if (baseTag) {
    const href = attr(baseTag[0], 'href');
    if (href) baseUrl = abs(href, baseUrl) || baseUrl;
  }

  for (const m of html.matchAll(/<(video|source|audio)\b[^>]*>/gi)) {
    for (const a of ['src', 'data-src', 'data-video-src', 'data-hls', 'data-url']) {
      const v = attr(m[0], a);
      if (v && !v.startsWith('blob:')) add(v, `<${m[1].toLowerCase()}> tag`);
    }
  }
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const key = (attr(m[0], 'property') || attr(m[0], 'name') || attr(m[0], 'itemprop') || '').toLowerCase();
    if (/^(og:video(:url|:secure_url)?|twitter:player:stream|contenturl)$/.test(key)) {
      const v = attr(m[0], 'content');
      if (v && (typeFromUrl(v) || embedFromUrl(v))) add(v, 'page metadata');
    }
  }
  for (const m of html.matchAll(/<iframe\b[^>]*>/gi)) {
    const src = attr(m[0], 'src') || attr(m[0], 'data-src') || attr(m[0], 'data-lazy-src');
    const a = src && abs(src, baseUrl);
    if (!a) continue;
    const e = embedFromUrl(a);
    if (e) addEmbed(e);
    else iframes.push(a);
  }

  // <track kind="subtitles|captions" src srclang label>
  for (const m of html.matchAll(/<track\b[^>]*>/gi)) {
    const kind = (attr(m[0], 'kind') || 'subtitles').toLowerCase();
    const src = attr(m[0], 'src') || attr(m[0], 'data-src');
    if (src && (kind === 'subtitles' || kind === 'captions')) addSub(src, attr(m[0], 'label') || '', attr(m[0], 'srclang') || '');
  }

  const text = decodeText(html);
  for (const m of text.matchAll(URL_IN_TEXT_RE)) add(m[0], 'page script');
  // Player configs: file: "...", src: "...", "hls": "...", contentUrl
  for (const m of text.matchAll(/["']?(?:file|src|source|hls|hlsUrl|dash|mp4|url|contentUrl|videoUrl|stream_url|streamUrl)["']?\s*[:=]\s*["']([^"']+\.(?:m3u8|mpd|mp4|webm|m4v)(?:\?[^"']*)?)["']/gi)) {
    add(m[1], 'player config');
  }
  // Player subtitle configs (JW Player, Plyr, video.js…): {file|src: "…vtt", label: "English"}
  for (const m of text.matchAll(/\{[^{}]{0,400}?["']?(?:file|src|url)["']?\s*:\s*["']([^"']+\.(?:vtt|srt|ass|webvtt)(?:\?[^"']*)?)["'][^{}]{0,400}?\}/gi)) {
    const label = m[0].match(/["']?(?:label|name|title|language)["']?\s*:\s*["']([^"']{1,60})["']/i)?.[1] || '';
    const lang = m[0].match(/["']?(?:srclang|lang|language_code|code)["']?\s*:\s*["']([a-zA-Z-]{2,8})["']/i)?.[1] || '';
    addSub(m[1], label, lang);
  }
  // Subtitle files linked or loaded anywhere on the page (download links, data attributes).
  for (const m of text.matchAll(/\b(?:src|href|data-src|data-subtitle|data-track)\s*=\s*["']([^"'<>]+\.(?:vtt|srt|ass|ssa)(?:\?[^"'<>]*)?)["']/gi)) addSub(m[1]);
  for (const u of findSubtitleUrls(html)) addSub(u);
  return { media, iframes: [...new Set(iframes)], embeds: [...embeds.values()], subs };
}

// The page's subtitles as a list for the client, with labels and language guesses.
function subtitleList(subs, referer) {
  const keep = new Set(dropSegmentVtts([...subs.keys()]));
  return [...subs].filter(([url]) => keep.has(url)).slice(0, 30).map(([url, s]) => subtitleEntry(url, s.referer || referer, s.label, s.lang));
}

async function readText(res, limit = MAX_PAGE) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

async function fetchPage(url, referer) {
  const res = await safeFetch(url, {
    headers: upstreamHeaders(referer, { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }),
    signal: AbortSignal.timeout(12000),
  });
  return res;
}

// Reads an HLS playlist to list its quality variants and confirm it's reachable.
export async function inspectHls(url, referer) {
  try {
    const res = await safeFetch(url, { headers: upstreamHeaders(referer), signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { ok: false, status: res.status };
    const text = await readText(res, 1024 * 1024);
    if (!text.trimStart().startsWith('#EXTM3U')) return { ok: false };
    const qualities = [...text.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((m) => Number(m[1]));
    const isMaster = /#EXT-X-STREAM-INF/.test(text);
    const duration = isMaster ? null : [...text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((s, m) => s + Number(m[1]), 0);
    const live = !isMaster && !/#EXT-X-ENDLIST/.test(text);
    const encrypted = /#EXT-X-KEY:METHOD=(SAMPLE-AES|SAMPLE-AES-CTR)|KEYFORMAT="(com\.apple\.streamingkeydelivery|urn:uuid)/i.test(text);
    return { ok: true, qualities: [...new Set(qualities)].sort((a, b) => b - a), duration, live, encrypted };
  } catch {
    return { ok: false };
  }
}

export function makeCandidate(url, referer, how, ct = '') {
  const type = typeFromUrl(url, ct) || 'file';
  let label;
  try {
    const u = new URL(url);
    label = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
  } catch {
    label = url;
  }
  return { url, referer, type, how, label, host: new URL(url).hostname };
}

export async function resolveLink(rawUrl, { deep = true } = {}) {
  const input = String(rawUrl || '').trim();
  const url = /^https?:\/\//i.test(input) ? input : `https://${input}`;
  const out = { candidates: [], deepScanned: false, browserAvailable: Boolean(findBrowser()) };

  // YouTube / Vimeo: no scan needed, everyone uses the site's own player.
  const embed = embedFromUrl(url);
  if (embed) {
    const c = embedCandidate(embed, `${siteName(embed.site)} link`);
    const title = await embedTitle(embed);
    if (title) out.pageTitle = c.label = title;
    out.candidates.push(c);
    return out;
  }

  const found = [];
  const subs = new Map(); // subtitle url -> {label, lang, referer}
  if (typeFromUrl(url)) {
    found.push(makeCandidate(url, '', 'direct link'));
  } else {
    // A failed plain fetch (bot wall, TLS quirk, timeout) shouldn't stop the browser-based scan.
    let res = null;
    try {
      res = await fetchPage(url, '');
    } catch (e) {
      if (e instanceof BlockedError || !out.browserAvailable) throw e;
      out.pageError = e.message;
    }
    const ct = res?.headers.get('content-type') || '';
    const t = res && typeFromUrl(res.finalUrl, ct);
    if (t && !/text\/html/.test(ct)) {
      res.body?.cancel().catch(() => {});
      found.push(makeCandidate(res.finalUrl, '', 'direct link', ct));
    } else {
      const pageUrl = res?.finalUrl || url;
      if (res) await scanStatic(res, out, found, subs);
      // deep === 'force' always runs the browser scan: one junk hit (an ad mp4, a trailer)
      // in the HTML mustn't hide the real stream that only the player requests.
      const nothing = !found.length && !out.candidates.length;
      if (deep && out.browserAvailable && (deep === 'force' || nothing)) {
        out.deepScanned = true;
        const sniff = await deepSniff(pageUrl).catch((e) => ({ found: [], error: e.message }));
        if (sniff.error) out.deepError = sniff.error;
        for (const f of sniff.found) {
          if (f.kind === 'subtitle') {
            if (!subs.has(f.url)) subs.set(f.url, { label: f.label || '', lang: f.lang || '', referer: f.referer });
            continue;
          }
          const e = embedFromUrl(f.url);
          if (e) {
            if (!out.candidates.some((c) => c.type === e.site && c.videoId === e.id)) out.candidates.push(embedCandidate(e, 'embedded player (deep scan)', true));
            continue;
          }
          found.push(makeCandidate(f.url, f.referer, `${f.how || 'captured from network'} (deep scan)`, f.contentType));
        }
      }
      out.subtitles = subtitleList(subs, pageUrl);
    }
  }

  // De-dupe, check HLS playlists, sort: HLS masters first, then DASH, then files.
  out.candidates.push(...await rankCandidates(found));
  return out;
}

// Ranks candidates: reachable HLS masters with qualities first, then HLS, DASH, files.
export async function rankCandidates(found) {
  const seen = new Set();
  const unique = found.filter((c) => (seen.has(c.url) ? false : seen.add(c.url)));
  await Promise.all(unique.slice(0, 16).map(async (c) => {
    if (c.type === 'hls' && !c.info) Object.assign(c, { info: await inspectHls(c.url, c.referer) });
  }));
  const rank = (c) => (c.type === 'hls' ? (c.info?.ok === false ? 5 : c.info?.qualities?.length ? 0 : 1) : c.type === 'dash' ? 2 : 3);
  return unique.sort((a, b) => rank(a) - rank(b));
}

// Page HTML + one level of iframes, without a browser.
async function scanStatic(res, out, found, subs) {
  const html = await readText(res);
  const title = html.match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1];
  if (title) out.pageTitle = decodeText(title).replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
  const page = extractFromHtml(html, res.finalUrl);
  const addSubs = (map, referer) => {
    for (const [u, s] of map) if (!subs.has(u)) subs.set(u, { ...s, referer });
  };
  addSubs(page.subs, res.finalUrl);
  const addEmbeds = (list) => {
    for (const e of list) {
      if (!out.candidates.some((c) => c.type === e.site && c.videoId === e.id)) out.candidates.push(embedCandidate(e, 'embedded player', true));
    }
  };
  addEmbeds(page.embeds);
  for (const [m, how] of page.media) found.push(makeCandidate(m, res.finalUrl, how));
  // One level into embedded players (most streaming sites wrap the video in an iframe).
  await Promise.all(page.iframes.slice(0, 6).map(async (frameUrl) => {
    try {
      const fr = await fetchPage(frameUrl, res.finalUrl);
      if (!/html/.test(fr.headers.get('content-type') || 'text/html')) return fr.body?.cancel().catch(() => {});
      const inner = extractFromHtml(await readText(fr), fr.finalUrl);
      addEmbeds(inner.embeds);
      addSubs(inner.subs, fr.finalUrl);
      for (const [m, how] of inner.media) found.push(makeCandidate(m, fr.finalUrl, `${how} (embedded player)`));
    } catch { /* skip unreachable frames */ }
  }));
}

// Turns a chosen candidate into what the room broadcasts to players. extras carries the
// page's subtitles, which come from the client and are rebuilt here.
export function toPlayableSource(c, extras = {}) {
  let src;
  if (isEmbedKind(c.type)) {
    // Rebuild from the site's own link format so only well-formed ids get through.
    const e = embedFromUrl(pageUrl({ site: c.type, id: String(c.videoId), hash: c.hash ? String(c.hash) : undefined }));
    if (!e || e.site !== c.type || e.id !== String(c.videoId)) throw new Error('Invalid video link');
    src = { kind: e.site, videoId: e.id, hash: e.hash, title: c.title || `${siteName(e.site)} video`, url: pageUrl(e), page: httpUrl(c.page) || '' };
  } else {
    const original = new URL(c.url).href;
    if (!/^https?:$/.test(new URL(original).protocol)) throw new Error('Invalid video link');
    src = {
      kind: 'stream',
      type: c.type === 'hls' || c.type === 'dash' ? c.type : 'file',
      url: original,
      referer: String(c.referer || '').slice(0, 2000),
      playUrl: proxify(original, c.referer || ''),
      title: c.title || c.label || new URL(original).hostname,
      page: httpUrl(c.page) || '',
    };
  }
  const subtitles = cleanSubtitles(extras.subtitles);
  if (subtitles.length) src.subtitles = subtitles;
  return src;
}

function httpUrl(u) {
  try {
    const x = new URL(String(u || ''));
    return (x.protocol === 'http:' || x.protocol === 'https:') && x.href.length <= 2000 ? x.href : null;
  } catch {
    return null;
  }
}

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

// Subtitle files the site offers. Everyone loads them through the host (playUrl), since
// subtitle servers rarely allow other sites to read them.
export function cleanSubtitles(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const s of list.slice(0, 60)) {
    const url = httpUrl(s?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const referer = httpUrl(s.referer) || '';
    out.push({ url, referer, label: clip(s.label, 60) || `Subtitles ${out.length + 1}`, lang: clip(s.lang, 12).toLowerCase(), playUrl: proxify(url, referer) });
    if (out.length >= 30) break;
  }
  return out;
}
