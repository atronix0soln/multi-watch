// Player adapters with one shared interface, so the sync engine and the control bar
// don't care whether we're playing a local file, an HLS/DASH stream or YouTube.
//
//   load(src) · play() · pause() · seek(t) · time() · duration() · paused()
//   isReady() · isBuffering() · setRate(r) · setVolume(0..2) · canBoost() · setMuted(b)
//   qualities() · currentQuality() · setQuality(id) · bufferedEnd() · destroy()

const HLS_SRC = 'https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js';
const DASH_SRC = 'https://cdn.jsdelivr.net/npm/dashjs@4/dist/dash.all.min.js';
const YT_SRC = 'https://www.youtube.com/iframe_api';

const scripts = new Map();
function loadScript(src) {
  if (!scripts.has(src)) {
    scripts.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = () => {
        scripts.delete(src);
        reject(new Error(`Could not load ${src}`));
      };
      document.head.appendChild(s);
    }));
  }
  return scripts.get(src);
}

// Shared by every player's volume boost (above 100%). Created on a user gesture.
let audioCtx = null;
const DIRECT_TIMEOUT = 12_000;
// While relayed, keep trying the site directly: 30 s after falling back, then 1, 2, 4 min…
const RETRY_BASE = 30_000;
const RETRY_MAX = 5 * 60_000;
const RETRY_LATER = 10_000; // tab hidden / relay still loading: look again soon
const STANDBY_TIMEOUT = 25_000;
const STABLE_MS = 2 * 60_000; // a direct link that fails sooner than this counts as a failed retry
const HLS_CONFIG = { maxBufferLength: 40, backBufferLength: 60, enableWorker: true };
const debugFlag = (key) => {
  try { return localStorage.getItem(key) === '1'; } catch { return false; }
};
const debugDirectFail = () => debugFlag('wp.debug.directFail');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nativeHls = (v) => v.canPlayType('application/vnd.apple.mpegurl') && !window.MediaSource;

function covers(v, t) {
  const b = v.buffered;
  for (let i = 0; i < b.length; i++) if (b.start(i) <= t && b.end(i) >= t) return true;
  return false;
}

function dropStandby({ video, hls, dash }) {
  try { hls?.destroy(); } catch { /* ignore */ }
  try { dash?.reset(); } catch { /* ignore */ }
  video.removeAttribute('src');
  video.load();
  video.remove();
}

// Loads the direct link into a hidden, muted standby <video> beside the playing one. It's
// ready once it has real video buffered where playback currently is, which means CORS,
// hotlink and token checks on the playlist and the segments all passed. The player then
// swaps it in with no pause or reload. Returns {video, hls, dash}, or null if direct still fails.
async function prepareDirect(host, type, url, startAt, playhead, signal) {
  const s = { video: document.createElement('video'), hls: null, dash: null };
  const v = s.video;
  Object.assign(v, { muted: true, preload: 'auto', playsInline: true, controls: false, hidden: true });
  v.setAttribute('playsinline', '');
  host.appendChild(v);
  let failed = false;
  v.addEventListener('error', () => { failed = true; }, { once: true });
  try {
    if (type === 'hls' && !nativeHls(v)) {
      await loadScript(HLS_SRC);
      s.hls = new window.Hls({ ...HLS_CONFIG, startPosition: startAt });
      s.hls.on(window.Hls.Events.ERROR, (_, d) => { if (d.fatal) failed = true; });
      s.hls.loadSource(url);
      s.hls.attachMedia(v);
    } else if (type === 'dash') {
      await loadScript(DASH_SRC);
      s.dash = window.dashjs.MediaPlayer().create();
      s.dash.updateSettings({ streaming: { buffer: { fastSwitchEnabled: true } } });
      s.dash.on(window.dashjs.MediaPlayer.events.ERROR, () => { failed = true; });
      s.dash.initialize(v, url, false, startAt);
    } else {
      v.addEventListener('loadedmetadata', () => { v.currentTime = startAt; }, { once: true });
      v.src = url;
    }
    const until = Date.now() + STANDBY_TIMEOUT;
    while (!failed && !signal.aborted && Date.now() < until) {
      const at = playhead();
      if (v.readyState >= 2 && covers(v, at + 0.3)) return s;
      // The room seeked meanwhile: follow it.
      if (v.readyState >= 1 && Math.abs(v.currentTime - at) > 5) v.currentTime = at + 1;
      await sleep(250);
    }
  } catch { /* direct still blocked */ }
  dropStandby(s);
  return null;
}

