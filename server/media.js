// Shared "is this a video stream?" helpers used by the page scan (sniffer.js) and
// the browser-based capture (browser.js / capture.js).

export const MEDIA_EXT_RE = /\.(m3u8|mpd|mp4|webm|m4v|mov|ogv|mkv|flv)(?:$|\?)/i;
export const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>\\`()]+?\.(?:m3u8|mpd|mp4|webm|m4v|mov|ogv|mkv)(?:\?[^\s"'<>\\`]*)?(?=[\s"'<>\\`),]|$)/gi;

export function typeFromUrl(url, ct = '') {
  ct = ct.toLowerCase();
  if (/mpegurl/.test(ct) || /\.m3u8(\?|$)/i.test(url)) return 'hls';
  if (/dash\+xml/.test(ct) || /\.mpd(\?|$)/i.test(url)) return 'dash';
  if (/^(video|audio)\//.test(ct) || MEDIA_EXT_RE.test(url)) return 'file';
  return null;
}

export function decodeText(s) {
  return s
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x2F;/gi, '/')
    .replace(/&#47;/g, '/');
}

// What a response body really is, regardless of its URL or content-type
// (some sites serve playlists as .txt/.jpg or application/octet-stream).
export function bodyKind(text) {
  const head = String(text).slice(0, 600).replace(/^﻿/, '').trimStart();
  if (head.startsWith('#EXTM3U')) return 'hls';
  if (/^(<\?xml[^>]*>\s*)?<MPD[\s>]/.test(head)) return 'dash';
  return null;
}

// Absolute media URLs mentioned anywhere in a blob of text/JSON/JS.
export function findMediaUrls(text) {
  if (!text || !/m3u8|mpd|mp4|webm|m4v|mov|ogv|mkv/i.test(text)) return [];
  return [...new Set([...decodeText(text).matchAll(URL_IN_TEXT_RE)].map((m) => m[0]))];
}

// ---------- subtitles the site offers ----------

export const SUB_EXT_RE = /\.(vtt|srt|ass|ssa|webvtt)(?:$|\?)/i;
export const SUB_CT_RE = /^text\/vtt|x-subrip|^text\/srt|x-ssa|x-ass/i;
const SUB_URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>\\`()]+?\.(?:vtt|srt|ass|ssa|webvtt)(?:\?[^\s"'<>\\`]*)?(?=[\s"'<>\\`),]|$)/gi;

export function findSubtitleUrls(text) {
  if (!text || !/vtt|srt|\.ass|\.ssa/i.test(text)) return [];
  return [...new Set([...decodeText(text).matchAll(SUB_URL_IN_TEXT_RE)].map((m) => m[0]))];
}

// Thumbnail sprites are WebVTT too ("thumbnails.vtt"); they aren't subtitles.
export const isThumbVtt = (url) => /thumb|sprite|preview|storyboard|seek/i.test(url);

// Same file name apart from numbers: "sub_0001.vtt", "sub_0002.vtt"…
export const subShape = (url) => String(url).split('?')[0].replace(/\d+/g, '#');

// HLS subtitle renditions are cut into numbered .vtt pieces; those play through the
// stream's own subtitle tracks, so drop any file name that repeats with other numbers.
export function dropSegmentVtts(urls) {
  const count = new Map();
  for (const u of urls) count.set(subShape(u), (count.get(subShape(u)) || 0) + 1);
  return urls.filter((u) => count.get(subShape(u)) < 2);
}

const LANGS = {
  en: 'english|eng', es: 'spanish|español|espanol|spa|esp', fr: 'french|français|francais|fre|fra', de: 'german|deutsch|ger|deu',
  it: 'italian|italiano|ita', pt: 'portuguese|português|portugues|por|pt-br|ptbr|brazil', ru: 'russian|русский|rus', ar: 'arabic|العربية|ara',
  hi: 'hindi|हिन्दी|hin', ja: 'japanese|日本語|jpn', ko: 'korean|한국어|kor', zh: 'chinese|中文|chi|zho|chs|cht', tr: 'turkish|türkçe|tur',
  id: 'indonesian|bahasa|ind', vi: 'vietnamese|tiếng việt|vie', th: 'thai|ไทย|tha', pl: 'polish|polski|pol', nl: 'dutch|nederlands|dut|nld',
  sv: 'swedish|svenska|swe', fa: 'persian|farsi|فارسی|per|fas', he: 'hebrew|עברית|heb', ur: 'urdu|اردو|urd', bn: 'bengali|bangla|ben',
  ta: 'tamil|தமிழ்|tam', te: 'telugu|తెలుగు|tel', ml: 'malayalam|mal', mr: 'marathi|mar', ms: 'malay|melayu|may|msa',
};

// A best guess at the language from a label ("English", "Español") or the file name
// ("…_en.vtt", "/eng/…"). Returns a two-letter code or ''.
export function guessLang(url = '', label = '', hint = '') {
  const h = String(hint || '').toLowerCase().split(/[-_]/)[0];
  if (/^[a-z]{2}$/.test(h)) return h;
  const text = `${label} ${url}`.toLowerCase();
  for (const [code, words] of Object.entries(LANGS)) {
    if (new RegExp(`(^|[^a-z\\u00c0-\\uffff])(${words})([^a-z\\u00c0-\\uffff]|$)`, 'i').test(label.toLowerCase())) return code;
  }
  let file = '';
  try {
    file = decodeURIComponent(new URL(url).pathname).toLowerCase();
  } catch { /* not a url */ }
  const m = file.match(/[._/-]([a-z]{2,3})(?:[-_][a-z]{2})?\.(?:vtt|srt|ass|ssa|webvtt)$/) || file.match(/\/([a-z]{2,3})\/[^/]+$/);
  if (m) {
    const code = m[1];
    if (LANGS[code]) return code;
    for (const [c, words] of Object.entries(LANGS)) if (words.split('|').includes(code)) return c;
  }
  for (const [code, words] of Object.entries(LANGS)) {
    if (new RegExp(`(^|[^a-z])(${words.split('|').filter((w) => w.length > 3).join('|') || '$^'})([^a-z]|$)`).test(text)) return code;
  }
  return '';
}

const LANG_NAMES = { en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', ru: 'Russian', ar: 'Arabic', hi: 'Hindi', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', tr: 'Turkish', id: 'Indonesian', vi: 'Vietnamese', th: 'Thai', pl: 'Polish', nl: 'Dutch', sv: 'Swedish', fa: 'Persian', he: 'Hebrew', ur: 'Urdu', bn: 'Bengali', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', mr: 'Marathi', ms: 'Malay' };

export const langName = (code) => LANG_NAMES[code] || '';

// {url, referer, label, lang} for one subtitle file, with a readable label.
export function subtitleEntry(url, referer, label = '', lang = '') {
  const code = guessLang(url, label, lang);
  let name = String(label || '').trim();
  if (!name) name = LANG_NAMES[code] || '';
  if (!name) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '').slice(0, 60);
    } catch { /* ignore */ }
  }
  return { url, referer: referer || '', label: name.slice(0, 60), lang: code };
}
