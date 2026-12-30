// Watch history, kept only on this device (localStorage). Each entry remembers how to
// reopen a video (the link, the file's name/size/length, or the magnet) and where it was
// left, so it can be continued later with anyone.

const KEY = 'wp.history';
const MAX = 100;

export function loadHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter((e) => e && typeof e.key === 'string') : [];
  } catch {
    return [];
  }
}

function saveAll(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX)));
  } catch { /* private mode or full: history is a convenience */ }
}

export function findEntry(key) {
  return loadHistory().find((e) => e.key === key) || null;
}

// Adds or updates an entry and moves it to the top.
export function saveEntry(entry) {
  const list = loadHistory().filter((e) => e.key !== entry.key);
  list.unshift({ ...entry, updatedAt: Date.now() });
  saveAll(list);
}

export function removeEntry(key) {
  saveAll(loadHistory().filter((e) => e.key !== key));
}

export function clearHistory() {
  saveAll([]);
}

// One history row per video.
export function historyKey(src) {
  if (!src) return null;
  if (src.kind === 'youtube' || src.kind === 'vimeo') return `${src.kind}:${src.videoId}`;
  if (src.kind === 'local') return `local:${src.name}:${src.size}`;
  if (src.kind === 'torrent') return `torrent:${src.infoHash}:${src.fileIdx}`;
  if (src.kind === 'stream') return `page:${src.page || src.url}`;
  return null;
}

// What's needed to open the same thing again for the room.
export function replayOf(src) {
  if (src.kind === 'local') return { local: { name: src.name, size: src.size, duration: src.duration } };
  if (src.kind === 'torrent') return { magnet: src.magnet, fileIdx: src.fileIdx, name: src.title };
  const candidate = src.kind === 'stream'
    ? { type: src.type, url: src.url, referer: src.referer, label: src.title, host: hostOf(src.url) }
    : { type: src.kind, videoId: src.videoId, hash: src.hash, url: src.url, label: src.title };
  const subtitles = (src.subtitles || []).map(({ url, referer, label, lang }) => ({ url, referer, label, lang }));
  return { candidate, page: src.page || '', subtitles };
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