// Website streams play straight from the video site ("direct"). If the site won't let
// this browser load it (CORS, hotlink protection, IP-locked links, mixed content), the
// player switches itself to the host's relay (/p/…) and carries on from the same spot.
// While relayed it keeps checking, in the background, whether direct works again, and
// moves back to it as soon as it does, taking the load off the host.
export class HtmlVideoPlayer {
  constructor(host, { onError, onChange } = {}) {
    this.kind = 'html';
    this.onError = onError || (() => {});
    this.onChange = onChange || (() => {});
    this.video = document.createElement('video');
    Object.assign(this.video, { playsInline: true, preload: 'auto', controls: false });
    this.video.setAttribute('playsinline', '');
    host.appendChild(this.video);
    this.loaded = false;
    this.hls = null;
    this.dash = null;
    this.objectUrl = null;
    this.src = null;
    this.route = null; // 'direct' | 'relay' | null (local file)
    this.gain = null;
    this.directTimer = null;
    this.destroyed = false;
    this.retryN = 0; // failed attempts to get back to direct, for the back-off
    this.retryTimer = null;
    this.nextRetryAt = 0;
    this.probe = null; // AbortController of a running standby load
    this.directSince = 0;
    this.wire(this.video);
  }

  // Element events; a swapped-out element (see adoptDirect) goes quiet.
  wire(v) {
    for (const ev of ['loadedmetadata', 'durationchange', 'progress', 'play', 'pause', 'seeked', 'ratechange', 'volumechange']) {
      v.addEventListener(ev, () => { if (v === this.video) this.onChange(ev); });
    }
    v.addEventListener('loadedmetadata', () => {
      if (v !== this.video) return;
      this.loaded = true;
      clearTimeout(this.directTimer);
    });
    v.addEventListener('error', () => {
      const err = v.error;
      if (v !== this.video || !err || this.hls || this.dash) return;
      if (this.canFallback()) return this.fallbackToRelay();
      const msg = err.code === 4
        ? 'Your browser cannot play this video format (try MP4/H.264 or WebM; some MKV/HEVC/AC3 files are unsupported).'
        : `Video error (${err.message || err.code}).`;
      this.onError(msg);
    });
  }

  // src: {file} | {type, url, sameOrigin: true} (a torrent file the host streams)
  //    | {type, url, relayUrl?, route?: 'auto'|'relay'}
  async load(src) {
    this.loaded = false;
    this.src = src;
    if (src.file) {
      this.objectUrl = URL.createObjectURL(src.file);
      this.video.src = this.objectUrl;
      return;
    }
    if (src.sameOrigin) {
      this.video.src = src.url;
      return;
    }
    const mixedContent = location.protocol === 'https:' && /^http:/i.test(src.url);
    this.route = src.relayUrl && (src.route === 'relay' || mixedContent) ? 'relay' : 'direct';
    if (this.route === 'direct') {
      await this.attach(debugDirectFail() && src.relayUrl ? 'https://direct-fail.invalid/test.m3u8' : src.url);
    } else {
      await this.attach(src.relayUrl);
    }
  }

  canFallback() {
    return this.route === 'direct' && Boolean(this.src?.relayUrl) && !this.destroyed;
  }

