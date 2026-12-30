// "Deep sniff": opens a page in the Chrome/Edge that is already installed on this PC
// (headless, muted), tries to start the player and records every media request the
// page makes — the same thing the CatCatch extension does inside your own browser.
// instrumentPage() is shared with the visible capture window (capture.js).
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { isPrivateIp } from './netguard.js';
import { bodyKind, findMediaUrls, findSubtitleUrls, isThumbVtt, subShape, SUB_EXT_RE, SUB_CT_RE } from './media.js';

const MEDIA_URL = /\.(m3u8|mpd|mp4|webm|m4v|mov|flv|mkv)(\?|#|$)/i;
const MEDIA_HINT = /\.m3u8|\.mpd\b|[?&](format|type|ext)=(m3u8|hls|dash|mpd)\b/i;
const MEDIA_CT = /mpegurl|dash\+xml|^video\/(?!mp2t)/i;
const SEGMENT_URL = /\.(ts|m4s|aac|cmfv|cmfa)(\?|$)/i;
const SNIFF_CT = /json|text|javascript|octet-stream|xml|mpegurl|binary/i;
const SNIFF_TYPES = new Set(['xhr', 'fetch', 'other', 'script']);
const MAX_BODY = 2_000_000;

function candidatesPaths() {
  const env = process.env;
  const list = [env.CHROME_PATH];
  if (process.platform === 'win32') {
    const roots = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const r of roots) {
      list.push(
        path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    list.push(
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
      '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium',
    );
  }
  return list.filter(Boolean);
}

let executablePath;
export function findBrowser() {
  if (executablePath === undefined) {
    executablePath = candidatesPaths().find((p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    }) || null;
  }
  return executablePath;
}

let puppeteer;
export async function loadPuppeteer() {
  if (!puppeteer) puppeteer = (await import('puppeteer-core')).default;
  return puppeteer;
}

// Flags that stop sites from noticing the browser is automated.
export const STEALTH_LAUNCH = {
  ignoreDefaultArgs: ['--enable-automation'],
  args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'],
};

let browserPromise = null;
let idleTimer = null;
let active = 0;
const waiters = [];

async function getBrowser() {
  const pptr = await loadPuppeteer();
  if (!browserPromise) {
    browserPromise = pptr
      .launch({
        executablePath: findBrowser(),
        headless: true,
        ignoreDefaultArgs: STEALTH_LAUNCH.ignoreDefaultArgs,
        args: [...STEALTH_LAUNCH.args, '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--disable-gpu'],
      })
      .then(async (b) => {
        b.on('disconnected', () => { browserPromise = null; });
        b.wpIdentity = realIdentity(await b.version());
        return b;
      })
      .catch((e) => {
        browserPromise = null;
        throw e;
      });
  }
  return browserPromise;
}

// A normal (non-headless) user agent + client hints matching the installed browser version,
// so pages don't see "HeadlessChrome".
function realIdentity(version) {
  const full = (String(version).match(/(\d+(?:\.\d+){1,3})/) || [null, '138.0.0.0'])[1];
  const major = full.split('.')[0];
  const plat = process.platform === 'win32'
    ? { ua: 'Windows NT 10.0; Win64; x64', name: 'Windows', ver: '10.0.0' }
    : process.platform === 'darwin'
      ? { ua: 'Macintosh; Intel Mac OS X 10_15_7', name: 'macOS', ver: '10.15.7' }
      : { ua: 'X11; Linux x86_64', name: 'Linux', ver: '' };
  const brands = [
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
    { brand: 'Not)A;Brand', version: '99' },
  ];
  return {
    userAgent: `Mozilla/5.0 (${plat.ua}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    userAgentMetadata: {
      brands,
      fullVersionList: brands.map((b) => ({ ...b, version: b.version === '99' ? '99.0.0.0' : full })),
      fullVersion: full,
      platform: plat.name,
      platformVersion: plat.ver,
      architecture: 'x86',
      model: '',
      mobile: false,
    },
  };
}

function scheduleClose() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (active === 0 && browserPromise) {
      const b = await browserPromise.catch(() => null);
      browserPromise = null;
      b?.close().catch(() => {});
    }
  }, 5 * 60_000);
  idleTimer.unref();
}

async function acquire() {
  if (active < 2) {
    active++;
    return;
  }
  await new Promise((r) => waiters.push(r));
  active++;
}
function release() {
  active--;
  waiters.shift()?.();
  scheduleClose();
}

const dnsCache = new Map();
export async function hostIsPublic(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (net.isIP(host)) return !isPrivateIp(host);
  if (!dnsCache.has(host)) {
    dnsCache.set(host, dns.lookup(host, { all: true })
      .then((a) => a.length > 0 && !a.some((x) => isPrivateIp(x.address)))
      .catch(() => false));
    if (dnsCache.size > 2000) dnsCache.clear();
  }
  return dnsCache.get(host);
}

// Runs inside every frame before the page's own scripts. Like CatCatch's "deep search":
// stream URLs that only exist after a player decodes/decrypts its config usually pass
// through JSON.parse or atob, so peek at those strings.
const PAGE_HOOKS = () => {
  if (window.__wpHooked) return;
  window.__wpHooked = true;
  try { Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true }); } catch { /* ignore */ }
  const RE = /https?:\/\/[^\s"'<>\\`()]+?\.(?:m3u8|mpd|mp4|vtt|srt)(?:\?[^\s"'<>\\`]*)?/gi;
  const sent = new Set();
  const report = (u) => {
    if (sent.has(u) || sent.size > 300) return;
    sent.add(u);
    try {
      if (typeof window.__wpMedia === 'function') window.__wpMedia(u, location.href);
      else console.debug(`__WPMEDIA__${JSON.stringify([u, location.href])}`);
    } catch { /* ignore */ }
  };
  const scan = (s) => {
    if (typeof s !== 'string' || s.length > 2e6 || !/m3u8|\.mpd|\.mp4|\.vtt|\.srt/i.test(s)) return;
    for (const m of s.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').matchAll(RE)) report(m[0]);
  };
  const jp = JSON.parse;
  JSON.parse = function parse(text, reviver) {
    try { scan(text); } catch { /* ignore */ }
    return jp.call(this, text, reviver);
  };
  const ab = window.atob;
  if (ab) {
    window.atob = function atob(s) {
      const out = ab.call(this, s);
      try { scan(out); } catch { /* ignore */ }
      return out;
    };
  }
};

// Attaches media detection to a page (all its frames and workers). Calls
// onFound({url, referer, contentType, how, kind?}) once per distinct URL; kind is
// 'subtitle' for subtitle files the player loads (.vtt/.srt…).
export async function instrumentPage(page, onFound) {
  const seen = new Set();
  let bodyReads = 0;
  const emit = (url, referer, contentType, how) => {
    if (!/^https?:/i.test(url) || SEGMENT_URL.test(url)) return;
    const key = url.split('#')[0];
    if (seen.has(key)) return;
    seen.add(key);
    onFound({ url: key, referer: referer || page.url(), contentType: contentType || '', how });
  };
  const shapes = new Map();
  const emitSub = (url, referer, how) => {
    if (!/^https?:/i.test(url) || isThumbVtt(url)) return;
    const key = url.split('#')[0];
    if (seen.has(key)) return;
    seen.add(key);
    // Numbered pieces of an HLS subtitle track: a couple get through, then stop.
    const n = (shapes.get(subShape(key)) || 0) + 1;
    shapes.set(subShape(key), n);
    if (n > 2) return;
    onFound({ url: key, referer: referer || page.url(), contentType: '', how, kind: 'subtitle' });
  };
  const sniffBody = (text, url, referer, frameUrl, how) => {
    const kind = bodyKind(text);
    if (kind === 'hls') return emit(url, referer, 'application/vnd.apple.mpegurl', how);
    if (kind === 'dash') return emit(url, referer, 'application/dash+xml', how);
    for (const u of findMediaUrls(text)) emit(u, frameUrl, '', 'found in API response');
    for (const u of findSubtitleUrls(text)) emitSub(u, frameUrl, 'found in API response');
  };
  const byUrl = (url, type) => type !== 'document' && type !== 'stylesheet' && type !== 'script' && type !== 'image'
    && (MEDIA_URL.test(url) || MEDIA_HINT.test(url));
  const isSub = (url, type) => type !== 'document' && type !== 'script' && SUB_EXT_RE.test(url);

  page.on('request', (req) => {
    try {
      const referer = req.headers().referer || req.frame()?.url();
      if (byUrl(req.url(), req.resourceType())) emit(req.url(), referer, '', 'captured from network');
      else if (isSub(req.url(), req.resourceType())) emitSub(req.url(), referer, 'loaded by the player');
    } catch { /* ignore */ }
  });

  page.on('response', async (resp) => {
    try {
      const req = resp.request();
      const url = resp.url();
      const headers = resp.headers();
      const ct = (headers['content-type'] || '').toLowerCase();
      const frameUrl = req.frame()?.url() || page.url();
      const referer = req.headers().referer || frameUrl;
      if (MEDIA_CT.test(ct)) return emit(url, referer, ct, 'captured from network');
      if (SUB_CT_RE.test(ct)) return emitSub(url, referer, 'loaded by the player');
      const type = req.resourceType();
      if (!SNIFF_TYPES.has(type) || (ct && !SNIFF_CT.test(ct))) return;
      const status = resp.status();
      if (status < 200 || status >= 300 || bodyReads > 400) return;
      const len = Number(headers['content-length'] || 0);
      if (len > MAX_BODY || (type === 'script' && (!len || len > 400_000))) return;
      bodyReads++;
      const text = await resp.text().catch(() => '');
      if (text && text.length <= MAX_BODY) sniffBody(text, url, referer, frameUrl, 'disguised playlist');
    } catch { /* ignore */ }
  });

  // Requests made from web workers don't show up as page requests.
  page.on('workercreated', async (worker) => {
    const c = worker.client;
    const pending = new Map();
    try {
      c.on('Network.requestWillBeSent', (e) => {
        if (byUrl(e.request.url, String(e.type || '').toLowerCase())) {
          emit(e.request.url, e.request.headers?.Referer || e.request.headers?.referer || page.url(), '', 'captured in worker');
        }
      });
      c.on('Network.responseReceived', (e) => {
        const ct = String(e.response.mimeType || e.response.headers?.['content-type'] || '').toLowerCase();
        if (MEDIA_CT.test(ct)) return emit(e.response.url, page.url(), ct, 'captured in worker');
        const len = Number(e.response.headers?.['content-length'] || e.response.headers?.['Content-Length'] || 0);
        if (/^(xhr|fetch|other)$/i.test(e.type || '') && (!ct || SNIFF_CT.test(ct)) && len <= MAX_BODY) pending.set(e.requestId, e.response.url);
      });
      c.on('Network.loadingFinished', async (e) => {
        const url = pending.get(e.requestId);
        if (!url) return;
        pending.delete(e.requestId);
        if (bodyReads++ > 400) return;
        const r = await c.send('Network.getResponseBody', { requestId: e.requestId }).catch(() => null);
        if (!r) return;
        const text = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body;
        if (text.length <= MAX_BODY) sniffBody(text, url, page.url(), page.url(), 'disguised playlist (worker)');
      });
      await c.send('Network.enable');
    } catch { /* worker already gone */ }
  });

  const fromHook = (u, frameUrl) => (SUB_EXT_RE.test(String(u))
    ? emitSub(String(u), String(frameUrl || ''), 'found in page script')
    : emit(String(u), String(frameUrl || ''), '', 'found in page script'));
  await page.exposeFunction('__wpMedia', fromHook).catch(() => {});
  page.on('console', (msg) => {
    const t = msg.text();
    if (!t.startsWith('__WPMEDIA__')) return;
    try {
      const [u, f] = JSON.parse(t.slice(11));
      fromHook(u, f);
    } catch { /* ignore */ }
  });
  await page.evaluateOnNewDocument(PAGE_HOOKS).catch(() => {});
}

// Tries to press "play" in the page and all of its frames.
const START_PLAYBACK = () => {
  const sel = [
    '.vjs-big-play-button', '.jw-icon-display', '.jw-display-icon-container', '.plyr__control--overlaid',
    '.ytp-large-play-button', '[class*="play-button"]', '[class*="playButton"]', '[class*="btn-play"]',
    'button[aria-label*="play" i]', '[title*="play" i]', '#play', '.play',
  ];
  for (const s of sel) {
    for (const el of document.querySelectorAll(s)) {
      try { el.click(); } catch { /* ignore */ }
    }
  }
  for (const v of document.querySelectorAll('video')) {
    v.muted = true;
    v.play?.().catch(() => {});
  }
};

// Centre of the biggest video / player / iframe, scrolled into view — where a person would click.
const PLAYER_POINT = () => {
  let best = null;
  let bestArea = 0;
  for (const el of document.querySelectorAll('video, iframe, [class*="player" i], [id*="player" i]')) {
    const r = el.getBoundingClientRect();
    const area = r.width * r.height;
    if (r.width > 200 && r.height > 120 && area > bestArea) {
      best = el;
      bestArea = area;
    }
  }
  if (!best) return null;
  best.scrollIntoView({ block: 'center', inline: 'center' });
  const r = best.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

export async function deepSniff(pageUrl, { timeout = 25000 } = {}) {
  if (!findBrowser()) return { available: false, found: [] };
  await acquire();
  let page;
  let browser;
  const closePopups = async (target) => {
    if (page && target.opener() === page.target()) (await target.page().catch(() => null))?.close().catch(() => {});
  };
  try {
    browser = await getBrowser();
    page = await browser.newPage();
    browser.on('targetcreated', closePopups);
    await page.setUserAgent(browser.wpIdentity);
    await page.setViewport({ width: 1280, height: 720 });
    await page.setRequestInterception(true);

    const found = new Map();
    let mediaFound = 0;
    let firstManifestAt = 0;
    await instrumentPage(page, (f) => {
      if (found.has(f.url)) return;
      found.set(f.url, f);
      if (f.kind !== 'subtitle') mediaFound++;
      if (f.kind !== 'subtitle' && /m3u8|mpd|mpegurl|dash/i.test(f.url + f.contentType) && !firstManifestAt) firstManifestAt = Date.now();
    });

    page.on('request', async (req) => {
      try {
        const u = new URL(req.url());
        if (u.protocol === 'data:' || u.protocol === 'blob:') return req.continue();
        const type = req.resourceType();
        if (type === 'image' || type === 'font' || !(u.protocol === 'http:' || u.protocol === 'https:') || !(await hostIsPublic(u.hostname))) {
          return req.abort();
        }
        return req.continue();
      } catch {
        req.abort().catch(() => {});
      }
    });

    const deadline = Date.now() + timeout;
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    let home = '';
    try { home = new URL(page.url()).hostname; } catch { /* about:blank */ }

    // Poll: click the player like a person would (trusted clicks) and press play in every
    // frame, until a manifest shows up (plus a short grace period).
    for (let round = 0; Date.now() < deadline; round++) {
      if (round < 6 && !firstManifestAt) {
        const pt = await page.mainFrame().evaluate(PLAYER_POINT).catch(() => null);
        if (pt) await page.mouse.click(pt.x, pt.y).catch(() => {});
        // Click-jacking ads sometimes navigate the page away; come back.
        await new Promise((r) => setTimeout(r, 300));
        try {
          if (home && new URL(page.url()).hostname !== home) await page.goBack({ timeout: 5000 }).catch(() => {});
        } catch { /* ignore */ }
      }
      for (const frame of page.frames()) await frame.evaluate(START_PLAYBACK).catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
      if (firstManifestAt && Date.now() - firstManifestAt > 3000) break;
      if (!firstManifestAt && mediaFound && Date.now() > deadline - timeout / 2) break;
    }
    const results = [];
    for (const f of found.values()) {
      try {
        if (await hostIsPublic(new URL(f.url).hostname)) results.push(f);
      } catch { /* bad url */ }
    }
    return { available: true, found: results };
  } finally {
    browser?.off('targetcreated', closePopups);
    page?.close().catch(() => {});
    release();
  }
}
