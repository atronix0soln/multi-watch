// Live capture window: opens a real, visible Chrome/Edge window on the host PC. The host
// browses to the video, closes ads, presses play — and every stream any tab in that
// window loads is reported to the room as it happens (CatCatch-style, nothing to install).
import os from 'node:os';
import path from 'node:path';
import { findBrowser, loadPuppeteer, instrumentPage, hostIsPublic, STEALTH_LAUNCH } from './browser.js';
import { makeCandidate, rankCandidates, embedFromUrl, embedCandidate } from './sniffer.js';
import { subtitleEntry } from './media.js';

const IDLE_MS = 20 * 60_000;

let session = null; // { browser, url, onFound, onClosed, idle }

export function captureState() {
  return session ? { active: true, url: session.url } : { active: false };
}

function touch() {
  if (!session) return;
  clearTimeout(session.idle);
  session.idle = setTimeout(() => stopCapture(), IDLE_MS);
  session.idle.unref?.();
}

const wired = new WeakSet();

async function wire(page, s) {
  if (wired.has(page)) return;
  wired.add(page);
  await instrumentPage(page, async (f) => {
    if (session !== s) return;
    if (f.kind === 'subtitle') {
      try {
        if (!(await hostIsPublic(new URL(f.url).hostname))) return;
      } catch {
        return;
      }
      if (session === s) s.onFound({ type: 'subtitle', ...subtitleEntry(f.url, f.referer), page: page.url() });
      return;
    }
    // On YouTube/Vimeo, offer the site's own player instead of its raw stream pieces.
    const e = embedFromUrl(f.url) || embedFromUrl(page.url());
    if (e) {
      let title = '';
      try { title = await page.title(); } catch { /* page closed */ }
      if (session === s) s.onFound({ ...embedCandidate(e, 'video page (capture window)'), pageTitle: title, page: page.url() });
      return;
    }
    try {
      if (!(await hostIsPublic(new URL(f.url).hostname))) return;
    } catch {
      return;
    }
    touch();
    const [c] = await rankCandidates([makeCandidate(f.url, f.referer, `${f.how || 'captured from network'} (capture window)`, f.contentType)]);
    let title = '';
    try { title = await page.title(); } catch { /* page closed */ }
    if (session === s) s.onFound({ ...c, pageTitle: title, page: page.url() });
  }).catch(() => {});
}

// Only one capture window at a time; a second start just re-targets the callbacks.
export async function startCapture({ url, onFound, onClosed }) {
  if (!findBrowser()) throw new Error('No Chrome or Edge was found on this PC.');
  if (session) {
    session.onClosed?.();
    Object.assign(session, { onFound, onClosed });
    const page = await session.browser.newPage();
    await wire(page, session);
    if (url) page.goto(url).catch(() => {});
    await page.bringToFront().catch(() => {});
    session.url = url || session.url;
    touch();
    return captureState();
  }
  const pptr = await loadPuppeteer();
  const browser = await pptr.launch({
    executablePath: findBrowser(),
    headless: false,
    defaultViewport: null,
    // Separate profile: the person's everyday Chrome profile is locked while Chrome runs.
    userDataDir: path.join(os.tmpdir(), 'watchparty-capture'),
    // Keep Chrome's normal popup blocker on (puppeteer disables it by default).
    ignoreDefaultArgs: [...STEALTH_LAUNCH.ignoreDefaultArgs, '--disable-popup-blocking'],
    args: [...STEALTH_LAUNCH.args, '--window-size=1280,860', '--autoplay-policy=no-user-gesture-required'],
  });
  const s = { browser, url: url || '', onFound, onClosed, idle: null };
  session = s;
  browser.on('targetcreated', async (t) => {
    if (t.type() !== 'page') return;
    const p = await t.page().catch(() => null);
    if (p && session === s) await wire(p, s);
  });
  browser.on('disconnected', () => {
    if (session !== s) return;
    clearTimeout(s.idle);
    session = null;
    s.onClosed?.();
  });
  const [first] = await browser.pages();
  const page = first || await browser.newPage();
  await wire(page, s);
  page.goto(url || 'about:blank').catch(() => {});
  touch();
  return captureState();
}

export async function stopCapture() {
  const s = session;
  if (!s) return captureState();
  await s.browser.close().catch(() => {});
  return captureState();
}