  async fallbackToRelay() {
    if (!this.canFallback()) return;
    const t = this.video.currentTime || 0;
    // Direct broke again soon after a retry switched us back: wait longer before the next try.
    this.retryN = this.directSince && Date.now() - this.directSince < STABLE_MS ? this.retryN + 1 : 0;
    this.directSince = 0;
    this.route = 'relay';
    this.teardown();
    this.onChange('route');
    if (t > 0) this.video.addEventListener('loadedmetadata', () => this.seek(t), { once: true });
    try {
      await this.attach(this.src.relayUrl, t);
    } catch (e) {
      this.onError(e.message || 'Could not load the video.');
    }
    this.scheduleRetry();
  }

  // Only people the relay was forced on retry: not "Always through the host", and not an
  // http stream on an https page (that can never load direct).
  canRetryDirect() {
    const s = this.src;
    if (!s || s.file || this.destroyed || this.route !== 'relay' || s.route === 'relay') return false;
    return !(location.protocol === 'https:' && /^http:/i.test(s.url));
  }

  scheduleRetry(delay = Math.min(RETRY_MAX, RETRY_BASE * 2 ** this.retryN)) {
    clearTimeout(this.retryTimer);
    this.nextRetryAt = 0;
    if (!this.canRetryDirect()) return;
    this.nextRetryAt = Date.now() + delay;
    this.retryTimer = setTimeout(() => this.retryDirect(), delay);
  }

  async retryDirect() {
    if (!this.canRetryDirect() || this.probe) return;
    // Chrome doesn't load media in background tabs, and the relay should be playing first.
    if (document.hidden || !this.loaded) return this.scheduleRetry(RETRY_LATER);
    this.nextRetryAt = 0;
    const probe = new AbortController();
    this.probe = probe;
    const url = debugFlag('wp.debug.retryFail') ? 'https://direct-fail.invalid/test.m3u8' : this.src.url;
    const host = this.video.parentNode || document.body;
    const standby = await prepareDirect(host, this.src.type, url, (this.video.currentTime || 0) + 1, () => this.video.currentTime || 0, probe.signal);
    if (this.probe === probe) this.probe = null;
    if (probe.signal.aborted || !this.canRetryDirect()) {
      if (standby) dropStandby(standby);
      return;
    }
    if (standby) return this.adoptDirect(standby);
    this.retryN++;
    this.scheduleRetry();
  }

  // Swaps the ready standby in for the relayed element: same spot, same volume, same
  // play/pause state, no reload, so nobody in the room has to wait.
  adoptDirect({ video: nv, hls, dash }) {
    const old = this.video;
    const oldHls = this.hls;
    const oldDash = this.dash;
    const manualLevel = oldHls && !oldHls.autoLevelEnabled ? oldHls.currentLevel : -1;
    clearTimeout(this.directTimer);
    Object.assign(nv, { volume: old.volume, muted: old.muted, playbackRate: old.playbackRate, currentTime: old.currentTime });
    this.wire(nv);
    this.video = nv;
    this.hls = hls;
    this.dash = dash;
    if (hls) this.hookHls(hls);
    if (dash) this.hookDash(dash);
    if (hls && manualLevel >= 0) hls.nextLevel = manualLevel;
    this.loaded = true;
    this.route = 'direct';
    this.directSince = Date.now();
    nv.hidden = false;
    if (!old.paused) nv.play().catch(() => {});
    old.remove();
    dropStandby({ video: old, hls: oldHls, dash: oldDash });
    // A volume boost was wired to the old element; room.js rebuilds it on 'route' if still allowed.
    try { this.gain?.disconnect(); } catch { /* ignore */ }
    this.gain = null;
    this.onChange('route');
    this.onChange('qualities');
    this.onChange('tracks');
  }

  teardown() {
    clearTimeout(this.directTimer);
    try { this.hls?.destroy(); } catch { /* ignore */ }
    try { this.dash?.reset(); } catch { /* ignore */ }
    this.hls = null;
    this.dash = null;
    this.loaded = false;
    this.video.removeAttribute('src');
    this.video.load();
  }

