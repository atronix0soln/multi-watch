import { Clock, SyncEngine, StatusReporter } from './sync.js';
import { HtmlVideoPlayer, YouTubePlayer, VimeoPlayer, probeFile } from './players.js';
import { isEmbedKind, siteName } from './sites.js';
import { readSubtitleFile, SubtitleRenderer, cuesToVtt, parseCues, fetchSubtitle } from './subtitles.js';
import { VoiceChat, voiceSupport } from './voice.js';
import { ScreenShare, screenSupport } from './screen.js';
import { icon, setIcon } from './icons.js';
import { bindThemeSwitches } from './theme.js';
import { loadHistory, saveEntry, removeEntry, clearHistory, findEntry, historyKey, replayOf } from './history.js';

// ---------- tiny helpers ----------

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
function fmtTime(t) {
  if (!Number.isFinite(t)) return 'LIVE';
  t = Math.max(0, Math.floor(t));
  const hh = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}
function fmtSize(b) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}
// actions: [{label, onclick}] become buttons in the toast; a click also closes it.
function toast(text, kind = '', ms = 3500, actions = []) {
  const t = h('div', { class: `toast ${kind}` },
    h('span', { class: 'toast-ic' }, icon(kind === 'error' ? 'danger' : kind === 'good' ? 'check' : 'info')),
    h('span', { class: 'toast-txt', text }),
    actions.length ? h('span', { class: 'toast-acts' }, actions.map((a) => h('button', {
      class: 'btn btn--s', type: 'button', text: a.label, onclick: () => { t.remove(); a.onclick(); },
    }))) : null);
  $('toasts').append(t);
  setTimeout(() => t.remove(), ms);
  while ($('toasts').children.length > 4) $('toasts').firstChild.remove();
  return t;
}
// Postcard sliders: a track + fill under the range input; --p (0..1) on the wrapper sets the fill.
function syncRange(input) {
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 1;
  input.parentElement?.style.setProperty('--p', String(Math.min(1, Math.max(0, (Number(input.value) - min) / (max - min)))));
}
document.addEventListener('input', (e) => { if (e.target.classList?.contains('rg')) syncRange(e.target); });

function rangeEl({ min = 0, max = 1, step = 0.05, value = 0, label, title, cls = '', oninput, ondblclick }) {
  const input = h('input', { class: 'rg', type: 'range', min: String(min), max: String(max), step: String(step), 'aria-label': label, title, oninput, ondblclick });
  input.value = String(value);
  const wrap = h('div', { class: `range ${cls}` }, h('div', { class: 'range-track' }, h('div', { class: 'range-fill' })), input);
  syncRange(input);
  return wrap;
}

// Status chip from the kit: kind is info | ok | warn | bad.
const CHIP_ICON = { info: 'info', ok: 'check', warn: 'warn', bad: 'danger' };
function chip(kind, text, title) {
  return h('span', { class: `pc pc--${kind}`, title }, icon(CHIP_ICON[kind]), text);
}

// Switches (role="switch") from the kit.
const isOn = (el) => el.getAttribute('aria-checked') === 'true';
const setOn = (el, on) => el.setAttribute('aria-checked', String(Boolean(on)));

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

// ---------- identity ----------

const roomId = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '').toUpperCase();
const clientId = (() => {
  try {
    let id = sessionStorage.getItem('wp.clientId');
    if (!id) {
      id = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      sessionStorage.setItem('wp.clientId', id);
    }
    return id;
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
})();
let myName = store.get('wp.name', '');
document.querySelectorAll('[data-room-code]').forEach((el) => { el.textContent = roomId; });
bindThemeSwitches();
document.title = `Watchparty · ${roomId}`;

// ---------- room state ----------

// loading: the room is looking at a page again for a saved video ({text, by}).
const S = { ownerId: null, settings: { controlMode: 'all', waitForAll: true }, members: [], source: null, sourceVersion: 0, state: null, joined: false, loading: null };
let player = null;
let playerKey = '';
let playerError = null;
let needGesture = false;
let scrubbing = false;
let localFile = null;
let localFileMeta = null;
let hostInfo = null;
let publicBase = null;
let volume = Number(store.get('wp.volume', '1'));
let muted = store.get('wp.muted', '0') === '1';
let screenNeedsClick = false; // the shared screen started muted until the next click
let torrentStats = null; // {infoHash, progress %, peers, down, up} from the host, every 2 s

const socket = io({ autoConnect: false });
const clock = new Clock(socket);
// What this person just asked for (play or pause), until the room confirms it. Without
// this, a second press before the server's reply would send the same action again, and
// the sync loop would restart a video you had just paused.
const PENDING_MS = 2500;
let pending = null; // { playing, at }
function pendingIntent() {
  if (pending && Date.now() - pending.at > PENDING_MS) pending = null;
  return pending ? pending.playing : null;
}
const intendPlaying = () => pendingIntent() ?? Boolean(S.state?.intendPlaying);

const sync = new SyncEngine(clock, {
  getPlayer: () => (playerError ? null : player),
  myId: () => clientId,
  isScrubbing: () => scrubbing,
  pendingIntent,
  onNeedGesture: (need) => {
    if (need !== needGesture) {
      needGesture = need;
      renderStageMessage();
    }
  },
});
const reporter = new StatusReporter((status) => socket.emit('status', status));
const subs = new SubtitleRenderer($('subtitleLayer'));
const voice = new VoiceChat(socket, {
  myId: clientId,
  onChange: () => scheduleVoiceUi(),
  onSpeaking: (id, on) => {
    document.querySelectorAll(`[data-voice="${CSS.escape(id)}"]`).forEach((el) => el.classList.toggle('speaking', on));
  },
});
window.wpVoice = voice; // handy for debugging from the console
const screen = new ScreenShare(socket, { myId: clientId, onChange: () => renderScreen() });
window.wpScreen = screen;
Object.defineProperty(window, 'wpPlayer', { get: () => player }); // route, gain, qualities…

const isOwner = () => S.ownerId === clientId;
const canControl = () => S.settings.controlMode === 'all' || isOwner();
const me = () => S.members.find((m) => m.id === clientId);

// ---------- connection ----------

function setConn(kind) {
  const label = kind === 'ok' ? 'Connected' : kind === 'bad' ? 'Reconnecting…' : 'Connecting…';
  document.querySelectorAll('[data-conn]').forEach((el) => {
    el.className = `conn ${kind}`;
    el.title = label;
    el.setAttribute('aria-label', label);
  });
}

function fatal(iconName, title, text) {
  $('fatalIcon').replaceChildren(icon(iconName, 'stage-icon'));
  $('fatalTitle').textContent = title;
  $('fatalText').textContent = text || '';
  $('fatalModal').classList.remove('hidden');
  destroyPlayer();
  socket.disconnect();
}

function doJoin() {
  socket.emit('join', { roomId, clientId, name: myName }, (res) => {
    if (!res?.ok) {
      if (res?.kicked) return fatal('ban', 'You were removed', res.error);
      if (res?.locked) return fatal('lock', 'This room is locked', res.error);
      return fatal('alert', "Can't join this room", res?.error || 'Unknown error');
    }
    S.joined = true;
    reporter.reset();
    applySnapshot(res.snapshot);
    clock.sync();
  });
}

socket.on('connect', () => { setConn('ok'); doJoin(); });
socket.on('disconnect', () => { setConn('bad'); S.joined = false; });
socket.on('connect_error', () => setConn('bad'));
setInterval(() => { if (socket.connected) clock.sync(3); }, 30_000);

function applySnapshot(snap) {
  S.ownerId = snap.ownerId;
  S.settings = snap.settings;
  S.members = snap.members;
  applyVoiceMembers();
  voice.setRoutes(snap.voiceRoutes || []);
  S.screen = snap.screen || null;
  screen.setMembers(S.members);
  screen.setRoutes(snap.screenRoutes || []);
  screen.setInfo(S.screen);
  $('chatLog').replaceChildren();
  for (const msg of snap.chat) renderChat(msg, true);
  scrollChat(true);
  renderPeople();
  renderSettings();
  setRoomSubtitle(snap.subtitle, true);
  setSource(snap.source, snap.state.sourceVersion);
  S.state = snap.state;
  sync.setState(snap.state);
  updateUi();
}

socket.on('members', ({ ownerId, members }) => {
  const wasOwner = isOwner();
  S.ownerId = ownerId;
  S.members = members;
  applyVoiceMembers();
  screen.setMembers(members);
  renderPeople();
  if (wasOwner !== isOwner()) renderSettings();
  renderMyFile();
});

// Someone started or stopped sharing their screen.
socket.on('screen', (info) => {
  S.screen = info || null;
  screen.setInfo(S.screen);
  renderPeople();
});
socket.on('screen:routes', (routes) => screen.setRoutes(routes));

socket.on('settings', ({ settings, ownerId }) => {
  const becameOwner = ownerId === clientId && S.ownerId !== clientId;
  S.settings = settings;
  S.ownerId = ownerId;
  renderSettings();
  renderPeople();
  updateUi();
  if (tabIsOpen('history')) renderHistory();
});

// Who picked what, and who pressed play / pause / skip, shows up as lines in the chat.
socket.on('source', ({ source, sourceVersion }) => setSource(source, sourceVersion));

socket.on('state', (st) => {
  // The room caught up with our press, or someone else's press overrides it.
  if (pending && (st.intendPlaying === pending.playing || (st.byId && st.byId !== clientId && (st.action === 'play' || st.action === 'pause')))) pending = null;
  S.state = st;
  sync.setState(st);
  updateUi();
  if (st.action === 'pause' || st.action === 'seek') trackHistory(true);
});

// The room is opening a page again to find a saved video (history).
socket.on('loading', (info) => {
  S.loading = info || null;
  renderStageMessage();
});

socket.on('kicked', ({ by }) => fatal('ban', 'You were removed', `${by} removed you from this watch party.`));
socket.on('toast', ({ kind, text }) => toast(text, kind));

// ---------- players ----------

function destroyPlayer() {
  player?.destroy();
  player = null;
  needGesture = false;
  $('subtitleLayer').replaceChildren();
}

function sourceKey(src, sv) {
  return `${sv}:${JSON.stringify(src)}`;
}

function setSource(src, sv) {
  if (sv !== S.sourceVersion || historyKey(src) !== historyKey(S.source)) historySourceChanged(src, sv);
  S.source = src;
  S.sourceVersion = sv;
  const key = sourceKey(src, sv);
  renderNowPlaying();
  renderRoomFile();
  renderMyFile();
  if (key === playerKey) return;
  playerKey = key;
  reporter.reset();
  destroyPlayer();
  playerError = null;
  pending = null;
  $('emptyState').classList.toggle('hidden', Boolean(src || S.screen));
  $('stage').classList.toggle('no-src', !src && !S.screen);
  if (src && (src.kind !== 'local' || localFile)) createPlayer(src);
  setSiteSubs(src);
  renderStageMessage();
  renderQualityButton();
  applySubs();
}

const EMBED_PLAYERS = { youtube: YouTubePlayer, vimeo: VimeoPlayer };

async function createPlayer(src) {
  const Player = EMBED_PLAYERS[src.kind] || HtmlVideoPlayer;
  const p = new Player($('playerHost'), {
    onError: (msg) => {
      if (player !== p) return;
      playerError = msg;
      renderStageMessage();
    },
    onChange: (ev) => {
      if (player !== p) return;
      if (ev === 'loadedmetadata') {
        applyVolume();
        sync.enforce(true);
        renderMyFile();
      }
      if (ev === 'route') {
        renderNowPlaying();
        applyVolume();
        if (p.route === 'direct') toast('Now streaming straight from the site again', 'good');
      }
      if (ev === 'qualities' || ev === 'quality' || ev === 'loadedmetadata') renderQualityButton();
      if (ev === 'tracks') applySubs();
    },
  });
  player = p;
  $('shield').title = '';
  renderNowPlaying();
  try {
    if (src.kind === 'local') await p.load({ file: localFile });
    else if (isEmbedKind(src.kind)) await p.load({ videoId: src.videoId, hash: src.hash });
    // Torrents: the host's Watchparty streams the file as it downloads.
    else if (src.kind === 'torrent') await p.load({ type: 'file', url: src.url, sameOrigin: true });
    // Each person streams straight from the site; the host relay (playUrl) is the fallback.
    else await p.load({ type: src.type, url: src.url, relayUrl: src.playUrl, route: store.get('wp.route', 'auto') });
    if (player === p) {
      applyVolume();
      renderNowPlaying();
    }
  } catch (e) {
    if (player === p && !playerError) {
      playerError = e.message || 'Could not load the video.';
      renderStageMessage();
    }
  }
}

// Report ready/buffering to the room four times a second.
setInterval(() => {
  if (!S.joined || !socket.connected) return;
  const p = player;
  reporter.update({
    sourceVersion: S.sourceVersion,
    // Chrome won't load media in a background tab, so don't make the room wait for it;
    // this person catches up (drift correction) when they come back to the tab.
    ready: Boolean(p && (p.isReady() || document.hidden)) || Boolean(playerError),
    rawBuffering: Boolean(p && !playerError && p.isBuffering()),
    file: S.source?.kind === 'local' && localFileMeta ? localFileMeta : null,
    error: playerError,
    route: (S.source?.kind === 'stream' && p?.route) || null,
  });
}, 250);

// ---------- stage messages ----------

function stageMessage({ iconName, title, text, actions = [], translucent = false }) {
  $('stageMsgIcon').replaceChildren(...(iconName ? [icon(iconName, 'stage-icon')] : []));
  $('stageCard').classList.toggle('card', !translucent);
  $('stageMsgTitle').textContent = title;
  $('stageMsgText').textContent = text;
  $('stageMsgActions').replaceChildren(...actions);
  $('stageMessage').classList.toggle('translucent', translucent);
  $('stageMessage').classList.remove('hidden');
}

function filePickerButton(label) {
  const input = h('input', { type: 'file', accept: 'video/*,.mkv,.avi,.mov,.m4v,.webm,.ts', onchange: (e) => onLocalFile(e.target.files[0]) });
  return h('label', { class: 'btn btn--s file-btn' }, input, icon('folder'), label);
}

function renderStageMessage() {
  const src = S.source;
  if (S.loading) {
    return stageMessage({
      iconName: null,
      title: S.loading.text,
      text: `${S.loading.by === myName ? 'You' : S.loading.by} picked it. Looking at the page can take up to half a minute.`,
      translucent: Boolean(src),
      actions: [h('span', { class: 'spinner spinner--l', role: 'img', 'aria-label': 'Loading' })],
    });
  }
  if (S.screen) {
    // While someone shares their screen, the player underneath doesn't matter.
    const st = screen.viewerState();
    if (st === 'failed') {
      return stageMessage({
        iconName: 'screen',
        title: `Can’t connect to ${S.screen.name}’s screen`,
        text: 'Your network and theirs can’t reach each other, and nobody else in the room could pass the picture on. Try again; if it keeps failing, they could share from a different network.',
        actions: [h('button', { class: 'btn btn--s', type: 'button', text: 'Retry', onclick: () => screen.retry() })],
      });
    }
    if (st === 'waiting') {
      return stageMessage({
        iconName: null,
        title: `Connecting to ${S.screen.name}’s screen…`,
        text: '',
        translucent: true,
        actions: [h('span', { class: 'spinner spinner--l', role: 'img', 'aria-label': 'Connecting' })],
      });
    }
    return $('stageMessage').classList.add('hidden');
  }
  if (!src) return $('stageMessage').classList.add('hidden');
  if (playerError) {
    return stageMessage({
      iconName: 'alert',
      title: "Can't play this for you",
      text: playerError,
      actions: [
        h('button', { class: 'btn btn--s btn--ghost', type: 'button', text: 'Retry', onclick: () => { playerKey = ''; setSource(S.source, S.sourceVersion); } }),
        h('button', { class: 'btn btn--s', type: 'button', text: 'Find another source', onclick: () => openTab('media') }),
      ],
    });
  }
  if (src.kind === 'local' && !localFile) {
    return stageMessage({
      iconName: 'folder',
      title: 'Choose your copy of the video',
      text: `The room is watching “${src.name}” (${fmtTime(src.duration)}). Pick the same video from your computer — any quality works.`,
      actions: [filePickerButton('Choose video file')],
    });
  }
  if (needGesture) {
    return stageMessage({
      iconName: null,
      title: 'Click to join playback',
      text: 'Your browser blocked autoplay. Click once and you’ll stay in sync from now on.',
      translucent: true,
      actions: [h('button', { class: 'big-play', type: 'button', 'aria-label': 'Join playback', onclick: unlockPlayback }, icon('play'))],
    });
  }
  $('stageMessage').classList.add('hidden');
}

function unlockPlayback() {
  needGesture = false;
  renderStageMessage();
  player?.play().catch(() => {});
  sync.enforce(true);
}

// ---------- controls ----------

function currentDuration() {
  const d = player?.duration();
  if (Number.isFinite(d) && d > 0) return d;
  if (d === Infinity) return Infinity;
  return S.source?.duration || NaN;
}

// Sends a playback action. If the room doesn't confirm within 3 s (connection trouble),
// the press is undone here so the button never lies about what everyone sees.
function control(action, position) {
  if (!S.source) return toast('Pick something to watch first.');
  if (!canControl()) return toast('Only the room owner can control playback right now.', 'error');
  const sent = pending;
  socket.timeout(3000).emit('control', { action, position }, (err, res) => {
    if (!err && res?.ok) return;
    if (sent && pending === sent) pending = null;
    sync.enforce(true);
    updateUi();
    if (err) toast('Couldn’t reach the room — try again.', 'error', 3000);
  });
}

function togglePlay() {
  if (S.screen) return toast(S.screen.by === clientId ? 'Stop sharing your screen to watch the video.' : `${S.screen.name} is sharing their screen right now.`, '', 3000);
  if (!S.source || !S.state) return;
  if (!canControl()) return toast('Only the room owner can control playback right now.', 'error');
  if (needGesture) unlockPlayback();
  const play = !intendPlaying();
  pending = { playing: play, at: Date.now() };
  if (play) {
    // Start inside the click itself (browsers can block a play() that comes later), unless
    // the room still has to wait for someone; then it starts when the room does.
    if (player && !playerError && player.isReady() && !(S.state.waitingFor || []).length) player.play().catch(() => {});
    control('play', sync.expected());
  } else {
    const exp = sync.expected();
    const local = player?.time();
    const pos = Number.isFinite(local) && Math.abs(local - exp) < 2 ? local : exp;
    player?.pause();
    control('pause', pos);
  }
  updateUi();
  showUi();
}

function seekTo(pos) {
  const d = currentDuration();
  if (!Number.isFinite(d)) return;
  pos = Math.min(Math.max(0, pos), d - 0.5);
  if (canControl()) player?.seek(pos);
  control('seek', pos);
}

$('playBtn').onclick = togglePlay;
$('centerPlay').onclick = togglePlay;
$('back10').onclick = () => seekTo(sync.expected() - 10);
$('fwd10').onclick = () => seekTo(sync.expected() + 10);

// A click on the picture plays/pauses, but only once it's clear it wasn't the first half
// of a double-click (which is fullscreen). On touch screens a tap shows or hides the
// controls, and a double-tap on the left or right side skips 10 s back or forward for
// everyone, like YouTube; each further quick tap on that side adds another 10 s.
let clickTimer = null;
let shieldPointer = 'mouse';
let tapX = 0.5;
let tapStart = null;
let tapSeek = null; // { dir, base, total, timer } while taps are still adding up
const TAP_GAP = 280;
$('shield').addEventListener('pointerdown', (e) => { shieldPointer = e.pointerType; });
// Touch taps are read from the finger lifting, and the click that would follow is
// cancelled: browsers hold back the click of a quick second tap (breaking up
// double-taps), and a late click would land on the controls this tap just showed.
$('shield').addEventListener('touchstart', (e) => {
  const t = e.changedTouches[0];
  tapStart = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
}, { passive: true });
$('shield').addEventListener('touchend', (e) => {
  if (e.touches.length || !tapStart) return;
  e.preventDefault();
  const t = e.changedTouches[0];
  const start = tapStart;
  tapStart = null;
  if (!S.source || Math.hypot(t.clientX - start.x, t.clientY - start.y) > 20 || Date.now() - start.at > 600) return;
  const r = e.currentTarget.getBoundingClientRect();
  tapX = r.width ? (t.clientX - r.left) / r.width : 0.5;
  onTap();
}, { passive: false });
$('shield').addEventListener('click', (e) => {
  if (!S.source) return;
  // detail 0: Enter/Space on the focused picture, which always means play/pause.
  if (e.detail === 0) return togglePlay();
  if (shieldPointer === 'touch') return;
  if (clickTimer) return;
  clickTimer = setTimeout(() => { clickTimer = null; togglePlay(); }, 250);
});

const toggleUiByTap = () => ($('stage').classList.contains('ui-on') ? hideUi(true) : showUi(3000));
function onTap() {
  const dir = tapX < 0.4 ? -1 : tapX > 0.6 ? 1 : 0;
  if (tapSeek && dir) return addTapSeek(dir);
  if (!dir) return toggleUiByTap();
  // A side tap waits a moment: a second one makes it a double-tap.
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
    return addTapSeek(dir);
  }
  clickTimer = setTimeout(() => { clickTimer = null; toggleUiByTap(); }, TAP_GAP);
}
function addTapSeek(dir) {
  if (S.screen || !Number.isFinite(currentDuration())) return;
  if (!canControl()) return toast('Only the room owner can control playback right now.', 'error');
  // Turning round mid-run: send the first run, then count from where it lands.
  if (tapSeek && tapSeek.dir !== dir) commitTapSeek();
  if (!tapSeek) tapSeek = { dir, base: sync.expected(), total: 0, timer: null };
  tapSeek.total += 10 * dir;
  const el = $('tapSeek');
  el.classList.toggle('tap-seek--back', dir < 0);
  el.replaceChildren(icon(dir < 0 ? 'back10' : 'fwd10'), `${dir < 0 ? '−' : '+'}${Math.abs(tapSeek.total)} s`);
  el.classList.remove('hidden');
  clearTimeout(tapSeek.timer);
  // One seek for the whole run, so the room (and the chat) sees a single skip.
  tapSeek.timer = setTimeout(commitTapSeek, 500);
}
function commitTapSeek() {
  if (!tapSeek) return;
  clearTimeout(tapSeek.timer);
  const { base, total } = tapSeek;
  tapSeek = null;
  seekTo(base + total);
  clearTimeout(commitTapSeek.hide);
  commitTapSeek.hide = setTimeout(() => { if (!tapSeek) $('tapSeek').classList.add('hidden'); }, 500);
}
$('shield').addEventListener('dblclick', () => {
  clearTimeout(clickTimer);
  clickTimer = null;
  if (shieldPointer !== 'touch') toggleFullscreen();
});

