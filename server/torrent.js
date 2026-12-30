// Magnet links (host PC only). The host's Watchparty joins the torrent swarm and streams
// the chosen video file to everyone from /t/<infoHash>/<file>, piece by piece as it
// downloads, so seeking jumps the download ahead. Only the picked file downloads; the
// data goes to a temp folder that's emptied at start-up and when nobody watches anymore.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { hostIsPublic } from './browser.js';
import { guessLang, langName } from './media.js';

const DIR = path.join(os.tmpdir(), 'watchparty-torrents');
const METADATA_TIMEOUT_MS = 90_000;
const IDLE_MS = 10 * 60_000; // a torrent nobody watches is removed (and its data deleted) after this
const VIDEO_EXT = /\.(mp4|m4v|webm|mkv|mov|avi|ogv|wmv|ts)$/i;
const UNLIKELY_EXT = /\.(avi|wmv|ts)$/i; // browsers rarely play these
const SUB_EXT = /\.(srt|vtt|ass|ssa)$/i;
const PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
];
// Peers on the host's own network (or loopback) are never contacted.
const PRIVATE_RANGES = [
  ['0.0.0.0', '0.255.255.255'], ['10.0.0.0', '10.255.255.255'], ['100.64.0.0', '100.127.255.255'],
  ['127.0.0.0', '127.255.255.255'], ['169.254.0.0', '169.254.255.255'], ['172.16.0.0', '172.31.255.255'],
  ['192.168.0.0', '192.168.255.255'], ['198.18.0.0', '198.19.255.255'], ['224.0.0.0', '255.255.255.255'],
].map(([start, end]) => ({ start, end }));

const TYPES = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/webm', ogv: 'video/ogg',
  avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', ts: 'video/mp2t',
  srt: 'text/plain; charset=utf-8', vtt: 'text/vtt; charset=utf-8', ass: 'text/plain; charset=utf-8', ssa: 'text/plain; charset=utf-8',
};

let client = null;
const entries = new Map(); // infoHash -> {torrent, magnet, rooms: Set<roomId>, idle}
const roomTorrent = new Map(); // roomId -> {hash, idx} it's watching

export function clearTorrentFolder() {
  try {
    fs.rmSync(DIR, { recursive: true, force: true });
  } catch { /* in use or missing */ }
}

async function getClient() {
  if (client) return client;
  let WebTorrent;
  try {
    ({ default: WebTorrent } = await import('webtorrent'));
  } catch {
    throw new Error('Torrent support is missing. Close Watchparty and start it again with “Start Watchparty.bat”; it installs what’s needed.');
  }
  client = new WebTorrent({
    lsd: false, // no local-network peer discovery
    natUpnp: false, // never open ports on the router
    natPmp: false,
    maxConns: 60,
    uploadLimit: 1024 * 1024, // 1 MB/s back to the swarm, so the host's upload stays free for friends
    blocklist: PRIVATE_RANGES,
    tracker: { wrtc: false },
  });
  client.on('error', (e) => console.warn('[torrent]', e.message));
  return client;
}

