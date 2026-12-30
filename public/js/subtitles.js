// Subtitle loading (SRT/VTT) and an overlay renderer that works for every player
// type — including YouTube, whose iframe we can't inject tracks into.

function toSeconds(ts) {
  const m = ts.trim().replace(',', '.').match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!m) return NaN;
  const [, h = 0, min, s, ms = '0'] = m;
  return Number(h) * 3600 + Number(min) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;
}

function fmt(t) {
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const ms = Math.round((t % 1) * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}.${p(ms, 3)}`;
}

export function parseCues(text) {
  const cues = [];
  const blocks = text.replace(/\r/g, '').replace(/^﻿/, '').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const idx = lines.findIndex((l) => l.includes('-->'));
    if (idx === -1) continue;
    const [a, b] = lines[idx].split('-->');
    const start = toSeconds(a);
    const end = toSeconds(b.trim().split(/\s+/)[0]);
    const body = lines.slice(idx + 1).join('\n').trim();
    if (Number.isFinite(start) && Number.isFinite(end) && body) cues.push({ start, end, text: body });
  }
  return cues.sort((x, y) => x.start - y.start);
}

export function cuesToVtt(cues) {
  return `WEBVTT\n\n${cues.map((c) => `${fmt(c.start)} --> ${fmt(c.end)}\n${c.text}`).join('\n\n')}\n`;
}

// ASS/SSA (anime fansubs): the Dialogue lines, with styling codes dropped.
function parseAss(text) {
  const cues = [];
  let fields = null;
  for (const line of text.replace(/\r/g, '').split('\n')) {
    if (/^Format:/i.test(line) && !fields) {
      const f = line.slice(7).split(',').map((s) => s.trim().toLowerCase());
      if (f.includes('text')) fields = f;
      continue;
    }
    if (!/^Dialogue:/i.test(line)) continue;
    const f = fields || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
    const parts = line.slice(9).split(',');
    const textAt = f.indexOf('text');
    const get = (k) => (parts[f.indexOf(k)] || '').trim();
    const start = toSeconds(get('start'));
    const end = toSeconds(get('end'));
    const body = parts.slice(textAt).join(',').replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ').trim();
    if (Number.isFinite(start) && Number.isFinite(end) && body) cues.push({ start, end, text: body });
  }
  return cues.sort((x, y) => x.start - y.start);
}

// SRT, WebVTT or ASS/SSA text → cues.
export function parseSubtitleText(text) {
  return /^\s*\[Script Info\]|^Dialogue:/im.test(text.slice(0, 5000)) ? parseAss(text) : parseCues(text);
}

// Subtitle files come in all encodings; many SRTs are Windows-1252. Fall back to it if
// UTF-8 produced replacement characters.
export function decodeSubtitleBytes(buf) {
  let text = new TextDecoder('utf-8').decode(buf);
  if (text.includes('�')) {
    try {
      text = new TextDecoder('windows-1252').decode(buf);
    } catch { /* keep utf-8 */ }
  }
  return text;
}

export async function readSubtitleFile(file) {
  if (file.size > 1_500_000) throw new Error('Subtitle file is too large (max 1.5 MB).');
  const cues = parseSubtitleText(decodeSubtitleBytes(await file.arrayBuffer()));
  if (!cues.length) throw new Error('No subtitles found in that file (use .srt, .vtt or .ass).');
  return { name: file.name, cues };
}

// A subtitle file the video site offers, fetched through the host (url is a /p/ or /t/ link).
export async function fetchSubtitle(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`The subtitle file couldn’t be loaded (HTTP ${res.status}).`);
  const buf = await res.arrayBuffer();
  if (buf.byteLength > 3_000_000) throw new Error('The subtitle file is too large.');
  const cues = parseSubtitleText(decodeSubtitleBytes(buf));
  if (!cues.length) throw new Error('That subtitle file is empty or not in a known format.');
  return cues;
}

// Allow only a few inline tags; everything else becomes text.
function renderCueText(text, into) {
  const parts = text.split(/(<\/?(?:i|b|u)>)/i);
  const stack = [into];
  for (const part of parts) {
    const open = part.match(/^<(i|b|u)>$/i);
    const close = part.match(/^<\/(i|b|u)>$/i);
    if (open) {
      const el = document.createElement(open[1].toLowerCase());
      stack[stack.length - 1].appendChild(el);
      stack.push(el);
    } else if (close) {
      if (stack.length > 1) stack.pop();
    } else if (part) {
      stack[stack.length - 1].appendChild(document.createTextNode(part.replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '')));
    }
  }
}

export class SubtitleRenderer {
  constructor(layer) {
    this.layer = layer;
    this.cues = [];
    this.offset = 0;
    this.lastKey = '';
  }

  setCues(cues) {
    this.cues = cues || [];
    this.lastKey = null;
    this.render(this.lastTime ?? 0);
  }

  render(t) {
    this.lastTime = t;
    const tt = t - this.offset;
    const active = this.cues.filter((c) => c.start <= tt && c.end > tt);
    const key = active.map((c) => c.start).join('|');
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.layer.replaceChildren();
    for (const c of active) {
      const line = document.createElement('div');
      line.className = 'sub-line caption';
      renderCueText(c.text, line);
      this.layer.appendChild(line);
    }
  }
}