const seekEl = $('seek');
const seekWrap = $('seekWrap');
seekEl.addEventListener('input', () => {
  scrubbing = true;
  const d = currentDuration();
  const pos = (seekEl.value / 1000) * (Number.isFinite(d) ? d : 0);
  const tip = $('seekTip');
  tip.textContent = fmtTime(pos);
  tip.style.left = `${seekEl.value / 10}%`;
  tip.classList.remove('hidden');
});
seekEl.addEventListener('change', () => {
  const d = currentDuration();
  scrubbing = false;
  $('seekTip').classList.add('hidden');
  if (Number.isFinite(d)) seekTo((seekEl.value / 1000) * d);
});

// Your volume only affects you. Above 100% is a boost, which some direct streams can't take.
if (!Number.isFinite(volume)) volume = 1;
let lastMuteIcon = '';
function applyVolume() {
  const canBoost = !player || player.canBoost();
  const eff = canBoost ? volume : Math.min(volume, 1);
  player?.setVolume(eff);
  player?.setMuted(muted);
  const slider = $('volume');
  slider.max = canBoost ? '2' : '1';
  slider.value = muted ? 0 : eff;
  syncRange(slider);
  $('muteBtn').setAttribute('aria-pressed', String(muted));
  slider.title = canBoost
    ? 'Your volume (only you) — double-click for 100%'
    : "Your volume (only you). Boost above 100% isn't available for this video.";
  $('volLabel').textContent = muted ? 'Muted' : `${Math.round(eff * 100)}%`;
  const name = muted || volume === 0 ? 'volume-x' : volume < 0.5 ? 'volume-low' : 'volume';
  if (name !== lastMuteIcon) setIcon($('muteBtn'), (lastMuteIcon = name));
  setScreenVolume();
  store.set('wp.volume', String(volume));
  store.set('wp.muted', muted ? '1' : '0');
}
function setVolume(v) {
  volume = Math.min(2, Math.max(0, Math.round(v * 100) / 100));
  muted = volume === 0;
  applyVolume();
}
$('volume').addEventListener('input', (e) => setVolume(Number(e.target.value)));
$('volume').addEventListener('dblclick', () => setVolume(1));
const narrow = matchMedia('(max-width: 640px)');
const hoverable = matchMedia('(hover: hover)');
$('muteBtn').onclick = () => {
  // Without a mouse the slider can't slide out on hover, so it pops up behind the speaker button.
  if (!hoverable.matches && !$('volWrap').classList.contains('open')) {
    closeMenus();
    $('volWrap').classList.add('open');
    return showUi();
  }
  muted = !muted;
  if (!muted && volume === 0) volume = 0.5;
  applyVolume();
};
// The boost needs a click/keypress before the browser lets it make sound.
const reapplyVolume = () => applyVolume();
document.addEventListener('pointerdown', reapplyVolume, { once: true, capture: true });
document.addEventListener('keydown', reapplyVolume, { once: true, capture: true });
applyVolume();

// The whole stage goes fullscreen, so our controls, subtitles and sync come along. iPhones
// can't make an element fullscreen, so there the stage fills the window instead
// ("pseudo" fullscreen); that also works for YouTube and Vimeo.
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
let pseudoFs = false;
function setFsState() {
  const fs = Boolean(fsElement()) || pseudoFs;
  setIcon($('fsBtn'), fs ? 'fullscreen-exit' : 'fullscreen');
  $('fsBtn').setAttribute('aria-label', fs ? 'Exit fullscreen' : 'Fullscreen');
}
function setPseudoFs(on) {
  pseudoFs = on;
  $('stage').classList.toggle('pseudo-fs', on);
  setFsState();
}
// Phones turn sideways for a wide video (Android; iOS ignores this).
function lockLandscape() {
  if (!matchMedia('(pointer: coarse)').matches) return;
  const v = player?.video;
  if (v?.videoWidth && v.videoHeight > v.videoWidth) return;
  window.screen.orientation?.lock?.('landscape').catch(() => {}); // `screen` here is the screen share
}
function toggleFullscreen() {
  const stage = $('stage');
  if (pseudoFs) return setPseudoFs(false);
  if (fsElement()) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  const request = stage.requestFullscreen || stage.webkitRequestFullscreen;
  if (!request) return setPseudoFs(true);
  Promise.resolve(request.call(stage)).then(lockLandscape, () => setPseudoFs(true));
}
$('fsBtn').onclick = toggleFullscreen;
const onFsChange = () => {
  setFsState();
  if (!fsElement()) try { window.screen.orientation?.unlock?.(); } catch { /* not locked */ }
};
document.addEventListener('fullscreenchange', onFsChange);
document.addEventListener('webkitfullscreenchange', onFsChange);

// ---------- overlay controls ----------
// The controls sit over the picture and only show while the pointer is over the player.
// They stay up while a menu is open or keyboard focus is inside them, and while paused
// with the pointer still over the player. On touch screens a tap shows or hides them.
const stageEl = $('stage');
let uiTimer = null;
let pointerInside = false;

function uiPinned() {
  if (document.querySelector('#controls .menu:not(.hidden)') || $('volWrap').classList.contains('open')) return true;
  const a = document.activeElement;
  return Boolean(a && $('controls').contains(a) && a.matches(':focus-visible'));
}
function showUi(ms = 2500) {
  stageEl.classList.add('ui-on');
  stageEl.classList.remove('idle-cursor');
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    // Paused: stay up while the pointer is over the player (or until the next tap).
    if (uiPinned() || (!intendPlaying() && (pointerInside || !hoverable.matches))) return showUi(ms);
    hideUi();
  }, ms);
}
function hideUi(force = false) {
  if (!force && uiPinned()) return;
  if (force) closeMenus();
  clearTimeout(uiTimer);
  stageEl.classList.remove('ui-on');
  if (pointerInside) stageEl.classList.add('idle-cursor');
}
stageEl.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return;
  pointerInside = true;
  showUi();
});
stageEl.addEventListener('pointerleave', (e) => {
  if (e.pointerType !== 'mouse') return;
  pointerInside = false;
  stageEl.classList.remove('idle-cursor');
  hideUi();
});
stageEl.addEventListener('focusin', () => showUi());
// Menus must fit inside the player, which can be short (phones, small windows).
new ResizeObserver(([entry]) => {
  stageEl.style.setProperty('--menu-max', `${Math.max(120, Math.round(entry.contentRect.height - 100))}px`);
}).observe($('screen'));
const wake = () => showUi();