// Checks a magnet link and rebuilds it: only its info hash, name, and trackers on public
// hosts (http/https/udp), plus a few well-known public trackers to find peers faster.
async function cleanMagnet(raw) {
  const s = String(raw || '').trim();
  if (!/^magnet:\?/i.test(s)) throw new Error('That doesn’t look like a magnet link.');
  const params = new URLSearchParams(s.slice(s.indexOf('?') + 1));
  const xt = params.getAll('xt').find((x) => /^urn:btih:/i.test(x));
  let hash = xt?.slice(9) || '';
  if (/^[a-z2-7]{32}$/i.test(hash)) hash = base32ToHex(hash);
  if (!/^[a-f0-9]{40}$/i.test(hash)) throw new Error('That magnet link is missing its info hash.');
  hash = hash.toLowerCase();
  const trackers = [];
  for (const tr of params.getAll('tr').slice(0, 30)) {
    try {
      const u = new URL(tr);
      if (!['udp:', 'http:', 'https:'].includes(u.protocol)) continue;
      if (await hostIsPublic(u.hostname)) trackers.push(u.href);
    } catch { /* bad tracker url */ }
  }
  // xt stays unencoded (urn:btih:…): the torrent library doesn't accept it percent-encoded.
  const parts = [`xt=urn:btih:${hash}`];
  const dn = params.get('dn');
  if (dn) parts.push(`dn=${encodeURIComponent(dn.slice(0, 200))}`);
  for (const t of new Set([...trackers, ...PUBLIC_TRACKERS])) parts.push(`tr=${encodeURIComponent(t)}`);
  // Web seeds (plain HTTP copies of the files, e.g. archive.org); checked again when used.
  for (const ws of params.getAll('ws').slice(0, 10)) {
    if (/^https?:\/\//i.test(ws)) parts.push(`ws=${encodeURIComponent(ws)}`);
  }
  return { infoHash: hash, magnet: `magnet:?${parts.join('&')}`, name: dn || '' };
}

// Web seeds come from the magnet link and from the torrent itself: only public servers.
function guardWebSeeds(torrent) {
  const add = torrent.addWebSeed.bind(torrent);
  torrent.addWebSeed = (u) => {
    if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) return;
    let host;
    try {
      host = new URL(u).hostname;
    } catch {
      return;
    }
    hostIsPublic(host).then((ok) => { if (ok && !torrent.destroyed) add(u); }).catch(() => {});
  };
}

function base32ToHex(s) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of s.toUpperCase()) bits += alpha.indexOf(c).toString(2).padStart(5, '0');
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

function touch(e) {
  clearTimeout(e.idle);
  if (e.rooms.size) return;
  e.idle = setTimeout(() => {
    if (e.rooms.size) return;
    entries.delete(e.infoHash);
    e.torrent.destroy({ destroyStore: true });
  }, IDLE_MS);
  e.idle.unref?.();
}

// Adds the torrent (or finds it) and waits until its file list is known.
async function open(magnetLink) {
  const { infoHash, magnet } = await cleanMagnet(magnetLink);
  const c = await getClient();
  let e = entries.get(infoHash);
  if (!e) {
    // Start with everything deselected: nothing downloads until a file is picked.
    const torrent = c.add(magnet, { path: DIR, deselect: true, destroyStoreOnDestroy: true });
    guardWebSeeds(torrent);
    e = { infoHash, torrent, magnet, rooms: new Set(), idle: null };
    entries.set(infoHash, e);
    torrent.on('error', () => {
      entries.delete(infoHash);
    });
  }
  touch(e);
  if (!e.torrent.ready) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Couldn’t find anyone sharing this torrent (no file list after 90 s). It may have no seeders.')), METADATA_TIMEOUT_MS);
      e.torrent.once('ready', () => { clearTimeout(timer); resolve(); });
      e.torrent.once('error', (err) => { clearTimeout(timer); reject(new Error(`Couldn’t open the torrent: ${err.message || err}`)); });
    });
  }
  return e;
}

const fileUrl = (e, i) => `/t/${e.infoHash}/${i}/${encodeURIComponent(path.basename(e.torrent.files[i].name))}`;
const ext = (name) => (name.match(/\.([a-z0-9]{2,4})$/i)?.[1] || '').toLowerCase();

function subtitlesOf(e) {
  const subs = e.torrent.files
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => SUB_EXT.test(f.name) && f.length < 3_000_000)
    .slice(0, 30)
    .map(({ f, i }) => {
      const base = path.basename(f.name).replace(SUB_EXT, '');
      const lang = guessLang(`https://x/${encodeURIComponent(f.name)}`, base);
      return { url: fileUrl(e, i), referer: '', label: (langName(lang) || base).slice(0, 60), lang, playUrl: fileUrl(e, i), base };
    });
  // Two files in one language ("English", "English SDH"): keep their file names apart.
  for (const s of subs) {
    if (subs.filter((x) => x.label === s.label).length > 1) s.label = s.base.slice(0, 60);
    delete s.base;
  }
  return subs;
}

const fmtSize = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