  async attach(url, startAt = 0) {
    const v = this.video;
    const type = this.src.type;
    clearTimeout(this.directTimer);
    if (this.canFallback()) {
      this.directTimer = setTimeout(() => { if (!this.loaded) this.fallbackToRelay(); }, DIRECT_TIMEOUT);
    }
    if (type === 'hls') {
      if (nativeHls(v)) {
        v.src = url; // Safari on iOS: native HLS
        return;
      }
      await loadScript(HLS_SRC);
      if (!window.Hls?.isSupported()) throw new Error('HLS is not supported in this browser.');
      if (this.destroyed) return;
      const hls = new window.Hls({ ...HLS_CONFIG, startPosition: startAt > 0 ? startAt : -1 });
      this.hls = hls;
      this.hookHls(hls);
      hls.loadSource(url);
      hls.attachMedia(v);
    } else if (type === 'dash') {
      await loadScript(DASH_SRC);
      if (this.destroyed) return;
      const dash = window.dashjs.MediaPlayer().create();
      this.dash = dash;
      dash.updateSettings({ streaming: { buffer: { fastSwitchEnabled: true } } });
      this.hookDash(dash);
      dash.initialize(v, url, false, startAt > 0 ? startAt : NaN);
    } else {
      v.src = url;
    }
  }