document.addEventListener('keydown', (e) => {
  if (e.target.closest?.('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'Escape') {
    if (pseudoFs && !document.querySelector('#controls .menu:not(.hidden)')) setPseudoFs(false);
    return closeMenus();
  }
  // Tabs and open menus use their own keys (arrows, Space, Enter).
  if (e.target.closest?.('[role=tablist], .menu, .mmenu')) return;
  // Space / Enter on a focused button press that button; handling it here too would
  // press play/pause twice (so nothing would happen).
  if ((e.key === ' ' || e.key === 'Enter') && e.target.closest?.('button, a, [role=switch]')) return;
  const k = e.key.toLowerCase();
  if (k === ' ' || k === 'k') { e.preventDefault(); togglePlay(); }
  else if (k === 'arrowleft') { e.preventDefault(); seekTo(sync.expected() - 10); }
  else if (k === 'arrowright') { e.preventDefault(); seekTo(sync.expected() + 10); }
  else if (k === 'arrowup') { e.preventDefault(); setVolume(volume + 0.1); toast(`Your volume: ${$('volLabel').textContent}`, '', 900); }
  else if (k === 'arrowdown') { e.preventDefault(); setVolume(volume - 0.1); toast(`Your volume: ${$('volLabel').textContent}`, '', 900); }
  else if (k === 'f') toggleFullscreen();
  else if (k === 'm') { muted = !muted; if (!muted && volume === 0) volume = 0.5; applyVolume(); }
  else if (k === 'v') {
    // Push to talk: talk while V is held. Open mic: V switches it on/off.
    if (e.repeat) return e.preventDefault();
    if (voice.ptt) talkStart();
    else toggleMic();
  }
  else if (k === 's') { if (!e.repeat) syncNow(); }
  else return;
  wake();
});
document.addEventListener('keyup', (e) => { if (e.key.toLowerCase() === 'v') talkEnd(); });

// Menus in the control bar
const MENUS = [['qualityBtn', 'qualityMenu'], ['subsBtn', 'subsMenu'], ['micDevBtn', 'micDevMenu']];
function closeMenus(except, keepWrap) {
  for (const [b, m] of MENUS) {
    if (m === except) continue;
    $(m).classList.add('hidden');
    $(b).setAttribute('aria-expanded', 'false');
  }
  if (keepWrap !== $('volWrap')) $('volWrap').classList.remove('open');
}
function toggleMenu(btnId, menuId, build) {
  const menu = $(menuId);
  const open = menu.classList.contains('hidden');
  closeMenus(menuId);
  if (open) build?.();
  menu.classList.toggle('hidden', !open);
  $(btnId).setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector('button, input')?.focus({ preventScroll: true });
}
document.addEventListener('click', (e) => {
  // composedPath(), not target.closest(): a click handler may already have rebuilt the
  // clicked element (icon swap, menu rebuild), leaving e.target detached.
  const path = e.composedPath();
  const inside = (sel) => path.some((el) => el.matches?.(sel));
  // Clicking inside one menu's wrapper (or the touch volume popup) keeps it open.
  const wrap = path.find((el) => el.classList?.contains('menu-wrap'));
  const keepVol = path.some((el) => el === $('volWrap')) ? $('volWrap') : undefined;
  closeMenus(wrap?.querySelector('.menu')?.id, keepVol);
  if (!inside('#emojiPicker, #emojiPickBtn')) {
    $('emojiPicker').classList.add('hidden');
    $('emojiPickBtn').setAttribute('aria-expanded', 'false');
  }
  if (!inside('.mobile-head')) setMobileMenu(false);
  if (!inside('.chat-msg.show-act')) chatLog.querySelectorAll('.show-act').forEach((m) => m.classList.remove('show-act'));
});
$('qualityBtn').onclick = () => toggleMenu('qualityBtn', 'qualityMenu', buildQualityMenu);
$('subsBtn').onclick = () => toggleMenu('subsBtn', 'subsMenu', buildSubsMenu);

// A menu choice from the kit: role menuitemradio, checked = filled + tick.
function opt(label, checked, onclick, role = 'menuitemradio') {
  return h('button', { class: 'opt', type: 'button', role, 'aria-checked': String(Boolean(checked)), onclick }, label, checked ? icon('check') : null);
}
const menuLabel = (text) => h('div', { class: 'menu-label lab', role: 'presentation', text });
const menuNote = (text) => h('div', { class: 'menu-note', role: 'presentation', text });

function renderQualityButton() {
  const label = $('qualityLabel');
  if (!player || !S.source) {
    label.textContent = 'Auto';
    return;
  }
  const q = player.currentQuality();
  if (q.label) label.textContent = 'Auto';
  else if (q.fixed) label.textContent = q.playing ? `${q.playing}p` : 'Auto';
  else if (q.auto) label.textContent = q.playing ? `Auto ${q.playing}p` : 'Auto';
  else label.textContent = `${q.playing || '?'}p`;
}

function buildQualityMenu() {
  const menu = $('qualityMenu');
  menu.replaceChildren(menuLabel('Quality (only you)'));
  const qs = player?.qualities() || [];
  const cur = player?.currentQuality() || {};
  if (!qs.length) {
    const why = S.source?.kind === 'local'
      ? `Set by your file${cur.playing ? ` (${cur.playing}p)` : ''}`
      : isEmbedKind(S.source?.kind) ? `${siteName(S.source.kind)} picks quality automatically` : 'Only one quality available';
    menu.append(menuNote(why));
  } else {
    const item = (id, label, on) => opt(label, on, () => { player.setQuality(id); closeMenus(); renderQualityButton(); });
    menu.append(item(-1, 'Auto', cur.auto));
    for (const q of qs) menu.append(item(q.id, q.label, !cur.auto && cur.playing === parseInt(q.label, 10)));
  }
  if (S.source?.kind !== 'stream') return;
  // How you get the video: straight from the site, or through the host's relay.
  const pref = store.get('wp.route', 'auto');
  const route = (r, label) => opt(label, pref === r, () => {
    closeMenus();
    if (pref === r) return;
    store.set('wp.route', r);
    playerKey = '';
    setSource(S.source, S.sourceVersion);
  });
  const now = player?.route === 'relay'
    ? `Now: relayed by the host${player.canRetryDirect() ? ' (it keeps trying the site and switches back by itself)' : ''}`
    : player?.route === 'direct' ? 'Now: direct from the site' : '';
  menu.append(menuLabel('Connection (only you)'), route('auto', 'Direct from the site'), route('relay', 'Always through the host'));
  if (now) menu.append(h('div', { class: 'menu-note menu-note--gap', role: 'presentation', text: now }));
}

// ---------- UI refresh loop ----------

function renderNowPlaying() {
  const src = S.source;
  $('nowTitle').textContent = src ? src.title || 'Untitled' : 'No video selected';
  $('ovTitle').textContent = src ? src.title || '' : '';
  let meta = '';
  if (src?.kind === 'stream') {
    const how = player?.route === 'relay'
      ? `relayed through the host for you${player.canRetryDirect() ? ' · trying the site again now and then' : ''}`
      : player?.route === 'direct' ? 'streaming directly to you' : 'connecting…';
    meta = `${src.type.toUpperCase()} from ${new URL(src.url).hostname} · ${how}`;
  }
  else if (isEmbedKind(src?.kind)) meta = `${siteName(src.kind)} · in ${siteName(src.kind)}’s own player`;
  else if (src?.kind === 'local') meta = `Local files · ${fmtTime(src.duration)} · everyone plays their own copy`;
  else if (src?.kind === 'torrent') {
    const t = torrentStats?.infoHash === src.infoHash ? torrentStats : null;
    meta = t ? `Torrent · ${t.progress}% downloaded · ${t.peers} peer${t.peers === 1 ? '' : 's'} · ${fmtSize(t.down) || '0 B'}/s · streamed from the host`
      : 'Torrent · finding peers… · streamed from the host';
  }
  if (S.screen) meta = `${S.screen.by === clientId ? 'You’re' : `${S.screen.name} is`} sharing a screen${src ? ' · the video waits, paused' : ''}`;
  $('nowMeta').textContent = meta;
}

function updateUi() {
  const st = S.state;
  const d = currentDuration();
  const t = player && !playerError && player.isReady() ? player.time() : sync.expected();
  const playing = intendPlaying();
  const playIcon = playing ? 'pause' : 'play';
  if ($('playBtn').dataset.icon !== playIcon) {
    $('playBtn').dataset.icon = playIcon;
    for (const b of [$('playBtn'), $('centerPlay')]) {
      setIcon(b, playIcon);
      b.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    }
  }
  $('playBtn').setAttribute('aria-disabled', String(!canControl()));
  $('timeNow').textContent = fmtTime(t);
  $('timeDur').textContent = Number.isFinite(d) ? fmtTime(d) : d === Infinity ? 'LIVE' : '0:00';
  if (!scrubbing && Number.isFinite(d) && d > 0) {
    seekEl.value = Math.round((t / d) * 1000);
    seekWrap.style.setProperty('--p', String(Math.min(1, t / d)));
    const be = player?.bufferedEnd?.() || 0;
    seekWrap.style.setProperty('--buf', `${Math.min(100, (be / d) * 100)}%`);
  } else if (!Number.isFinite(d)) {
    seekWrap.style.setProperty('--p', '0');
    seekWrap.style.setProperty('--buf', '0%');
  }
  seekEl.disabled = !Number.isFinite(d);

  // Sync chip + waiting banner
  const waiting = st?.waitingFor || [];
  let badge = null;
  if (!S.source || !st) badge = null;
  else if (playing && !st.running && waiting.length) badge = ['warn', 'Waiting…'];
  else if (st.running) {
    const drift = Math.abs(sync.drift() || 0);
    badge = drift < 1 ? ['ok', 'In sync'] : ['warn', narrow.matches ? 'Sync now' : 'Catching up · Sync now'];
  } else badge = ['info', st.action === 'pause' && st.by ? `Paused by ${st.by}` : 'Paused'];
  const key = badge ? badge.join('|') : '';
  const el = $('syncBadge');
  const title = syncTitle();
  if (el.title !== title) el.title = title;
  if (el.dataset.key !== key) {
    el.dataset.key = key;
    el.classList.toggle('hidden', !badge);
    // The chip sits inside a full-height (44px) button so it's easy to hit.
    if (badge) el.replaceChildren(h('span', { class: `pc pc--${badge[0]}` }, icon(CHIP_ICON[badge[0]]), badge[1]), h('span', { class: 'sr-only', text: ' — sync me now' }));
  }
  const banner = $('waitBanner');
  if (S.source && playing && !st.running && waiting.length) {
    const names = waiting.map((w) => (w.id === clientId ? 'you' : w.name));
    const list = names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');
    const reason = waiting.every((w) => w.reason === 'loading') ? 'to load' : 'to buffer';
    banner.replaceChildren(h('span', { class: 'chip', text: 'Hold' }), h('span', { class: 'spinner' }), h('span', { text: `Waiting for ${list} ${reason}…` }));
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  if (player && !playerError) subs.render(player.time());
}
setInterval(updateUi, 200);

// ---------- sync now & drift ----------

// "0.4 s behind" / "1.2 s ahead" / "in sync"; '' when unknown.
function driftText(d) {
  if (d == null || !Number.isFinite(d)) return '';
  if (Math.abs(d) < 0.3) return 'in sync';
  return `${Math.abs(d).toFixed(1)} s ${d < 0 ? 'behind' : 'ahead'}`;
}

function syncTitle() {
  const d = S.state?.running && !playerError ? sync.drift() : null;
  const where = d == null ? '' : Math.abs(d) < 0.3 ? 'You’re in sync. '
    : `You’re ${Math.abs(d).toFixed(1)} s ${d < 0 ? 'behind' : 'ahead of'} the room. `;
  return `${where}Click (or press S) to sync with the room now`;
}

let syncing = false;
async function syncNow() {
  if (!S.source || !player || playerError) return toast('Nothing is playing yet.', '', 2000);
  if (syncing) return;
  syncing = true;
  try {
    await clock.sync(5);
  } finally {
    syncing = false;
  }
  if (sync.resync()) toast('Synced with the room', 'good', 1500);
  else toast('Still loading — you’ll sync as soon as it’s ready.', '', 2500);
}
$('syncBadge').onclick = syncNow;

// Everyone sees how far each person is from the room (sent every 2 s while playing).
let driftSent;
setInterval(() => {
  if (!S.joined || !socket.connected) return;
  const d = S.state?.running && !document.hidden && !playerError ? sync.drift() : null;
  const v = d == null ? null : Math.round(d * 10) / 10;
  if (v === null && driftSent === null) return;
  driftSent = v;
  socket.emit('drift', { d: v });
}, 2000);
socket.on('connect', () => { driftSent = undefined; });

const drifts = new Map();
socket.on('drifts', (map) => {
  drifts.clear();
  for (const [id, d] of Object.entries(map || {})) drifts.set(id, d);
  // Update in place so the People list (sliders, the two-click remove) isn't rebuilt.
  document.querySelectorAll('[data-drift]').forEach((el) => { el.textContent = driftText(drifts.get(el.dataset.drift)); });
});

// ---------- torrents ----------

socket.on('torrent:stats', (t) => {
  torrentStats = t;
  if (S.source?.kind === 'torrent' && !S.screen) renderNowPlaying();
});

// Many torrent files (MKV with AC3/DTS sound) play picture-only in browsers. Chrome counts
// decoded audio bytes: none after a few seconds of playing means no sound for you.
let soundChecked = '';
setInterval(() => {
  const v = player?.video;
  if (S.source?.kind !== 'torrent' || !v || soundChecked === playerKey || v.paused || v.currentTime < 6) return;
  if (typeof v.webkitAudioDecodedByteCount !== 'number') return;
  soundChecked = playerKey;
  if (v.webkitAudioDecodedByteCount === 0 && !v.muted) {
    toast('No sound? This file’s audio format (often AC3 or DTS in MKV files) doesn’t play in browsers. If the torrent has another version of the video, pick that one in Media.', 'error', 12000);
  }
}, 2000);

// ---------- screen sharing ----------
// One person at a time. Their screen covers the player for everyone; the room's video
// waits, paused, underneath.

let shownStream = null;
function renderScreen() {
  const on = Boolean(S.screen);
  const mine = S.screen?.by === clientId;
  stageEl.classList.toggle('sharing', on);
  $('screenLayer').classList.toggle('hidden', !on);
  $('emptyState').classList.toggle('hidden', Boolean(S.source || on));
  stageEl.classList.toggle('no-src', !S.source && !on);
  const v = $('screenVideo');
  const stream = on ? screen.stream() : null;
  if (stream !== shownStream) {
    shownStream = stream;
    v.srcObject = stream;
    setScreenVolume();
    if (stream) playScreen();
  }
  $('shareChip').classList.toggle('hidden', !on);
  if (on) {
    const text = mine ? 'You’re sharing your screen' : `${S.screen.name} is sharing`;
    if ($('shareChip').dataset.text !== text) {
      $('shareChip').dataset.text = text;
      $('shareChip').replaceChildren(chip('info', text));
    }
  }
  $('shareStopBtn').classList.toggle('hidden', !(mine || (on && isOwner())));
  const sup = screenSupport();
  const btn = $('shareBtn');
  setIcon(btn, mine ? 'stop' : 'screen', mine ? 'Stop sharing' : 'Share your screen');
  btn.className = `btn btn--s file-btn ${mine ? 'btn--bad' : 'btn--info'}`;
  btn.disabled = Boolean(on && !mine && !isOwner());
  if (on && !mine && isOwner()) setIcon(btn, 'stop', `Stop ${S.screen.name}’s share`);
  $('shareHint').textContent = on && !mine ? `${S.screen.name} is sharing their screen. One person can share at a time.`
    : !sup.secure ? 'Screen sharing needs a secure link: open the room with the public (https) invite link, or on the host PC.'
      : !sup.share ? 'Screen sharing works from a computer (Chrome, Edge or Firefox), not from phones.'
        : 'Show everyone a browser tab, a window or your whole screen, for anything Watchparty can’t stream. The video pauses while you share. For sound, tick “Share tab audio” (or “Share system audio”) in the box that pops up.';
  document.querySelectorAll('[data-share-screen]').forEach((b) => b.classList.toggle('hidden', !sup.share));
  if ($('nowMeta').dataset.screen !== String(S.screen?.sid || '')) {
    $('nowMeta').dataset.screen = String(S.screen?.sid || '');
    renderNowPlaying();
  }
  renderStageMessage();
}

// The shared screen's sound follows your volume; your own share stays silent (no echo).
function setScreenVolume() {
  const v = $('screenVideo');
  v.volume = Math.min(1, volume);
  v.muted = muted || screen.sharing || screenNeedsClick;
}

// Browsers may block sound until the page is clicked: start muted then, unmute on the next click.
function playScreen() {
  const v = $('screenVideo');
  v.play().catch(() => {
    screenNeedsClick = true;
    setScreenVolume();
    v.play().catch(() => {});
    if (screen.sharing) return;
    toast('Click anywhere to hear the shared screen', '', 5000);
    document.addEventListener('pointerdown', () => {
      screenNeedsClick = false;
      setScreenVolume();
      v.play().catch(() => {});
    }, { once: true, capture: true });
  });
}

async function toggleShare() {
  if (screen.sharing) return screen.stop();
  if (S.screen) {
    if (isOwner()) return socket.emit('screen:stop');
    return toast(`${S.screen.name} is already sharing their screen.`);
  }
  const sup = screenSupport();
  if (!sup.share) {
    return toast(sup.secure ? 'Screen sharing works from a computer (Chrome, Edge or Firefox).'
      : 'Screen sharing needs a secure link: open the room with the public (https) invite link, or on the host PC.', 'error', 7000);
  }
  if (!canControl()) return toast('Only the room owner can share their screen right now.', 'error');
  try {
    await screen.start();
    toast('You’re sharing your screen with everyone', 'good');
  } catch (e) {
    if (e.name === 'NotAllowedError' || e.name === 'AbortError') return; // closed the picker
    toast(e.message || 'Couldn’t share your screen.', 'error', 6000);
  }
}
$('shareBtn').onclick = toggleShare;
$('shareStopBtn').onclick = () => (screen.sharing ? screen.stop() : socket.emit('screen:stop'));
document.querySelectorAll('[data-share-screen]').forEach((b) => { b.onclick = toggleShare; });
// The shared picture covers the shield: double-click still means fullscreen, a tap shows the controls.
$('screenLayer').addEventListener('dblclick', toggleFullscreen);
$('screenLayer').addEventListener('click', (e) => {
  if (e.pointerType === 'touch' || !hoverable.matches) showUi(3000);
});
// "Connecting…" turns into "can't connect" after a while, so look again now and then.
setInterval(() => { if (S.screen && !screen.sharing) renderScreen(); }, 1000);

// ---------- keep the screen awake ----------
// Phones and laptops dim and lock while a video plays with nobody touching them. The
// browser drops the lock when the tab is hidden, so it's asked for again on return.
// Needs https or localhost; elsewhere this quietly does nothing.
let wakeLock = null;
let wakeWanted = false;
let wakeAsking = false;
async function updateWakeLock() {
  wakeWanted = Boolean((S.state?.running || S.screen) && !document.hidden);
  if (!('wakeLock' in navigator) || wakeAsking) return;
  if (wakeWanted && !wakeLock) {
    wakeAsking = true;
    try {
      const l = await navigator.wakeLock.request('screen');
      l.addEventListener('release', () => { if (wakeLock === l) wakeLock = null; });
      wakeLock = l;
    } catch { /* refused (battery saver, no https): try again on the next check */ }
    wakeAsking = false;
    if (!wakeWanted) updateWakeLock();
  } else if (!wakeWanted && wakeLock) {
    const l = wakeLock;
    wakeLock = null;
    l.release().catch(() => {});
  }
}
setInterval(updateWakeLock, 2000);
document.addEventListener('visibilitychange', updateWakeLock);

// ---------- chat ----------

let unread = 0;
const chatLog = $('chatLog');

function scrollChat(force) {
  const nearBottom = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 120;
  if (force || nearBottom) chatLog.scrollTop = chatLog.scrollHeight;
}

function linkify(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer', text: m[0] }));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const EMOJI_ONLY = /^(\p{Extended_Pictographic}|\p{Emoji_Component}|‍|️|\s){1,12}$/u;

// Room activity (play, pause, skips, picks…) arrives as system lines; kind picks the icon.
const SYS_ICON = { play: 'play', pause: 'pause', seek: 'skip', source: 'film', subs: 'captions', screen: 'screen' };

function renderChat(msg, bulk = false) {
  if (msg.system) {
    chatLog.append(h('div', { class: `chat-sys${msg.kind ? ` chat-sys--${msg.kind}` : ''}`, 'data-id': msg.id },
      SYS_ICON[msg.kind] ? icon(SYS_ICON[msg.kind]) : null, h('span', { text: msg.text })));
  } else {
    const mine = msg.from === clientId;
    const big = !msg.reply && EMOJI_ONLY.test(msg.text) && [...msg.text.replace(/\s/g, '')].length <= 6;
    const time = new Date(msg.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const r = msg.reply;
    const quote = r ? h('button', {
      class: 'chat-quote', type: 'button', style: `--qc:${r.color}`, title: 'Show the original message',
      onclick: () => jumpToMessage(r.id),
    }, h('b', { text: r.from === clientId ? 'You' : r.name }), h('span', { text: r.text })) : null;
    const name = mine ? 'You' : msg.name;
    // The member colour is a swatch; names stay in the text colour so they're always readable.
    chatLog.append(h('div', { class: `chat-msg${mine ? ' mine' : ''}${big ? ' big-emoji' : ''}`, 'data-id': msg.id },
      h('div', { class: 'chat-meta' }, h('span', { class: 'swatch', style: `background-color:${msg.color}` }), h('b', { text: name }), h('span', { text: time })),
      h('div', { class: 'chat-row' },
        h('div', { class: 'chat-bubble' }, quote, linkify(msg.text)),
        h('button', { class: 'ob ob--plain reply-btn', type: 'button', title: 'Reply', 'aria-label': `Reply to ${name}`, onclick: () => startReply(msg) }, icon('reply')))));
  }
  while (chatLog.children.length > 300) chatLog.firstChild.remove();
  if (!bulk) {
    scrollChat(msg.from === clientId);
    const chatVisible = tabIsOpen('chat');
    if ((!chatVisible || document.hidden) && !msg.system) {
      unread++;
      $('chatBadge').textContent = unread;
      $('chatBadge').classList.remove('hidden');
    }
  }
}
socket.on('chat', (msg) => renderChat(msg));
// Quick skips by the same person update one line instead of adding new ones.
socket.on('chat:edit', ({ id, text } = {}) => {
  const el = chatLog.querySelector(`.chat-sys[data-id="${CSS.escape(String(id))}"] span`);
  if (el) el.textContent = text;
});

// ----- replies (like WhatsApp / Telegram) -----
let replyTo = null;
function startReply(msg) {
  replyTo = msg;
  const mine = msg.from === clientId;
  $('replyBar').style.setProperty('--qc', msg.color);
  $('replySwatch').style.backgroundColor = msg.color;
  $('replyName').textContent = `Replying to ${mine ? 'yourself' : msg.name}`;
  $('replyQuote').textContent = msg.text;
  $('replyBar').classList.remove('hidden');
  chatLog.querySelectorAll('.show-act').forEach((m) => m.classList.remove('show-act'));
  scrollChat(false);
  $('chatInput').focus();
}
function cancelReply() {
  replyTo = null;
  $('replyBar').classList.add('hidden');
}
$('replyCancel').onclick = () => { cancelReply(); $('chatInput').focus(); };
$('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Escape' && replyTo) { e.stopPropagation(); cancelReply(); } });

function jumpToMessage(id) {
  const el = chatLog.querySelector(`.chat-msg[data-id="${CSS.escape(String(id))}"]`);
  if (!el) return toast('That message is no longer in the chat.', '', 2500);
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1600);
}

// Touch: tap a message to show its Reply button, or swipe it to the right to reply.
chatLog.addEventListener('click', (e) => {
  if (hoverable.matches || e.target.closest('a, button')) return;
  const m = e.target.closest('.chat-msg');
  if (!m) return;
  chatLog.querySelectorAll('.show-act').forEach((x) => { if (x !== m) x.classList.remove('show-act'); });
  m.classList.toggle('show-act');
});
let swipe = null;
chatLog.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch') return;
  const m = e.target.closest('.chat-msg');
  swipe = m ? { m, x: e.clientX, y: e.clientY, dx: 0, active: false } : null;
});
chatLog.addEventListener('pointermove', (e) => {
  if (!swipe) return;
  const dx = e.clientX - swipe.x;
  const dy = e.clientY - swipe.y;
  if (!swipe.active) {
    if (Math.abs(dy) > 12) { swipe = null; return; }
    if (dx < 12) return;
    swipe.active = true;
    swipe.m.classList.add('swiping');
  }
  swipe.dx = Math.max(0, Math.min(90, dx));
  swipe.m.style.transform = `translateX(${swipe.dx}px)`;
});
function endSwipe() {
  if (!swipe) return;
  const { m, dx, active } = swipe;
  swipe = null;
  if (!active) return;
  m.classList.remove('swiping');
  m.style.transform = '';
  if (dx > 60) m.querySelector('.reply-btn')?.click();
}
chatLog.addEventListener('pointerup', endSwipe);
chatLog.addEventListener('pointercancel', endSwipe);

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  socket.emit('chat', { text, replyTo: replyTo?.id });
  $('chatInput').value = '';
  cancelReply();
  stopTyping();
});