// /api/resolve for a magnet link: the torrent's video files (biggest first) and its
// subtitle files.
export async function resolveMagnet(magnetLink) {
  const e = await open(magnetLink);
  const t = e.torrent;
  const videos = t.files.map((f, i) => ({ f, i })).filter(({ f }) => VIDEO_EXT.test(f.name)).sort((a, b) => b.f.length - a.f.length);
  if (!videos.length) throw new Error('This torrent has no video files.');
  const candidates = videos.slice(0, 60).map(({ f, i }) => ({
    type: 'torrent',
    infoHash: e.infoHash,
    fileIdx: i,
    magnet: e.magnet,
    url: `torrent:${e.infoHash}:${i}`,
    label: path.basename(f.name),
    host: 'torrent',
    how: `${fmtSize(f.length)} · ${t.numPeers} peer${t.numPeers === 1 ? '' : 's'}`,
    info: UNLIKELY_EXT.test(f.name) ? { unlikely: true } : {},
  }));
  return { candidates, subtitles: subtitlesOf(e), pageTitle: t.name, deepScanned: false, browserAvailable: false };
}

// What the room plays for a picked torrent file. Picking it starts its download.
export async function torrentSource(c) {
  const e = c.magnet ? await open(c.magnet) : entries.get(String(c.infoHash || ''));
  if (!e?.torrent.ready) throw new Error('That torrent isn’t open anymore. Paste the magnet link again.');
  const i = Math.floor(Number(c.fileIdx));
  const f = e.torrent.files[i];
  if (!f || !VIDEO_EXT.test(f.name)) throw new Error('That file isn’t in the torrent.');
  // Only this file downloads (subtitle files are small and load on demand).
  for (const other of e.torrent.files) if (other !== f) other.deselect();
  f.select();
  return {
    kind: 'torrent',
    type: 'file',
    url: fileUrl(e, i),
    infoHash: e.infoHash,
    fileIdx: i,
    magnet: e.magnet,
    size: f.length,
    title: String(c.title || path.basename(f.name)).slice(0, 200),
    subtitles: subtitlesOf(e),
  };
}

// The room now watches `src` (or nothing): keeps track of which torrents are in use.
export function setRoomTorrent(roomId, src) {
  const old = roomTorrent.get(roomId)?.hash;
  const next = src?.kind === 'torrent' ? src.infoHash : null;
  if (old && old !== next && entries.has(old)) {
    const e = entries.get(old);
    e.rooms.delete(roomId);
    touch(e);
  }
  if (next && entries.has(next)) {
    const e = entries.get(next);
    e.rooms.add(roomId);
    touch(e);
  }
  if (next) roomTorrent.set(roomId, { hash: next, idx: src.fileIdx });
  else roomTorrent.delete(roomId);
}

// GET /t/<infoHash>/<fileIdx>/<name>: the file, with Range support, for rooms playing it.
export function torrentHandler(req, res) {
  const e = entries.get(String(req.params.hash || '').toLowerCase());
  const f = e?.rooms.size ? e.torrent.files[Number(req.params.idx)] : null;
  if (!f) return res.status(404).send('Not playing here.');
  const total = f.length;
  let start = 0;
  let end = total - 1;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    if (m[1] === '' && m[2] !== '') start = Math.max(0, total - Number(m[2]));
    else {
      start = Number(m[1] || 0);
      if (m[2] !== '') end = Math.min(total - 1, Number(m[2]));
    }
    if (start > end || start >= total) {
      res.set('Content-Range', `bytes */${total}`);
      return res.status(416).end();
    }
  }
  res.set({
    'Accept-Ranges': 'bytes',
    'Content-Type': TYPES[ext(f.name)] || 'application/octet-stream',
    'Content-Length': String(end - start + 1),
    'Cache-Control': 'no-store',
  });
  if (m) res.status(206).set('Content-Range', `bytes ${start}-${end}/${total}`);
  if (req.method === 'HEAD') return res.end();
  const stream = f.createReadStream({ start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// Download progress for everyone watching, every 2 s.
export function startTorrentStats(io) {
  setInterval(() => {
    for (const [roomId, { hash, idx }] of roomTorrent) {
      const e = entries.get(hash);
      if (!e?.torrent.ready) continue;
      const f = e.torrent.files[idx];
      io.to(roomId).emit('torrent:stats', {
        infoHash: hash,
        progress: Math.round((f ? f.progress : e.torrent.progress) * 1000) / 10,
        peers: e.torrent.numPeers,
        down: Math.round(e.torrent.downloadSpeed),
        up: Math.round(e.torrent.uploadSpeed),
      });
    }
  }, 2000).unref?.();
}