  hookHls(hls) {
    let netRetries = 0;
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => { if (this.hls === hls) this.onChange('qualities'); });
    hls.on(window.Hls.Events.LEVEL_SWITCHED, () => { if (this.hls === hls) this.onChange('quality'); });
    hls.on(window.Hls.Events.SUBTITLE_TRACKS_UPDATED, () => { if (this.hls === hls) this.onChange('tracks'); });
    hls.on(window.Hls.Events.ERROR, (_, data) => {
      if (!data.fatal || this.hls !== hls) return;
      const status = data.response?.code;
      // A direct stream that the site blocks shows up as a network error (CORS → status 0, or 401/403).
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && this.canFallback()) return this.fallbackToRelay();
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && netRetries++ < 5) {
        setTimeout(() => { if (this.hls === hls) hls.startLoad(); }, 1000 * netRetries);
      } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
      } else {
        this.onError(status === 403 || status === 401
          ? 'The website refused the stream (it may need a login, have expired, or be DRM-protected). Try finding the link again.'
          : `Stream error: ${data.details}`);
      }
    });
  }

  hookDash(dash) {
    dash.on(window.dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => { if (this.dash === dash) this.onChange('qualities'); });
    dash.on(window.dashjs.MediaPlayer.events.QUALITY_CHANGE_RENDERED, () => { if (this.dash === dash) this.onChange('quality'); });
    dash.on(window.dashjs.MediaPlayer.events.TEXT_TRACKS_ADDED, () => { if (this.dash === dash) this.onChange('tracks'); });
    dash.on(window.dashjs.MediaPlayer.events.ERROR, (e) => {
      if (this.dash !== dash) return;
      const code = e.error?.code;
      const drm = code === 111 || /protection|key/i.test(e.error?.message || '');
      if (!drm && this.canFallback()) return this.fallbackToRelay();
      this.onError(drm
        ? 'This stream is DRM-protected and cannot be played.'
        : `Stream error: ${e.error?.message || code || 'unknown'}`);
    });
  }

  play() { return this.video.play(); }
  pause() { this.video.pause(); }
  seek(t) {
    const d = this.duration();
    this.video.currentTime = Number.isFinite(d) && d > 0 ? Math.min(Math.max(0, t), Math.max(0, d - 0.05)) : Math.max(0, t);
  }
  time() { return this.video.currentTime || 0; }
  duration() { return this.video.duration; }
  paused() { return this.video.paused; }
  ended() { return this.video.ended; }
  isReady() { return this.loaded; }
  isBuffering() {
    const v = this.video;
    if (!this.loaded) return false;
    if (v.ended) return false;
    const d = v.duration;
    if (Number.isFinite(d) && v.currentTime >= d - 0.3) return false;
    return v.seeking || v.readyState < 3;
  }
  setRate(r) { if (this.video.playbackRate !== r) this.video.playbackRate = r; }
  canRate() { return true; }

  // Boosting above 100% goes through Web Audio, which only hears "clean" media: our own
  // file, MSE (hls.js/dash.js) or the same-origin relay. A cross-origin <video src> would go silent.
  canBoost() {
    if (!this.src || typeof AudioContext === 'undefined') return false;
    return Boolean(this.src.file || this.src.sameOrigin || this.hls || this.dash || this.route === 'relay');
  }
  setVolume(x) {
    this.video.volume = Math.min(1, Math.max(0, x));
    const boost = x > 1 && this.canBoost();
    // Without a user gesture the AudioContext starts suspended and would silence the video.
    const gestured = navigator.userActivation ? navigator.userActivation.hasBeenActive : true;
    if (boost && !this.gain && gestured) {
      try {
        audioCtx ||= new AudioContext();
        const node = audioCtx.createMediaElementSource(this.video);
        this.gain = audioCtx.createGain();
        node.connect(this.gain).connect(audioCtx.destination);
      } catch {
        this.gain = null;
      }
    }
    if (this.gain) this.gain.gain.value = boost ? x : 1;
    if (audioCtx?.state === 'suspended') audioCtx.resume().catch(() => {});
  }
  setMuted(m) { this.video.muted = m; }
  bufferedEnd() {
    const b = this.video.buffered;
    const t = this.video.currentTime;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) >= t) return b.end(i);
    return t;
  }

  qualities() {
    if (this.hls) {
      const seen = new Set();
      return this.hls.levels
        .map((l, i) => ({ id: i, height: l.height, bitrate: l.bitrate }))
        .filter((l) => l.height || l.bitrate)
        .sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate))
        .filter((l) => {
          const k = `${l.height}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .map((l) => ({ id: l.id, label: l.height ? `${l.height}p` : `${Math.round(l.bitrate / 1000)} kbps` }));
    }
    if (this.dash) {
      try {
        return this.dash.getBitrateInfoListFor('video')
          .map((b) => ({ id: b.qualityIndex, height: b.height, label: b.height ? `${b.height}p` : `${Math.round(b.bitrate / 1000)} kbps` }))
          .sort((a, b) => b.height - a.height);
      } catch {
        return [];
      }
    }
    return [];
  }
  currentQuality() {
    if (this.hls) return { auto: this.hls.autoLevelEnabled, playing: this.hls.levels[this.hls.currentLevel]?.height };
    if (this.dash) {
      const auto = this.dash.getSettings().streaming.abr.autoSwitchBitrate.video;
      const q = this.dash.getBitrateInfoListFor('video')[this.dash.getQualityFor('video')];
      return { auto, playing: q?.height };
    }
    const h = this.video.videoHeight;
    return { auto: true, playing: h || null, fixed: true };
  }
  setQuality(id) {
    if (this.hls) {
      this.hls.nextLevel = id; // -1 = auto; switches at the next segment (no rebuffer)
    } else if (this.dash) {
      this.dash.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: id === -1 } } } });
      if (id !== -1) this.dash.setQualityFor('video', id, true);
    }
    this.onChange('quality');
  }

  textTracks() {
    if (this.hls) return this.hls.subtitleTracks.map((t, i) => ({ id: i, label: t.name || t.lang || `Track ${i + 1}` }));
    if (this.dash) {
      try {
        return this.dash.getTracksFor('text').map((t, i) => ({ id: i, label: t.labels?.[0]?.text || t.lang || `Track ${i + 1}` }));
      } catch {
        return [];
      }
    }
    return [];
  }
  setTextTrack(id) {
    if (this.hls) {
      this.hls.subtitleDisplay = id !== -1;
      this.hls.subtitleTrack = id;
    } else if (this.dash) {
      try {
        this.dash.enableText?.(id !== -1);
        this.dash.setTextTrack(id);
      } catch { /* no text tracks */ }
    }
  }
  currentTextTrack() { return this.hls && this.hls.subtitleDisplay ? this.hls.subtitleTrack : -1; }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.retryTimer);
    this.probe?.abort();
    this.teardown();
    try { this.gain?.disconnect(); } catch { /* ignore */ }
    this.video.remove();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
  }
}

let ytApi;
function loadYouTubeApi() {
  if (!ytApi) {
    ytApi = new Promise((resolve) => {
      if (window.YT?.Player) return resolve(window.YT);
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        prev?.();
        resolve(window.YT);
      };
      loadScript(YT_SRC);
    });
  }
  return ytApi;
}

export class YouTubePlayer {
  constructor(host, { onError, onChange } = {}) {
    this.kind = 'youtube';
    this.onError = onError || (() => {});
    this.onChange = onChange || (() => {});
    this.el = document.createElement('div');
    host.appendChild(this.el);
    this.player = null;
    this.ready = false;
    this.state = -1;
  }

  async load(src) {
    const YT = await loadYouTubeApi();
    await new Promise((resolve, reject) => {
      this.player = new YT.Player(this.el, {
        videoId: src.videoId,
        width: '100%',
        height: '100%',
        playerVars: { controls: 0, disablekb: 1, modestbranding: 1, rel: 0, playsinline: 1, iv_load_policy: 3, fs: 0, enablejsapi: 1, origin: location.origin },
        events: {
          onReady: () => {
            this.ready = true;
            this.onChange('loadedmetadata');
            resolve();
          },
          onStateChange: (e) => {
            this.state = e.data;
            this.onChange('state');
          },
          onError: (e) => {
            const msgs = { 2: 'Invalid YouTube video id.', 5: 'YouTube HTML5 player error.', 100: 'Video not found or private.', 101: 'The owner does not allow this video to be embedded.', 150: 'The owner does not allow this video to be embedded.' };
            this.onError(msgs[e.data] || `YouTube error ${e.data}`);
            reject(new Error(msgs[e.data]));
          },
        },
      });
    });
  }

  play() {
    this.player?.playVideo();
    return Promise.resolve();
  }
  pause() { this.player?.pauseVideo(); }
  seek(t) { this.player?.seekTo(Math.max(0, t), true); }
  time() { return this.player?.getCurrentTime?.() || 0; }
  duration() { return this.player?.getDuration?.() || NaN; }
  paused() { return !(this.state === 1 || this.state === 3); }
  ended() { return this.state === 0; }
  isReady() { return this.ready; }
  isBuffering() { return this.state === 3; }
  setRate() {}
  canRate() { return false; }
  canBoost() { return false; }
  setVolume(x) { this.player?.setVolume?.(Math.min(100, Math.round(x * 100))); }
  setMuted(m) { if (m) this.player?.mute?.(); else this.player?.unMute?.(); }
  bufferedEnd() {
    const f = this.player?.getVideoLoadedFraction?.() || 0;
    return f * (this.duration() || 0);
  }
  qualities() { return []; }
  currentQuality() { return { auto: true, playing: null, fixed: true, label: 'YouTube auto' }; }
  setQuality() {}
  textTracks() { return []; }
  setTextTrack() {}
  currentTextTrack() { return -1; }
  destroy() {
    try { this.player?.destroy(); } catch { /* ignore */ }
    this.el.remove();
  }
}

// Vimeo's official player (Player.js). Its getters are async, so the time comes from its
// timeupdate events (about 4 a second) and is extrapolated in between.
const VIMEO_SRC = 'https://player.vimeo.com/api/player.js';
const VIMEO_ERRORS = {
  PrivacyError: 'The owner does not allow this Vimeo video to be embedded on other sites.',
  PasswordError: 'This Vimeo video is password-protected.',
  NotFoundError: 'Vimeo video not found (it may be private or deleted).',
};

export class VimeoPlayer {
  constructor(host, { onError, onChange } = {}) {
    this.kind = 'vimeo';
    this.onError = onError || (() => {});
    this.onChange = onChange || (() => {});
    this.el = document.createElement('div');
    this.el.className = 'embed-host';
    host.appendChild(this.el);
    this.player = null;
    this.ready = false;
    this.playing = false;
    this.buffering = false;
    this.isEnded = false;
    this.t = 0;
    this.tAt = performance.now();
    this.dur = NaN;
    this.loadedTo = 0;
  }

  async load(src) {
    await loadScript(VIMEO_SRC);
    const opts = { controls: false, autoplay: false, playsinline: true, dnt: true, keyboard: false, title: false, byline: false, portrait: false, pip: false };
    if (src.hash) opts.url = `https://vimeo.com/${src.videoId}/${src.hash}`;
    else opts.id = Number(src.videoId);
    const p = new window.Vimeo.Player(this.el, opts);
    this.player = p;
    p.on('timeupdate', (d) => this.mark(d.seconds, d.duration));
    p.on('seeked', (d) => this.mark(d.seconds, d.duration));
    p.on('progress', (d) => { this.loadedTo = d.seconds || 0; });
    p.on('play', (d) => { this.playing = true; this.isEnded = false; this.mark(d?.seconds); });
    p.on('playing', () => { this.buffering = false; });
    p.on('pause', (d) => { this.playing = false; this.mark(d?.seconds); });
    p.on('ended', () => { this.playing = false; this.isEnded = true; });
    p.on('bufferstart', () => { this.buffering = true; });
    p.on('bufferend', () => { this.buffering = false; });
    p.on('durationchange', (d) => { if (d?.duration) this.dur = d.duration; });
    try {
      await p.ready();
      this.dur = await p.getDuration();
    } catch (e) {
      const msg = VIMEO_ERRORS[e?.name] || 'This Vimeo video can’t be played here (it may be private or not allow embedding).';
      this.onError(msg);
      throw new Error(msg);
    }
    this.ready = true;
    this.onChange('loadedmetadata');
  }

  mark(seconds, duration) {
    if (Number.isFinite(seconds)) {
      this.t = seconds;
      this.tAt = performance.now();
    }
    if (duration) this.dur = duration;
  }

  play() {
    this.mark(this.time());
    this.playing = true;
    return this.player.play().catch((e) => {
      this.playing = false;
      if (e?.name === 'NotAllowedError') throw e;
    });
  }
  pause() {
    this.mark(this.time());
    this.playing = false;
    this.player?.pause().catch(() => {});
  }
  seek(t) {
    const d = this.dur;
    const to = Math.max(0, Number.isFinite(d) ? Math.min(t, d - 0.25) : t);
    this.mark(to);
    this.isEnded = false;
    this.player?.setCurrentTime(to).catch(() => {});
  }
  time() {
    const run = this.playing && !this.buffering ? (performance.now() - this.tAt) / 1000 : 0;
    const t = this.t + run;
    return Number.isFinite(this.dur) ? Math.min(t, this.dur) : t;
  }
  duration() { return this.dur; }
  paused() { return !this.playing; }
  ended() { return this.isEnded; }
  isReady() { return this.ready; }
  isBuffering() { return this.ready && this.playing && this.buffering; }
  setRate() {}
  canRate() { return false; }
  canBoost() { return false; }
  setVolume(x) { this.player?.setVolume(Math.min(1, Math.max(0, x))).catch(() => {}); }
  setMuted(m) { this.player?.setMuted(Boolean(m)).catch(() => {}); }
  bufferedEnd() { return this.loadedTo; }
  qualities() { return []; }
  currentQuality() { return { auto: true, playing: null, fixed: true, label: 'Vimeo auto' }; }
  setQuality() {}
  textTracks() { return []; }
  setTextTrack() {}
  currentTextTrack() { return -1; }
  destroy() {
    this.player?.destroy().catch(() => {});
    this.el.remove();
  }
}

// Reads a local file's duration without playing it.
export function probeFile(file) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    const done = (fn, arg) => {
      URL.revokeObjectURL(url);
      v.removeAttribute('src');
      v.load();
      fn(arg);
    };
    v.preload = 'metadata';
    v.onloadedmetadata = () => done(resolve, { name: file.name, size: file.size, duration: v.duration, width: v.videoWidth, height: v.videoHeight });
    v.onerror = () => done(reject, new Error('Your browser cannot read this video file (unsupported format/codec).'));
    v.src = url;
  });
}