let typingSent = false;
let typingTimer;
function stopTyping() {
  clearTimeout(typingTimer);
  if (typingSent) socket.emit('typing', false);
  typingSent = false;
}
$('chatInput').addEventListener('input', () => {
  if (!typingSent) socket.emit('typing', true);
  typingSent = true;
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, 2500);
});
const typers = new Map();
socket.on('typing', ({ id, name, typing }) => {
  clearTimeout(typers.get(id)?.timer);
  if (typing) typers.set(id, { name, timer: setTimeout(() => { typers.delete(id); renderTyping(); }, 4000) });
  else typers.delete(id);
  renderTyping();
});
function renderTyping() {
  const names = [...typers.values()].map((t) => t.name);
  $('typing').textContent = !names.length ? '' : names.length === 1 ? `${names[0]} is typing…` : `${names.slice(0, 2).join(' and ')}${names.length > 2 ? ' and others' : ''} are typing…`;
}

const PICKER = '😀 😂 🤣 😊 😍 🥰 😘 😎 🤩 🥳 😏 😅 😭 😢 😱 😮 🤯 😡 🤔 🙄 😴 🤤 😬 🫠 🥺 😇 🤡 💀 👻 👽 🤖 💩 👍 👎 👏 🙌 🙏 💪 🫶 👀 ❤️ 🧡 💛 💚 💙 💜 🖤 💔 🔥 ✨ 💯 🎉 🎊 🍿 🥤 🍕 🍔 🍩 🍺 🍷 🎬 🎮 ⚽ 🏆 ⏰ 💤 ✅ ❌ ❓ ‼️ 🤝 🫡 🤌 👋'.split(' ');
$('emojiGrid').append(...PICKER.map((e) => h('button', {
  type: 'button',
  text: e,
  'aria-label': `Insert ${e}`,
  onclick: () => {
    const input = $('chatInput');
    const pos = input.selectionStart ?? input.value.length;
    input.value = input.value.slice(0, pos) + e + input.value.slice(pos);
    input.focus();
    input.setSelectionRange(pos + e.length, pos + e.length);
  },
})));
$('emojiPickBtn').onclick = () => {
  const open = $('emojiPicker').classList.toggle('hidden') === false;
  $('emojiPickBtn').setAttribute('aria-expanded', String(open));
};

// ---------- people & settings ----------

// While someone drags a volume slider in the list, don't rebuild it under their finger.
let peopleDragging = false;
let peopleDirty = false;
$('peopleList').addEventListener('pointerdown', (e) => { if (e.target.type === 'range') peopleDragging = true; });
document.addEventListener('pointerup', () => {
  if (!peopleDragging) return;
  peopleDragging = false;
  if (peopleDirty) renderPeople();
});

function voiceRow(m) {
  const info = voice.peerInfo(m.id);
  const pct = Math.round(info.volume * 100);
  const label = h('span', { class: 'tm', text: `${pct}%` });
  const slider = rangeEl({
    min: 0, max: 2, value: info.volume, cls: 'range--info',
    title: `${m.name}'s voice volume (only for you) — double-click to reset`, label: `${m.name} voice volume`,
    oninput: (e) => { setPersonVolume(m, Number(e.target.value)); label.textContent = `${Math.round(e.target.value * 100)}%`; },
    ondblclick: (e) => { e.target.value = '1'; syncRange(e.target); setPersonVolume(m, 1); label.textContent = '100%'; },
  });
  let path = null;
  if (info.path === 'server') path = h('span', { class: 'path', text: 'relayed by server' });
  else if (info.path.startsWith('via:')) path = h('span', { class: 'path', text: `via ${S.members.find((x) => x.id === info.path.slice(4))?.name || 'a friend'}` });
  else if (info.path === 'failed') path = chip('warn', 'No direct link');
  else if (info.path === 'connecting') path = h('span', { class: 'path', text: 'connecting…' });
  return h('div', { class: 'person-voice' },
    icon(info.volume === 0 ? 'volume-x' : 'volume'), slider, label, path);
}

function renderPeople() {
  if (peopleDragging) {
    peopleDirty = true;
    return;
  }
  peopleDirty = false;
  const list = $('peopleList');
  const members = [...S.members].sort((a, b) => (b.isOwner - a.isOwner) || (a.joinedAt - b.joinedAt));
  const online = members.filter((m) => m.connected).length;
  $('peopleCount').textContent = online;
  document.querySelectorAll('[data-people-hud]').forEach((el) => { el.textContent = online; });
  const sending = voice.mic && (!voice.ptt || voice.talking);
  // While you talk, show who is actually receiving your voice.
  const spokeLately = sending && Date.now() - (voice.localSpokeAt || 0) < 8000 && Date.now() - (voice.sendingSince || 0) > 6000;
  list.replaceChildren(...members.map((m) => {
    // Status always pairs a colour with an icon and words (light mode has only three status colours).
    const status = [];
    const note = (text, title) => h('span', { text, title });
    if (!m.connected) status.push(note('Offline — reconnecting…'));
    else if (!S.source) status.push(note('Hanging out'));
    else if (m.error) status.push(chip('bad', "Can't play", m.error), note(m.error));
    else if (S.source.kind === 'local' && !m.file) status.push(chip('warn', 'No file yet', 'Hasn’t picked the file yet'));
    else {
      if (S.source.kind === 'local' && m.fileMatch === false) status.push(chip('warn', `Length ${fmtTime(m.file.duration)}`, 'Their file has a different length'));
      if (!m.ready) status.push(chip('warn', 'Loading'));
      else if (m.buffering) status.push(chip('warn', 'Buffering'));
      else status.push(chip('ok', S.source.kind === 'local' && m.fileMatch ? 'File matches' : 'Ready'));
      if (m.route) status.push(note(m.route === 'direct' ? 'direct' : 'via host', m.route === 'direct' ? 'Streams straight from the video site' : 'The site blocked direct streaming, so the host relays it. Their player keeps trying the site and switches back when it can.'));
      if (m.connected) status.push(h('span', { class: 'drift', 'data-drift': m.id, title: 'How far their video is from the room', text: driftText(drifts.get(m.id)) }));
    }
    if (m.noWait) status.push(note('not waited for'));
    if (S.screen?.by === m.id) status.push(chip('info', 'Sharing screen'));
    const isSelf = m.id === clientId;
    if (isSelf && voice.mic && voice.ptt && !voice.talking) status.push(note('Hold V to talk'));
    if (!isSelf && m.connected && voice.mic && hearing[m.id] != null) {
      if (hearing[m.id]) status.push(h('span', { class: 'hears', text: 'hears you', title: 'Your voice is reaching them' }));
      else if (spokeLately) status.push(h('span', { class: 'not-hears', text: 'not getting your voice', title: 'Your voice isn’t reaching them. If it’s nobody, check your mic; if it’s one person, their connection.' }));
    }

    const actions = [];
    if (m.id === clientId) {
      actions.push(h('button', { class: 'btn btn--icon btn--s btn--ghost', type: 'button', title: 'Change your name', 'aria-label': 'Change your name', onclick: () => openNameModal('rename') }, icon('pencil')));
    }
    if (isOwner() && m.id !== clientId) {
      const ghost = 'btn btn--icon btn--s btn--ghost';
      const kickIcon = () => icon('ban');
      actions.push(
        h('button', { class: ghost, type: 'button', title: m.noWait ? 'Wait for them again' : "Don't wait for them when they buffer", 'aria-label': m.noWait ? `Wait for ${m.name} again` : `Don't wait for ${m.name}`, onclick: () => socket.emit('member', { id: m.id, action: 'nowait' }) }, icon(m.noWait ? 'clock' : 'skip')),
        h('button', { class: ghost, type: 'button', title: 'Make room owner', 'aria-label': `Make ${m.name} the room owner`, onclick: () => socket.emit('member', { id: m.id, action: 'owner' }) }, icon('crown')),
        h('button', {
          class: ghost,
          type: 'button',
          title: 'Remove from room',
          'aria-label': `Remove ${m.name} from the room`,
          onclick: (e) => {
            const b = e.currentTarget;
            if (b.dataset.armed) return socket.emit('member', { id: m.id, action: 'kick' });
            // Two clicks to remove; no confirm() dialogs.
            b.dataset.armed = '1';
            b.className = 'btn btn--s btn--bad';
            b.textContent = 'Remove?';
            setTimeout(() => { delete b.dataset.armed; b.className = ghost; b.replaceChildren(kickIcon()); }, 3000);
          },
        }, kickIcon()),
      );
    }
    const isMe = m.id === clientId;
    const speaking = isMe ? voice.localSpeaking : voice.peerInfo(m.id).speaking;
    return h('li', { class: `pcard person${m.connected ? '' : ' offline'}` },
      h('div', { class: `avatar-wrap${speaking ? ' speaking' : ''}`, 'data-voice': m.id, 'aria-hidden': 'true' },
        h('div', { class: 'avatar', style: `background-color:${m.color}` }, (m.name[0] || '?').toUpperCase()),
        m.connected ? h('span', { class: `mic-dot${m.mic ? ' on' : ''}`, title: m.mic ? (m.ptt ? 'Push to talk' : 'Mic on') : 'Mic off' }, icon(m.mic ? 'mic' : 'mic-off')) : null),
      h('div', { class: 'person-main' },
        h('div', { class: 'person-name' },
          h('span', { class: 'who', text: `${m.name}${isMe ? ' (you)' : ''}` }),
          m.isOwner ? h('span', { class: 'owner-tag', title: 'Room owner' }, icon('crown'), h('span', { class: 'sr-only', text: 'Room owner' })) : null,
          m.connected && m.mic ? h('span', { class: 'sr-only', text: m.ptt ? 'Push to talk' : 'Mic on' }) : null),
        h('div', { class: 'person-status' }, status),
        !isMe && m.connected ? voiceRow(m) : null),
      actions.length ? h('div', { class: 'person-actions' }, actions) : null);
  }));
}

function renderSettings() {
  const owner = isOwner();
  for (const b of $('controlMode').querySelectorAll('button')) {
    b.setAttribute('aria-pressed', String(b.dataset.mode === S.settings.controlMode));
    b.disabled = !owner;
  }
  setOn($('waitForAll'), S.settings.waitForAll);
  $('waitForAll').disabled = !owner;
  setOn($('lockRoom'), S.settings.locked);
  $('lockRoom').disabled = !owner;
  document.querySelectorAll('[data-lock-mark]').forEach((el) => el.classList.toggle('hidden', !S.settings.locked));
  const o = S.members.find((m) => m.id === S.ownerId);
  $('settingsHint').textContent = owner
    ? 'You are the room owner. You can also remove people or skip waiting for someone from the list below.'
    : `Only the owner${o ? ` (${o.name})` : ''} can change these.`;
}
$('controlMode').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (b && b.getAttribute('aria-pressed') !== 'true') socket.emit('settings', { controlMode: b.dataset.mode });
});
$('waitForAll').onclick = () => socket.emit('settings', { waitForAll: !isOn($('waitForAll')) });
$('lockRoom').onclick = () => socket.emit('settings', { locked: !isOn($('lockRoom')) });

// ---------- voice chat ----------

// Per-person volumes are remembered by name (client ids change between sessions).
const volKey = (m) => `wp.voiceVol.${m.name.toLowerCase()}`;

// When someone renames, carry the volume you set for them over to their new name.
const knownNames = new Map();
function carryVoiceVolumes() {
  for (const m of S.members) {
    const old = knownNames.get(m.id);
    knownNames.set(m.id, m.name);
    if (m.id === clientId || !old || old.toLowerCase() === m.name.toLowerCase()) continue;
    const v = store.get(`wp.voiceVol.${old.toLowerCase()}`);
    if (v != null && store.get(volKey(m)) == null) store.set(volKey(m), v);
  }
}

function applyVoiceMembers() {
  carryVoiceVolumes();
  for (const m of S.members) {
    if (m.id === clientId) continue;
    const v = Number(store.get(volKey(m), '1'));
    if (voice.peerInfo(m.id).volume !== v) voice.setPeerVolume(m.id, Number.isFinite(v) ? v : 1);
  }
  voice.setMembers(S.members);
}

function setPersonVolume(m, v) {
  voice.setPeerVolume(m.id, v);
  store.set(volKey(m), String(v));
}

const support = voiceSupport();
const needSecure = () => toast('The microphone only works on a secure link — open the room with the public (https) invite link, or on the host PC.', 'error', 7000);
function micError(e) {
  const blocked = e.name === 'NotAllowedError' || e.name === 'SecurityError';
  const missing = e.name === 'NotFoundError' || e.name === 'OverconstrainedError';
  const busy = e.name === 'NotReadableError' || e.name === 'AbortError';
  toast(blocked
    ? 'Microphone access was blocked. Click the lock / mic icon in the address bar, allow the microphone, then try again.'
    : busy ? 'Your microphone is busy or unavailable. Close other apps using it (or pick another mic in People › Voice chat).'
      : missing ? 'No microphone was found on this device.' : `Couldn't turn on the mic: ${e.message}`, 'error', 7000);
}

async function toggleMic() {
  if (!support.mic) return needSecure();
  try {
    await voice.setMic(!voice.mic);
    toast(voice.mic ? 'Mic on — everyone can hear you' : 'Mic off', voice.mic ? 'good' : '', 2000);
  } catch (e) {
    micError(e);
  }
  renderVoiceControls();
}

// Push to talk: the first press switches the mic on (asking permission once), then you
// talk only while V or the mic button is held.
let pttHeld = false;
async function talkStart() {
  if (pttHeld) return;
  pttHeld = true;
  if (!voice.mic) {
    if (!support.mic) {
      pttHeld = false;
      return needSecure();
    }
    try {
      await voice.setMic(true);
    } catch (e) {
      pttHeld = false;
      micError(e);
      return renderVoiceControls();
    }
  }
  voice.setTalking(pttHeld);
  renderVoiceControls();
}
function talkEnd() {
  if (!pttHeld && !voice.talking) return;
  pttHeld = false;
  voice.setTalking(false);
  renderVoiceControls();
}
window.addEventListener('blur', talkEnd);
document.addEventListener('visibilitychange', () => { if (document.hidden) talkEnd(); });

for (const b of [$('micBtn'), $('micBtn2')]) {
  let pressAt = 0;
  b.addEventListener('click', () => { if (!voice.ptt) toggleMic(); });
  b.addEventListener('pointerdown', (e) => {
    if (!voice.ptt || e.button !== 0) return;
    e.preventDefault();
    pressAt = Date.now();
    b.setPointerCapture?.(e.pointerId);
    talkStart();
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    b.addEventListener(ev, () => {
      if (!voice.ptt || !pressAt) return;
      // A quick click in push-to-talk sends nothing; say so instead of looking "on".
      if (ev === 'pointerup' && Date.now() - pressAt < 350) toast('Push to talk is on: hold the button (or V) while you speak.', '', 3500);
      pressAt = 0;
      talkEnd();
    });
  }
  b.addEventListener('contextmenu', (e) => { if (voice.ptt) e.preventDefault(); }); // long-press on phones
}
$('micOffBtn').onclick = async () => {
  talkEnd();
  await voice.setMic(false);
  toast('Mic off', '', 2000);
};
$('micBtn').dataset.voice = clientId; // lights up while you talk

$('micMode').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-mode]');
  if (!b || b.getAttribute('aria-pressed') === 'true') return;
  const ptt = b.dataset.mode === 'ptt';
  store.set('wp.micMode', ptt ? 'ptt' : 'open');
  talkEnd();
  // Never jump straight into a live open mic from push-to-talk.
  if (!ptt && voice.mic) await voice.setMic(false);
  voice.setPtt(ptt);
  toast(ptt ? 'Push to talk: hold V or the mic button to talk' : 'Open mic: press the mic button (or V) to turn it on', '', 3500);
});

// ----- choosing the microphone -----

async function renderMicDevice() {
  const id = store.get('wp.micDevice', '');
  let label = 'Default microphone';
  if (id) label = (await voice.listMics()).find((d) => d.deviceId === id)?.label || 'Chosen microphone';
  const btn = $('micDevBtn');
  if (btn.dataset.label === label) return;
  btn.dataset.label = label;
  btn.replaceChildren(icon('mic'), h('span', { text: label }));
}

async function buildMicMenu() {
  const menu = $('micDevMenu');
  const cur = store.get('wp.micDevice', '');
  // Chrome adds "default"/"communications" aliases; before permission it lists one blank entry.
  const mics = (await voice.listMics()).filter((d) => d.deviceId && d.deviceId !== 'default');
  const pick = (id) => async () => {
    closeMenus();
    if (id === cur) return;
    store.set('wp.micDevice', id);
    try {
      await voice.setDevice(id);
      if (voice.mic) toast('Microphone switched', 'good', 1500);
    } catch (e) {
      micError(e);
    }
    renderMicDevice();
  };
  menu.replaceChildren(menuLabel('Microphone (only you)'), opt('Default microphone', !cur, pick('')),
    ...mics.map((d, i) => opt(d.label || `Microphone ${i + 1}`, cur === d.deviceId, pick(d.deviceId))));
  if (!mics.length || mics.some((d) => !d.label)) menu.append(menuNote('Turn your mic on once to see the names of your microphones.'));
  if (!menu.classList.contains('hidden')) menu.querySelector('button')?.focus({ preventScroll: true });
}
$('micDevBtn').onclick = () => toggleMenu('micDevBtn', 'micDevMenu', buildMicMenu);

let voiceVol = Number(store.get('wp.voiceVol', '1'));
if (!Number.isFinite(voiceVol)) voiceVol = 1;
let voiceMuteAll = store.get('wp.voiceMuteAll', '0') === '1';
voice.setMasterVolume(voiceVol);
voice.setMuteAll(voiceMuteAll);

function setMasterVoice(v) {
  voiceVol = v;
  voice.setMasterVolume(v);
  store.set('wp.voiceVol', String(v));
  renderVoiceControls();
}
function setMuteAllVoices(on) {
  voiceMuteAll = on;
  voice.setMuteAll(on);
  store.set('wp.voiceMuteAll', on ? '1' : '0');
  renderVoiceControls();
}
$('voiceVol').addEventListener('input', (e) => setMasterVoice(Number(e.target.value)));
$('voiceMuteAll').onclick = () => setMuteAllVoices(!voiceMuteAll);

function renderVoiceControls() {
  const on = voice.mic;
  const ptt = voice.ptt;
  const live = ptt ? voice.talking : on; // actually sending your voice
  for (const b of [$('micBtn'), $('micBtn2')]) {
    b.setAttribute('aria-pressed', String(live));
    b.disabled = !support.rtc;
    b.title = !support.mic ? 'The mic needs the public (https) link'
      : ptt ? 'Hold to talk (or hold V)' : `${on ? 'Turn mic off' : 'Turn mic on'} (V)`;
  }
  $('micBtn').setAttribute('aria-label', ptt ? 'Hold to talk' : 'Microphone');
  $('micBtn').classList.toggle('ptt-hold', ptt);
  $('micBtn').classList.toggle('ptt-idle', Boolean(ptt && on && !live));
  $('micLevelBox').classList.toggle('hidden', !on);
  const silent = Boolean(live && voice.micSilent);
  $('micWarn').classList.toggle('hidden', !silent);
  if (silent) {
    $('micWarn').querySelector('p').textContent = voice.micMuted
      ? 'Your device or browser has muted your microphone. Try:'
      : 'We can’t hear anything from your microphone, so nobody else can either. Try:';
  }
  $('micBtn').classList.toggle('speaking', Boolean(on && voice.localSpeaking));
  const key = `${live}|${ptt}`;
  if ($('micBtn').dataset.icon !== key) {
    $('micBtn').dataset.icon = key;
    setIcon($('micBtn'), live ? 'mic' : 'mic-off');
    setIcon($('micBtn2'), live ? 'mic' : 'mic-off', ptt ? (live ? 'Talking…' : 'Hold to talk') : live ? 'Mic on' : 'Turn mic on');
    $('micBtn2').className = `btn btn--s${live ? '' : ' btn--ghost'}${ptt ? ' ptt-hold' : ''}`;
  }
  $('micOffBtn').classList.toggle('hidden', !(ptt && on));
  for (const b of $('micMode').querySelectorAll('button')) b.setAttribute('aria-pressed', String((b.dataset.mode === 'ptt') === ptt));
  $('voiceVol').value = String(voiceVol);
  syncRange($('voiceVol'));
  $('voiceVolLabel').textContent = voiceMuteAll ? 'muted' : `${Math.round(voiceVol * 100)}%`;
  setOn($('voiceMuteAll'), voiceMuteAll);
  if (!support.rtc) $('voiceHint').textContent = 'This browser does not support voice chat.';
  else if (!support.mic) $('voiceHint').textContent = 'You can hear others here, but your mic needs a secure link: open the room with the public (https) invite link.';
}

// ----- is your voice getting out? -----

// Which listeners are receiving your voice (from the server, while your mic is on).
let hearing = {};
socket.on('voice:hearing', (map) => {
  hearing = map && typeof map === 'object' ? map : {};
  scheduleVoiceUi();
});

// Your own mic level, and a warning when the mic delivers pure silence. That happens on
// laptops with the mic-mute key on, Windows mic privacy off, or a dead default input:
// the browser still says the mic works, it just sends nothing.
let warnedSilent = false;
setInterval(() => {
  const live = voice.mic && (!voice.ptt || voice.talking);
  if (tabIsOpen('people')) {
    $('micMeter').style.setProperty('--p', live ? String(Math.min(1, Math.sqrt(voice.localLevel || 0) * 2.2)) : '0');
  }
  const silent = live && voice.micSilent;
  if (silent !== !$('micWarn').classList.contains('hidden')) {
    renderVoiceControls();
    if (silent && !warnedSilent) {
      warnedSilent = true;
      toast('We can’t hear anything from your microphone. See People › Voice chat for fixes.', 'error', 7000);
    }
  }
  if (!voice.mic) warnedSilent = false;
}, 150);

// Steps to the next microphone on this device and checks it again.
$('micNextBtn').onclick = async () => {
  const mics = (await voice.listMics()).filter((d) => d.deviceId && d.deviceId !== 'default');
  if (mics.length < 2) {
    if (store.get('wp.micDevice', '')) {
      store.set('wp.micDevice', '');
      try {
        await voice.setDevice('');
        toast('Switched back to the default microphone', 'good', 3000);
      } catch (e) {
        micError(e);
      }
      renderMicDevice();
      return renderVoiceControls();
    }
    return toast('This device only has one microphone. Check the mute key and Windows privacy settings.', '', 6000);
  }
  const cur = voice.activeDeviceId;
  const next = mics[(mics.findIndex((d) => d.deviceId === cur) + 1) % mics.length];
  store.set('wp.micDevice', next.deviceId);
  try {
    await voice.setDevice(next.deviceId);
    toast(`Now using: ${next.label || 'another microphone'}`, 'good', 3000);
  } catch (e) {
    micError(e);
  }
  renderMicDevice();
  renderVoiceControls();
};

// Voice state changes (links, routes, sound unlocked) re-render at most ~3×/s.
let voiceUiTimer = null;
let unlockToastShown = false;
function scheduleVoiceUi() {
  if (voiceUiTimer) return;
  voiceUiTimer = setTimeout(() => {
    voiceUiTimer = null;
    renderVoiceControls();
    renderPeople();
    renderMicDevice();
    if (voice.needsUnlock && !unlockToastShown) {
      unlockToastShown = true;
      toast('Click anywhere on the page to hear voice chat', '', 6000);
    }
  }, 300);
}
voice.deviceId = store.get('wp.micDevice', '');
voice.setPtt(store.get('wp.micMode', 'open') === 'ptt');
renderVoiceControls();
renderMicDevice();

// ---------- tabs ----------

const tabs = [...document.querySelectorAll('.tab')];
const tabIsOpen = (name) => document.getElementById(`tab-${name}`).getAttribute('aria-selected') === 'true';
function openTab(name, focus = false) {
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    if (on && focus) t.focus();
  }
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
  if (name === 'chat') {
    unread = 0;
    $('chatBadge').classList.add('hidden');
    scrollChat(true);
  }
  if (name === 'history') {
    trackHistory(true);
    renderHistory();
  }
}
for (const t of tabs) {
  t.onclick = () => openTab(t.dataset.tab);
  // Arrow keys move between tabs (WAI-ARIA tabs pattern).
  t.onkeydown = (e) => {
    const i = tabs.indexOf(t);
    const next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null;
    if (next == null) return;
    e.preventDefault();
    openTab(tabs[(next + tabs.length) % tabs.length].dataset.tab, true);
  };
}
document.querySelectorAll('[data-open-media]').forEach((b) => {
  b.onclick = () => {
    openTab('media');
    const target = b.dataset.openMedia === 'file' ? $('fileCard') : $('linkCard');
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (b.dataset.openMedia === 'link') $('linkInput').focus();
  };
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && tabIsOpen('chat')) {
    unread = 0;
    $('chatBadge').classList.add('hidden');
  }
});

// ---------- media: stream from a website ----------

let lastPageUrl = '';
let lastPageTitle = '';

function setFindStatus(text, { spin = false, error = false } = {}, el = $('findStatus')) {
  el.className = `find-status${error ? ' error' : ''}`;
  el.replaceChildren(...(spin ? [h('span', { class: 'spinner' })] : []), ...(error ? [icon('danger')] : []), h('span', { text }));
}

function renderResults(candidates, list = $('results')) {
  list.replaceChildren(...candidates.map((c) => {
    const meta = [c.host, c.how];
    const info = c.info || {};
    if (info.qualities?.length) meta.push(info.qualities.map((q) => `${q}p`).join(' / '));
    if (info.duration) meta.push(fmtTime(info.duration));
    if (info.live) meta.push('LIVE');
    const warns = [];
    if (info.encrypted) warns.push(chip('bad', 'DRM — will not play'));
    if (info.ok === false) warns.push(chip('warn', `Couldn't open${info.status ? ` (HTTP ${info.status})` : ''}`, 'It may not play'));
    if (info.unlikely) warns.push(chip('warn', 'Browsers usually can’t play this format'));
    const torrent = c.type === 'torrent';
    return h('li', { class: 'pcard result' },
      h('div', { class: 'result-head' },
        h('span', { class: 'pc pc--info', text: c.type === 'file' ? 'video' : isEmbedKind(c.type) ? siteName(c.type) : c.type }),
        h('span', { class: 'result-label', title: torrent ? c.label : c.url, text: c.label })),
      h('div', { class: 'result-meta' }, h('span', { text: meta.filter(Boolean).join(' · ') }), ...warns),
      h('div', { class: 'result-actions' },
        h('button', { class: 'btn btn--s', type: 'button', onclick: () => pickCandidate(c) }, icon('play'), 'Play for all'),
        h('button', {
          class: 'btn btn--s btn--ghost', type: 'button', text: torrent ? 'Copy magnet' : 'Copy URL',
          onclick: async () => { await copyText(torrent ? c.magnet : c.url); toast(torrent ? 'Magnet link copied' : 'Media URL copied'); },
        })));
  }));
}

// The page's own subtitle files travel with the pick.
let linkSubs = [];

const mergeSubs = (a, b = []) => [...new Map([...a, ...b].map((s) => [s.url, s])).values()];

// "Subtitles: English, Spanish…" under the results of a page (or a torrent).
function renderSubsFound(subtitles, el = $('pageExtras')) {
  if (!subtitles.length) return el.replaceChildren();
  const names = [...new Set(subtitles.map((s) => s.label))];
  el.replaceChildren(
    chip('info', `Subtitles: ${names.slice(0, 4).join(', ')}${names.length > 4 ? ` +${names.length - 4}` : ''}`),
    h('span', { class: 'hint', text: 'They come along when you press Play for all.' }));
}

function pickCandidate(c) {
  if (!canControl()) return toast('Only the room owner can change what is playing.', 'error');
  // A torrent's subtitle files are added by the host's Watchparty itself.
  const subtitles = c.type === 'torrent' ? [] : captured.includes(c) ? capturedSubs.filter((s) => s.page === c.page) : linkSubs;
  const title = c.type === 'torrent' ? c.label : c.pageTitle || lastPageTitle || c.label;
  socket.emit('source', { candidate: { ...c, title }, page: c.type === 'torrent' ? '' : c.page || lastPageUrl, subtitles }, (res) => {
    if (res?.ok) toast('Loading for everyone…', 'good');
  });
}

async function resolveLink(url, deep) {
  const res = await fetch(`/api/resolve?url=${encodeURIComponent(url)}&deep=${deep}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not open that link.');
  return data;
}

// A result that is very likely the real video (not an ad clip or a broken link).
const strongResult = (cands) => cands.some((c) => isEmbedKind(c.type) || c.type === 'dash'
  || (c.type === 'hls' && c.info?.ok !== false && !c.info?.encrypted));

const mergeResults = (a, b) => {
  const seen = new Set();
  return [...b, ...a].filter((c) => {
    const k = isEmbedKind(c.type) ? `${c.type}:${c.videoId}` : c.url;
    return seen.has(k) ? false : seen.add(k);
  });
};

let linkResults = [];
let deepDone = false;
let scanning = false;

function noResultsText(deepScanned, browserAvailable) {
  const next = hostInfo?.isHost
    ? 'try “Capture from a window” below.'
    : 'ask the host to use “Capture from a window”.';
  return `No playable video found${deepScanned ? ' even with a deep scan' : ''}. The site may use DRM (Netflix, Prime…), need a login, or only load the video after you click around — ${next}${browserAvailable === false ? ' (Deep scan is unavailable: no Chrome or Edge was found on the host PC.)' : ''}`;
}

function foundText(n, deep) {
  return `Found ${n} video stream${n > 1 ? 's' : ''}${deep ? ' (incl. deep scan)' : ''}. The first one is usually the main video.`;
}

async function runDeepScan(url) {
  scanning = true;
  $('findBtn').disabled = true;
  $('deepBtn').classList.add('hidden');
  setFindStatus(`${linkResults.length ? `Found ${linkResults.length} so far. ` : ''}Deep scanning in a hidden browser — pressing play like a person would (up to ~30 s)…`, { spin: true });
  try {
    const data = await resolveLink(url, 1);
    deepDone = true;
    if (data.pageTitle && !lastPageTitle) lastPageTitle = data.pageTitle;
    linkResults = mergeResults(linkResults, data.candidates);
    linkSubs = mergeSubs(linkSubs, data.subtitles);
    renderSubsFound(linkSubs);
    renderResults(linkResults);
    if (linkResults.length) setFindStatus(foundText(linkResults.length, true));
    else setFindStatus(noResultsText(true, data.browserAvailable), { error: true });
  } catch (err) {
    if (linkResults.length) setFindStatus(`${foundText(linkResults.length, false)} (Deep scan failed: ${err.message})`);
    else setFindStatus(err.message, { error: true });
  } finally {
    scanning = false;
    $('findBtn').disabled = false;
    $('deepBtn').classList.toggle('hidden', deepDone);
  }
}

$('linkForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('linkInput').value.trim();
  if (!url) return $('linkInput').focus();
  if (scanning) return;
  // Magnet links have their own box.
  if (/^magnet:/i.test(url)) {
    setFindStatus('That’s a magnet link: use the “Stream a torrent” box below.', { error: true });
    $('linkInput').value = '';
    if (hostInfo?.isHost) $('magnetInput').value = url;
    $('magnetCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (hostInfo?.isHost) $('magnetInput').focus({ preventScroll: true });
    return;
  }
  scanning = true;
  $('findBtn').disabled = true;
  $('deepBtn').classList.add('hidden');
  $('results').replaceChildren();
  linkResults = [];
  linkSubs = [];
  renderSubsFound(linkSubs);
  deepDone = false;
  lastPageUrl = url;
  lastPageTitle = '';
  setFindStatus('Looking for videos on that page…', { spin: true });
  let data = null;
  try {
    // Quick page scan first so results show up fast…
    data = await resolveLink(url, 0);
    lastPageTitle = data.pageTitle || '';
    linkResults = data.candidates;
    linkSubs = mergeSubs(linkSubs, data.subtitles);
    renderSubsFound(linkSubs);
    renderResults(linkResults);
  } catch (err) {
    scanning = false;
    $('findBtn').disabled = false;
    return setFindStatus(err.message, { error: true });
  }
  scanning = false;
  $('findBtn').disabled = false;
  // …then, unless it already found the real stream, let a hidden browser play the page.
  if (!strongResult(linkResults) && data.browserAvailable) return runDeepScan(url);
  if (linkResults.length) setFindStatus(foundText(linkResults.length, false));
  else setFindStatus(noResultsText(false, data.browserAvailable), { error: true });
  const direct = data.candidates.length === 1 && (data.candidates[0].how === 'direct link' || isEmbedKind(data.candidates[0].type));
  $('deepBtn').classList.toggle('hidden', !data.browserAvailable || direct);
});
$('deepBtn').onclick = () => { if (!scanning && lastPageUrl) runDeepScan(lastPageUrl); };

// ---------- media: magnet links (host PC only) ----------
// The host's Watchparty joins the torrent and streams the picked file to everyone.

let openingTorrent = false;
$('magnetForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('magnetInput').value.trim();
  const status = $('magnetStatus');
  if (!url) return $('magnetInput').focus();
  if (openingTorrent) return;
  if (!/^magnet:\?/i.test(url)) return setFindStatus('Paste a magnet link (it starts with “magnet:?”). Website links go in the box above.', { error: true }, status);
  openingTorrent = true;
  $('magnetBtn').disabled = true;
  $('magnetResults').replaceChildren();
  renderSubsFound([], $('magnetExtras'));
  setFindStatus('Opening the torrent: finding people who share it (can take up to a minute)…', { spin: true }, status);
  try {
    const data = await resolveLink(url, 0);
    renderResults(data.candidates, $('magnetResults'));
    renderSubsFound(data.subtitles || [], $('magnetExtras'));
    const n = data.candidates.length;
    setFindStatus(`The torrent has ${n} video file${n > 1 ? 's' : ''}. The biggest is usually the main video.`, {}, status);
  } catch (err) {
    setFindStatus(err.message, { error: true }, status);
  } finally {
    openingTorrent = false;
    $('magnetBtn').disabled = false;
  }
});

// ---------- media: live capture window (host PC only) ----------
// A real browser window opens on the host PC; streams it loads arrive here as they happen.

let captureActive = false;
let captured = [];
let capturedSubs = []; // subtitle files the window's pages loaded

function setCaptureStatus(text, { spin = false, error = false, live = false } = {}) {
  const el = $('captureStatus');
  el.className = `find-status${error ? ' error' : ''}${live ? ' live' : ''}`;
  el.replaceChildren(...(spin ? [h('span', { class: 'spinner' })] : []), h('span', { text }));
}

function renderCaptureState() {
  if (captureActive) setIcon($('captureBtn'), 'stop', 'Stop');
  else $('captureBtn').textContent = 'Open';
}

const rankOf = (c) => (c.type === 'hls' ? (c.info?.ok === false ? 5 : c.info?.qualities?.length ? 0 : 1) : c.type === 'dash' ? 2 : 3);

$('captureForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (captureActive) {
    socket.emit('capture:stop', null, () => {});
    return;
  }
  const url = $('captureInput').value.trim() || $('linkInput').value.trim();
  $('captureBtn').disabled = true;
  setCaptureStatus('Opening a browser window on this PC…', { spin: true });
  socket.emit('capture:start', { url }, (res) => {
    $('captureBtn').disabled = false;
    if (!res?.ok) setCaptureStatus(res?.error || 'Could not open the capture window.', { error: true });
  });
});

socket.on('capture:state', (st) => {
  captureActive = Boolean(st?.active);
  renderCaptureState();
  if (captureActive) {
    setCaptureStatus(`Capturing — use the browser window that opened: go to the video, close any ads and press play. ${captured.length ? `${captured.length} found so far.` : 'Streams appear below as they load.'}`, { live: true });
  } else {
    setCaptureStatus(captured.length ? `Capture window closed. ${captured.length} stream${captured.length === 1 ? '' : 's'} captured.` : 'Capture window closed.');
  }
});

socket.on('capture:found', (c) => {
  if (c?.type === 'subtitle') {
    if (c.url && !capturedSubs.some((x) => x.url === c.url)) capturedSubs.push(c);
    return;
  }
  if (!c?.url || captured.some((x) => x.url === c.url)) return;
  captured.push(c);
  captured.sort((a, b) => rankOf(a) - rankOf(b));
  renderResults(captured, $('captureResults'));
  if (captureActive) setCaptureStatus(`Capturing — ${captured.length} stream${captured.length === 1 ? '' : 's'} found. Pick one below, or keep browsing.`, { live: true });
  toast(`Captured a ${c.type === 'file' ? 'video' : c.type.toUpperCase()} stream: ${c.label}`, 'good', 2500);
});

// ---------- media: local files ----------

function renderRoomFile() {
  const src = S.source;
  $('roomFileInfo').replaceChildren(src?.kind === 'local'
    ? h('span', {}, 'Room video: ', h('b', { text: src.name }), ` · ${fmtTime(src.duration)}${src.size ? ` · ${fmtSize(src.size)}` : ''}`)
    : h('span', { text: 'The room is not using local files right now.' }));
}

function renderMyFile() {
  const box = $('myFileInfo');
  if (!localFileMeta) return box.replaceChildren();
  const res = player?.video?.videoHeight || localFileMeta.height;
  const parts = [h('span', {}, 'Your file: ', h('b', { text: localFileMeta.name }), ` · ${fmtTime(localFileMeta.duration)} · ${fmtSize(localFileMeta.size)}${res ? ` · ${res}p` : ''}`)];
  const src = S.source;
  if (src?.kind === 'local') {
    const ok = Math.abs(src.duration - localFileMeta.duration) <= 1.5;
    parts.push(ok
      ? chip('ok', 'Matches the room video')
      : chip('warn', 'Different length'),
    h('span', { text: ok ? 'You’re synced.' : `The room video is ${fmtTime(src.duration)}. Sync may drift, so make sure it’s the same cut.` }));
  }
  if (src?.kind !== 'local' || Math.abs(src.duration - localFileMeta.duration) > 1.5) {
    parts.push(h('button', {
      class: 'btn btn--s',
      type: 'button',
      text: 'Start a synced session with this file',
      disabled: !canControl(),
      title: canControl() ? '' : 'Only the room owner can change what is playing',
      onclick: () => socket.emit('source', { kind: 'local', file: localFileMeta }),
    }));
  }
  box.replaceChildren(...parts);
}

async function onLocalFile(file) {
  if (!file) return;
  try {
    const meta = await probeFile(file);
    localFile = file;
    localFileMeta = { name: meta.name, size: meta.size, duration: meta.duration, height: meta.height };
  } catch (e) {
    return toast(e.message, 'error', 6000);
  }
  renderMyFile();
  if (S.source?.kind === 'local') {
    playerKey = '';
    setSource(S.source, S.sourceVersion);
  } else if (canControl()) {
    toast('File ready. Press “Start a synced session” to watch it with the room.');
    openTab('media');
  }
}
$('fileInput').addEventListener('change', (e) => {
  onLocalFile(e.target.files[0]);
  e.target.value = '';
});

// ---------- history (this device only) ----------
// Where you stopped is saved every few seconds, on pause/seek, when the video changes and
// when you leave, so it can be continued later from the History tab with anyone.

let histKey = null;
let histSrc = null;
let lastSavedPos = -1;
const seenWith = new Set(); // other people in the room while this video was on

function trackHistory(force = false) {
  const src = histSrc;
  if (!src || !histKey || !S.state || src !== S.source) return;
  const d = currentDuration();
  if (!Number.isFinite(d) || d <= 0) return; // live streams, or the length isn't known yet
  const pos = Math.max(0, Math.min(d, sync.expected()));
  for (const m of S.members) if (m.connected && m.id !== clientId) seenWith.add(m.name);
  // Not worth remembering until something was actually watched.
  if (pos < 5 && !findEntry(histKey)) return;
  if (!force && Math.abs(pos - lastSavedPos) < 2) return;
  lastSavedPos = pos;
  saveEntry({
    key: histKey,
    title: src.title || 'Untitled',
    videoTitle: src.title || '',
    kind: src.kind,
    replay: replayOf(src),
    pos,
    duration: d,
    finished: pos >= d - Math.max(30, d * 0.05),
    with: [...seenWith].slice(0, 8),
  });
  if (tabIsOpen('history')) renderHistory();
}
setInterval(() => trackHistory(false), 5000);
window.addEventListener('pagehide', () => trackHistory(true));

function historySourceChanged(src, sv) {
  trackHistory(true); // the old video's last position
  histSrc = src;
  histKey = historyKey(src);
  lastSavedPos = -1;
  seenWith.clear();
  if (!src || !histKey) return;
  // Picked something you've watched before: offer to jump to where you stopped.
  const prior = findEntry(histKey);
  if (!prior || prior.finished || prior.pos < 60) return;
  setTimeout(() => {
    if (S.sourceVersion !== sv || !canControl() || Math.abs(sync.expected() - prior.pos) < 30) return;
    toast(`Last time you stopped at ${fmtTime(prior.pos)}.`, '', 12000, [{
      label: `Jump to ${fmtTime(prior.pos)}`,
      onclick: () => (Number.isFinite(currentDuration()) ? seekTo(prior.pos) : control('seek', prior.pos)),
    }]);
  }, 1500);
}

const KIND_LABEL = { youtube: 'YouTube', vimeo: 'Vimeo', stream: 'Website', local: 'File', torrent: 'Torrent' };
let histBusy = null; // key of the entry being reopened

function renderHistory() {
  const list = loadHistory();
  $('historyEmpty').classList.toggle('hidden', list.length > 0);
  $('historyClear').classList.toggle('hidden', !list.length);
  $('historyList').replaceChildren(...list.map((e) => {
    const pct = e.duration ? Math.min(1, e.pos / e.duration) : 0;
    const when = new Date(e.updatedAt).toLocaleDateString([], { day: 'numeric', month: 'short' });
    const torrentGuest = e.kind === 'torrent' && !hostInfo?.isHost;
    const busy = histBusy === e.key;
    const why = !canControl() ? 'Only the room owner can change what is playing'
      : torrentGuest ? 'Only the computer running Watchparty can open torrents' : '';
    const label = busy ? 'Opening…' : e.finished ? 'Watch again' : 'Continue for everyone';
    // Entries saved before web series were removed may still have a show title.
    const title = e.videoTitle || e.title;
    return h('li', { class: 'pcard result' },
      h('div', { class: 'result-head' },
        h('span', { class: 'pc pc--info', text: KIND_LABEL[e.kind] || 'Video' }),
        h('span', { class: 'result-label', title, text: title })),
      h('div', { class: 'meter hist-meter', style: `--p:${pct}`, role: 'img', 'aria-label': `${Math.round(pct * 100)}% watched` }, h('i')),
      h('div', { class: 'hist-meta' },
        h('span', { text: e.finished ? `Watched · ${fmtTime(e.duration)}` : `Stopped at ${fmtTime(e.pos)} of ${fmtTime(e.duration)}` }),
        e.with?.length ? h('span', { text: `with ${e.with.join(', ')}` }) : null,
        h('span', { text: when })),
      h('div', { class: 'result-actions' },
        h('button', { class: 'btn btn--s', type: 'button', disabled: Boolean(why) || Boolean(histBusy), title: why, onclick: () => continueEntry(e) },
          busy ? h('span', { class: 'spinner' }) : icon('play'), label),
        h('button', {
          class: 'btn btn--icon btn--s btn--ghost', type: 'button', title: 'Remove from history', 'aria-label': `Remove ${e.title} from history`,
          onclick: () => { removeEntry(e.key); renderHistory(); },
        }, icon('x'))));
  }));
}

// Opens a history entry for the whole room, from where you stopped.
function continueEntry(e) {
  if (!canControl()) return toast('Only the room owner can change what is playing.', 'error');
  const r = e.replay || {};
  const startAt = e.finished ? 0 : e.pos;
  if (r.local) return reopenLocal(r.local, startAt);
  histBusy = e.key;
  renderHistory();
  // Looking at a page again can take a while (deep scan), hence the long wait.
  const send = (event, payload) => socket.timeout(90_000).emit(event, payload, (err, res) => {
    histBusy = null;
    renderHistory();
    if (err) return toast('Couldn’t reach the room — try again.', 'error');
    if (res?.ok) toast(startAt ? `Continuing from ${fmtTime(startAt)} for everyone` : 'Loading for everyone…', 'good');
  });
  if (r.magnet) return send('source', { candidate: { type: 'torrent', magnet: r.magnet, fileIdx: r.fileIdx, title: e.videoTitle }, startAt, autoplay: true });
  const candidate = { ...r.candidate, title: e.videoTitle || e.title };
  // Website streams: the saved stream link may have expired, so the host looks at the page
  // again and only falls back to the saved link if that finds nothing.
  if (r.candidate && !isEmbedKind(r.candidate.type) && r.page && r.page !== r.candidate.url) {
    return send('reopen', { page: r.page, candidate, subtitles: r.subtitles, startAt });
  }
  send('source', { candidate, page: r.page, subtitles: r.subtitles, startAt, autoplay: true });
}

// A local file can't be reopened by itself: ask for it again, then check it's the same video.
function reopenLocal(saved, startAt) {
  const input = h('input', {
    type: 'file',
    accept: 'video/*,.mkv,.avi,.mov,.m4v,.webm,.ts',
    onchange: async (ev) => {
      const file = ev.target.files[0];
      if (!file) return;
      let meta;
      try {
        meta = await probeFile(file);
      } catch (err) {
        return toast(err.message, 'error', 6000);
      }
      localFile = file;
      localFileMeta = { name: meta.name, size: meta.size, duration: meta.duration, height: meta.height };
      renderMyFile();
      const go = () => socket.emit('source', { kind: 'local', file: localFileMeta, startAt, autoplay: true }, (res) => {
        if (res?.ok) toast(`Continuing from ${fmtTime(startAt)}. Everyone else picks their copy of “${saved.name}”.`, 'good', 5000);
      });
      if (Math.abs(meta.duration - saved.duration) > 1.5) {
        toast(`That file is ${fmtTime(meta.duration)} long, but the one you watched was ${fmtTime(saved.duration)}.`, 'error', 10000, [{ label: 'Use it anyway', onclick: go }]);
      } else {
        go();
      }
    },
  });
  toast(`Pick your copy of “${saved.name}” to continue.`, '', 4000);
  input.click();
}

$('historyClear').onclick = (e) => {
  const b = e.currentTarget;
  if (!b.dataset.armed) {
    b.dataset.armed = '1';
    b.className = 'btn btn--s btn--bad hist-clear';
    b.replaceChildren(icon('trash'), 'Clear everything?');
    setTimeout(() => {
      delete b.dataset.armed;
      b.className = 'btn btn--s btn--ghost hist-clear';
      b.replaceChildren(icon('trash'), 'Clear history');
    }, 3000);
    return;
  }
  clearHistory();
  histKey = historyKey(histSrc); // keep tracking what's on now
  renderHistory();
  toast('History cleared');
};

// ---------- subtitles ----------

let mySubs = null;
let roomSubs = null;
let siteSubs = []; // the video site's own subtitle files: {label, lang, playUrl, cues?, loading?}
let subsMode = 'off'; // 'off' | 'mine' | 'room' | 'site:<n>' | 'track:<n>'
let subOffset = Number(store.get('wp.subOffset', '0')) || 0;
let subSize = Number(store.get('wp.subSize', '22')) || 22;

const siteIndex = () => (subsMode.startsWith('site:') ? Number(subsMode.slice(5)) : -1);
const siteSubsFrom = () => (S.source?.kind === 'torrent' ? 'From the torrent' : 'From the site');

// A new video: its site subtitles come along and the best match turns on by itself
// (your language, else English, else the first), unless you switched subtitles off.
function setSiteSubs(src) {
  const wasSite = siteIndex() >= 0;
  siteSubs = (src?.subtitles || []).map((s) => ({ ...s, cues: null, loading: false }));
  if (wasSite) subsMode = 'off';
  if (!siteSubs.length || store.get('wp.subAuto', '1') === '0' || (subsMode !== 'off' && !wasSite)) return;
  const want = store.get('wp.subLang', (navigator.language || 'en').slice(0, 2).toLowerCase());
  let i = siteSubs.findIndex((s) => s.lang === want);
  if (i < 0) i = siteSubs.findIndex((s) => s.lang === 'en');
  pickSiteSub(Math.max(0, i), true);
}

async function pickSiteSub(i, auto = false) {
  const s = siteSubs[i];
  if (!s) return;
  subsMode = `site:${i}`;
  applySubs();
  if (s.cues || s.loading) return;
  s.loading = true;
  try {
    s.cues = await fetchSubtitle(s.playUrl);
    if (siteSubs[i] === s && !auto) toast(`Subtitles: ${s.label}`, 'good', 1800);
  } catch (e) {
    if (siteSubs[i] === s && subsMode === `site:${i}`) {
      subsMode = 'off';
      if (!auto) toast(e.message, 'error');
    }
  } finally {
    s.loading = false;
    if (siteSubs[i] === s) applySubs();
  }
}

function applySubs() {
  if (subsMode === 'mine' && !mySubs) subsMode = 'off';
  if (subsMode === 'room' && !roomSubs) subsMode = 'off';
  if (siteIndex() >= siteSubs.length) subsMode = 'off';
  subs.offset = subOffset;
  const site = siteSubs[siteIndex()];
  subs.setCues(subsMode === 'mine' ? mySubs.cues : subsMode === 'room' ? roomSubs.cues : site ? site.cues || [] : []);
  const track = subsMode.startsWith('track:') ? Number(subsMode.slice(6)) : -1;
  player?.setTextTrack?.(track);
  $('subsBtn').setAttribute('aria-pressed', String(subsMode !== 'off'));
  $('subOffset').textContent = `${subOffset > 0 ? '+' : ''}${subOffset.toFixed(1)}s`;
  document.documentElement.style.setProperty('--sub-size', `${subSize}px`);
  const info = [];
  if (site) info.push(h('div', {}, `${siteSubsFrom()}: `, h('b', { text: site.label }), site.loading ? ' (loading…)' : site.cues ? ` (${site.cues.length} lines)` : ''));
  else if (siteSubs.length) info.push(h('div', { text: `${S.source?.kind === 'torrent' ? 'The torrent has' : 'The site offers'} ${siteSubs.length} subtitle file${siteSubs.length > 1 ? 's' : ''}: pick one from the CC button.` }));
  if (mySubs) info.push(h('div', {}, 'Yours: ', h('b', { text: mySubs.name }), ` (${mySubs.cues.length} lines)`));
  if (roomSubs) info.push(h('div', {}, 'Shared: ', h('b', { text: roomSubs.name }), ` by ${roomSubs.by}`));
  $('subInfo').replaceChildren(...(info.length ? info : ['No subtitles loaded.']));
  $('shareSubBtn').disabled = !mySubs;
}

function buildSubsMenu() {
  const menu = $('subsMenu');
  const item = (mode, label) => opt(label, subsMode === mode, () => {
    subsMode = mode;
    // Off is remembered, so the next video doesn't switch subtitles on by itself.
    store.set('wp.subAuto', mode === 'off' ? '0' : '1');
    applySubs();
    closeMenus();
  });
  menu.replaceChildren(menuLabel('Subtitles (only you)'), item('off', 'Off'));
  if (siteSubs.length) {
    menu.append(menuLabel(siteSubsFrom()));
    siteSubs.forEach((s, i) => menu.append(opt(s.label, subsMode === `site:${i}`, () => {
      closeMenus();
      store.set('wp.subAuto', '1');
      if (s.lang) store.set('wp.subLang', s.lang);
      pickSiteSub(i);
    })));
  }
  if (mySubs || roomSubs) menu.append(menuLabel('Loaded'));
  if (mySubs) menu.append(item('mine', `Mine: ${mySubs.name}`));
  if (roomSubs) menu.append(item('room', `Shared: ${roomSubs.name}`));
  const tracks = player?.textTracks?.() || [];
  if (tracks.length) menu.append(menuLabel('In the stream'));
  for (const t of tracks) menu.append(item(`track:${t.id}`, t.label));
  menu.append(h('button', { class: 'opt', type: 'button', role: 'menuitem', onclick: () => { closeMenus(); openTab('media'); $('subsCard').scrollIntoView({ behavior: 'smooth' }); } }, 'Load a file…', icon('arrow')));
}

function setRoomSubtitle(sub, silent) {
  if (!sub) {
    roomSubs = null;
  } else {
    const cues = parseCues(sub.vtt);
    roomSubs = { name: sub.name, by: sub.by, cues };
    if (subsMode !== 'mine') subsMode = 'room';
  }
  applySubs();
}
socket.on('subtitle', (sub) => setRoomSubtitle(sub, false));

$('subInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    mySubs = await readSubtitleFile(file);
    subsMode = 'mine';
    applySubs();
    toast(`Subtitles loaded: ${mySubs.cues.length} lines`, 'good');
  } catch (err) {
    toast(err.message, 'error');
  }
});
$('shareSubBtn').onclick = () => {
  if (!mySubs) return;
  socket.emit('subtitle', { name: mySubs.name, vtt: cuesToVtt(mySubs.cues) }, (res) => { if (res?.ok) toast('Subtitles shared with the room', 'good'); });
};
const nudge = (d) => {
  subOffset = Math.round((subOffset + d) * 10) / 10;
  store.set('wp.subOffset', String(subOffset));
  applySubs();
};
$('subMinus').onclick = () => nudge(-0.5);
$('subPlus').onclick = () => nudge(0.5);
const resize = (d) => {
  subSize = Math.min(48, Math.max(12, subSize + d));
  store.set('wp.subSize', String(subSize));
  applySubs();
};
$('subSmaller').onclick = () => resize(-2);
$('subBigger').onclick = () => resize(2);

// ---------- invite / public link ----------

function inviteUrl() {
  const base = publicBase || (hostInfo?.isHost && hostInfo.lan[0]) || location.origin;
  return `${base}/room/${roomId}`;
}

// The header buttons exist twice: slanted panels on wide screens, menu rows on phones.
async function copyInvite() {
  setMobileMenu(false);
  await copyText(inviteUrl());
  if (hostInfo?.isHost && !publicBase) {
    toast(hostInfo.lan.length
      ? 'Copied a same-Wi-Fi link. For friends elsewhere, use “Public invite link”.'
      : 'Copied! This link only works on this PC — use “Public invite link” for friends.', '', 6000);
  } else {
    toast('Invite link copied — send it to your friends!', 'good');
  }
}
async function copyRoomCode() {
  setMobileMenu(false);
  await copyText(roomId);
  toast(`Room code ${roomId} copied`);
}
$('inviteBtn').onclick = copyInvite;
$('inviteBtnM').onclick = copyInvite;
$('inviteBtnS').onclick = copyInvite;
$('roomChip').onclick = copyRoomCode;
$('roomChipM').onclick = copyRoomCode;

function setMobileMenu(open) {
  $('mobileMenu').classList.toggle('hidden', !open);
  $('menuBtn').setAttribute('aria-expanded', String(open));
  setIcon($('menuBtn'), open ? 'x' : 'menu');
}
$('menuBtn').onclick = () => setMobileMenu($('mobileMenu').classList.contains('hidden'));

function setPublicButtons(iconName, label, busy = false) {
  $('publicBtn').replaceChildren(icon(iconName), label);
  $('publicBtnM').replaceChildren(label, icon(iconName));
  for (const b of [$('publicBtn'), $('publicBtnM')]) b.disabled = busy;
}

async function loadHostInfo() {
  try {
    hostInfo = await (await fetch('/api/host')).json();
  } catch {
    return;
  }
  if (!hostInfo.isHost) return;
  $('magnetHost').classList.remove('hidden');
  $('magnetGuest').classList.add('hidden');
  if (hostInfo.deepSniff) {
    $('captureHost').classList.remove('hidden');
    $('captureGuest').classList.add('hidden');
  } else {
    $('captureGuest').textContent = 'The capture window needs Chrome or Edge installed on this PC.';
  }
  $('publicBtn').classList.remove('hidden');
  $('publicBtnM').classList.remove('hidden');
  if (hostInfo.tunnel.status === 'on') {
    publicBase = hostInfo.tunnel.url;
    setPublicButtons('globe', 'Public link on');
  } else if (['starting', 'installing'].includes(hostInfo.tunnel.status)) {
    // Turned on from the homepage and still starting: pick it up when it's ready.
    setPublicButtons('clock', 'Starting… (~1 min)', true);
    const poll = async () => {
      let t;
      try { t = (await (await fetch('/api/host')).json()).tunnel; } catch { t = null; }
      if (!t || ['starting', 'installing'].includes(t.status)) return setTimeout(poll, 3000);
      if (t.status === 'on') {
        publicBase = t.url;
        setPublicButtons('globe', 'Public link on');
        toast('Public link ready. Copy invite now gives a link friends anywhere can open.', 'good', 7000);
      } else {
        setPublicButtons('globe', 'Public invite link');
        if (t.status === 'error') toast(`Couldn't create a public link: ${t.error || 'unknown error'}`, 'error', 7000);
      }
    };
    setTimeout(poll, 3000);
  }
  const onPublic = async () => {
    setMobileMenu(false);
    if (publicBase) {
      await copyText(inviteUrl());
      return toast(`Public invite copied: ${inviteUrl()}`, 'good', 6000);
    }
    setPublicButtons('clock', 'Starting… (~1 min)', true);
    try {
      const st = await (await fetch('/api/tunnel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
      if (st.status !== 'on') throw new Error(st.error || 'Could not start the public link');
      publicBase = st.url;
      setPublicButtons('globe', 'Public link on');
      await copyText(inviteUrl());
      toast(`Public invite copied! ${inviteUrl()}`, 'good', 8000);
    } catch (e) {
      setPublicButtons('globe', 'Public invite link');
      toast(`Couldn't create a public link: ${e.message}`, 'error', 7000);
    }
  };
  $('publicBtn').onclick = onPublic;
  $('publicBtnM').onclick = onPublic;
}

// ---------- start ----------

function start() {
  setConn('');
  socket.connect();
  loadHostInfo();
}

// The name dialog asks for your name before joining, and later lets you change it.
let nameMode = 'join';
function openNameModal(mode) {
  nameMode = mode;
  const rename = mode === 'rename';
  $('nameTitle').textContent = rename ? 'Change your name' : 'Join the party';
  $('nameSubmit').textContent = rename ? 'Save' : 'Join room';
  $('nameCancel').classList.toggle('hidden', !rename);
  $('nameError').textContent = '';
  $('nameField').value = rename ? myName : '';
  $('nameModal').classList.remove('hidden');
  $('nameField').focus();
  $('nameField').select();
}
const closeNameModal = () => $('nameModal').classList.add('hidden');
$('nameCancel').onclick = closeNameModal;
$('nameModal').addEventListener('keydown', (e) => { if (e.key === 'Escape' && nameMode === 'rename') closeNameModal(); });
$('nameForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('nameField').value.trim().slice(0, 24);
  if (!name) return;
  if (nameMode === 'join') {
    myName = name;
    store.set('wp.name', myName);
    closeNameModal();
    return start();
  }
  if (name === myName) return closeNameModal();
  $('nameSubmit').disabled = true;
  socket.emit('rename', { name }, (res) => {
    $('nameSubmit').disabled = false;
    if (!res?.ok) {
      $('nameError').textContent = res?.error || 'Couldn’t change your name. Try again.';
      return;
    }
    myName = res.name;
    store.set('wp.name', myName);
    closeNameModal();
    toast(`You’re now called ${myName}`, 'good', 2500);
  });
});

if (!myName) openNameModal('join');
else start();
