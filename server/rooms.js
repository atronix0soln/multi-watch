// Rooms, members and the authoritative playback clock.
//
// Playback is a line: position `pos` at server time `anchorAt`, advancing at 1x while
// `running`. `intendPlaying` is what people asked for; `running` is whether the room is
// actually moving, which is false while anyone is still loading/buffering.
import crypto from 'node:crypto';
import { toPlayableSource, resolveLink } from './sniffer.js';
import { attachVoice, recomputeVoice, voiceRoutes } from './voice.js';
import { startCapture, stopCapture, captureState } from './capture.js';
import { isHostRequest } from './netguard.js';
import { findBrowser } from './browser.js';
import { attachScreen, screenOf, stopScreen } from './screen.js';
import { torrentSource, setRoomTorrent } from './torrent.js';
import { isEmbedKind } from '../public/js/sites.js';

const rooms = new Map();
const OWNER_GRACE_MS = 30_000;
const MEMBER_GONE_MS = 60_000;
const EMPTY_ROOM_MS = 10 * 60_000;
const DURATION_TOLERANCE = 1.5;
const COLORS = ['#ff6b6b', '#ffa94d', '#ffd43b', '#69db7c', '#38d9a9', '#4dabf7', '#748ffc', '#da77f2', '#f783ac', '#a9e34b'];
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
  let code;
  do {
    code = Array.from(crypto.randomBytes(6), (b) => ALPHABET[b % ALPHABET.length]).join('');
  } while (rooms.has(code));
  return code;
}

export function createRoom() {
  const id = newCode();
  rooms.set(id, {
    id,
    ownerId: null,
    members: new Map(),
    bans: new Set(),
    // Everyone who has ever joined; they can still come back while the room is locked.
    allowed: new Set(),
    settings: { controlMode: 'all', waitForAll: true, locked: false },
    source: null,
    sourceVersion: 0,
    pos: 0,
    anchorAt: Date.now(),
    running: false,
    intendPlaying: false,
    subtitle: null,
    chat: [],
    colorIdx: 0,
    timers: {},
  });
  scheduleEmptyCheck(rooms.get(id));
  return id;
}

export function roomExists(id) {
  return rooms.has(String(id || '').toUpperCase());
}

export function roomCount() {
  return rooms.size;
}

// ---------- helpers ----------

const now = () => Date.now();
const clampText = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
function fmtTime(t) {
  t = Math.max(0, Math.floor(t));
  const hh = Math.floor(t / 3600);
  const mm = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

function currentPos(room) {
  return room.running ? room.pos + (now() - room.anchorAt) / 1000 : room.pos;
}

function freeze(room) {
  room.pos = Math.max(0, currentPos(room));
  room.anchorAt = now();
}

function blockers(room) {
  if (!room.source) return [];
  // Someone whose player can't play this at all shouldn't freeze everyone else.
  return [...room.members.values()].filter((m) => m.connected && !m.noWait && !m.error && (!m.ready || m.buffering));
}

function fileMatch(room, m) {
  if (room.source?.kind !== 'local' || !m.file) return null;
  return Math.abs((m.file.duration || 0) - (room.source.duration || 0)) <= DURATION_TOLERANCE;
}

function publicMember(room, m) {
  return {
    id: m.id,
    name: m.name,
    color: m.color,
    isOwner: m.id === room.ownerId,
    connected: m.connected,
    ready: m.ready,
    buffering: m.buffering,
    noWait: m.noWait,
    error: m.error || null,
    route: m.route || null,
    file: m.file,
    fileMatch: fileMatch(room, m),
    joinedAt: m.joinedAt,
    mic: Boolean(m.mic),
    ptt: Boolean(m.ptt),
    conn: m.conn,
  };
}

function statePayload(room, extra = {}) {
  const waiting = room.settings.waitForAll ? blockers(room) : [];
  return {
    pos: room.pos,
    anchorAt: room.anchorAt,
    running: room.running,
    intendPlaying: room.intendPlaying,
    sourceVersion: room.sourceVersion,
    waitingFor: waiting.map((m) => ({ id: m.id, name: m.name, reason: m.ready ? 'buffering' : 'loading' })),
    ...extra,
  };
}

// A result that is very likely the real video, not an ad clip or a broken link.
const strong = (c) => Boolean(c) && (isEmbedKind(c.type) || c.type === 'dash' || (c.type === 'hls' && c.info?.ok !== false && !c.info?.encrypted));
const hostOf = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
};

// The best video on a page, preferring the same kind of stream from the same server as
// the one saved in history.
function pickBest(candidates, prefer) {
  const kind = prefer ? (prefer.kind === 'stream' ? prefer.type : prefer.kind) : null;
  const score = (c, i) => (strong(c) ? 10 : 0) + (kind && c.type === kind ? 3 : 0)
    + (prefer?.url && (c.host || hostOf(c.url)) === hostOf(prefer.url) ? 2 : 0) + (c.info?.ok === false ? -8 : 0) - i * 0.01;
  return candidates.filter((c) => !c.info?.encrypted)
    .map((c, i) => ({ c, s: score(c, i) }))
    .sort((a, b) => b.s - a.s)[0]?.c || null;
}

function snapshot(room, you) {
  return {
    roomId: room.id,
    you,
    ownerId: room.ownerId,
    settings: room.settings,
    source: room.source,
    subtitle: room.subtitle,
    members: [...room.members.values()].map((m) => publicMember(room, m)),
    state: statePayload(room),
    chat: room.chat,
    voiceRoutes: voiceRoutes(room),
    screen: screenOf(room),
    screenRoutes: room.screen?.routes || [],
    serverNow: now(),
  };
}

export function attachRooms(io) {
  const emitMembers = (room) => io.to(room.id).emit('members', {
    ownerId: room.ownerId,
    members: [...room.members.values()].map((m) => publicMember(room, m)),
  });

  // Re-evaluates whether the room should be running and broadcasts if anything changed.
  const recompute = (room, extra, force = false) => {
    const waiting = blockers(room);
    const shouldRun = room.intendPlaying && !!room.source && (!room.settings.waitForAll || waiting.length === 0);
    if (shouldRun !== room.running) {
      freeze(room);
      room.running = shouldRun;
      force = true;
    }
    if (force) io.to(room.id).emit('state', statePayload(room, extra));
  };

  // kind: 'play' | 'pause' | 'seek' | … lets the chat show a matching icon.
  const system = (room, text, extra = {}) => {
    const msg = { id: crypto.randomUUID(), system: true, text, at: now(), ...extra };
    room.chat.push(msg);
    if (room.chat.length > 80) room.chat.shift();
    io.to(room.id).emit('chat', msg);
    return msg;
  };

  // Play / pause / seek become chat lines. Quick seeks by the same person (skipping 10 s a
  // few times) update one line instead of flooding the chat.
  const SEEK_MERGE_MS = 4000;
  const playbackLine = (room, me, action, before, pos) => {
    if (action === 'play') return system(room, `${me.name} pressed play`, { kind: 'play', byId: me.id });
    if (action === 'pause') return system(room, `${me.name} paused at ${fmtTime(pos)}`, { kind: 'pause', byId: me.id });
    const last = room.chat[room.chat.length - 1];
    const merge = last?.kind === 'seek' && last.byId === me.id && now() - last.at < SEEK_MERGE_MS;
    // A skip is a jump by a round number of seconds (the ±10 s buttons and keys). Several
    // skips in a row add up ("skipped ahead 30 s"); any other jump reads as "jumped to".
    const d = pos - before;
    const isSkip = Math.abs(d) >= 4.5 && Math.abs(Math.abs(d) - Math.round(Math.abs(d) / 5) * 5) < 0.6;
    const skip = isSkip && (!merge || last.skip != null) ? (merge ? last.skip : 0) + Math.round(d / 5) * 5 : null;
    const text = skip
      ? `${me.name} ${skip > 0 ? 'skipped ahead' : 'went back'} ${Math.abs(skip)} s (${fmtTime(pos)})`
      : `${me.name} jumped to ${fmtTime(pos)}`;
    if (!merge) return system(room, text, { kind: 'seek', byId: me.id, skip });
    Object.assign(last, { text, at: now(), skip });
    io.to(room.id).emit('chat:edit', { id: last.id, text });
    return last;
  };

  // Puts a new video in front of the room. startAt/autoplay come from "continue where you
  // left off" (history); the room still waits for everyone to load.
  const setRoomSource = (room, src, me, { startAt, autoplay = false, line } = {}) => {
    const at = Number(startAt);
    setRoomTorrent(room.id, src);
    room.source = src;
    room.sourceVersion++;
    room.pos = src && Number.isFinite(at) && at > 0 ? Math.min(at, 7 * 24 * 3600) : 0;
    room.anchorAt = now();
    room.intendPlaying = Boolean(src && autoplay);
    room.running = false;
    for (const m of room.members.values()) Object.assign(m, { ready: false, buffering: false, file: null, error: null, route: null });
    if (src?.kind === 'local') me.file = { name: src.name, size: src.size, duration: src.duration };
    io.to(room.id).emit('source', { source: src, sourceVersion: room.sourceVersion, by: me.name, byId: me.id });
    const text = line || (!src ? `${me.name} cleared the video`
      : room.pos > 0 ? `${me.name} continued: ${src.title} (from ${fmtTime(room.pos)})`
        : `${me.name} picked: ${src.title}`);
    system(room, text, { kind: 'source', byId: me.id });
    emitMembers(room);
    recompute(room, { action: 'source', by: me.name }, true);
  };

  // Opens the video on a web page for the room: a history entry whose saved stream link may
  // have expired. The page is scanned again (static, then the hidden browser if needed);
  // `fallback` is the saved candidate, used only if that finds nothing.
  const loadFromPage = async (room, me, { page, prefer, fallback, subtitles, startAt = 0, label = 'the video', line }) => {
    if (room.loading) throw new Error('Still opening the last pick — one moment.');
    const version = room.sourceVersion;
    room.loading = true;
    io.to(room.id).emit('loading', { text: `Finding ${label}…`, by: me.name });
    try {
      let data = null;
      let best = null;
      try {
        data = await resolveLink(page, { deep: false });
        best = pickBest(data.candidates, prefer);
        if (!strong(best) && data.browserAvailable) {
          const deep = await resolveLink(page, { deep: 'force' });
          const subs = new Map([...(data.subtitles || []), ...(deep.subtitles || [])].map((s) => [s.url, s]));
          data = { ...deep, pageTitle: data.pageTitle || deep.pageTitle, subtitles: [...subs.values()], candidates: [...data.candidates, ...deep.candidates] };
          best = pickBest(data.candidates, prefer);
        }
      } catch (e) {
        if (!fallback) throw e;
      }
      // Someone picked something else while we were looking.
      if (room.sourceVersion !== version || !rooms.has(room.id)) return false;
      const pick = best || fallback;
      if (!pick) throw new Error(`Couldn’t find a video on the page for ${label}.`);
      const title = fallback?.title || data?.pageTitle || pick.label || 'Video';
      const src = toPlayableSource({ ...pick, title, page }, { subtitles: data?.subtitles?.length ? data.subtitles : subtitles });
      src.title = clampText(title, 200);
      setRoomSource(room, src, me, { startAt, autoplay: true, line });
      return true;
    } finally {
      room.loading = false;
      io.to(room.id).emit('loading', null);
    }
  };


  const pickNewOwner = (room) => {
    const next = [...room.members.values()].filter((m) => m.connected).sort((a, b) => a.joinedAt - b.joinedAt)[0];
    room.ownerId = next ? next.id : null;
    if (next) system(room, `${next.name} is now the room owner`);
    emitMembers(room);
    io.to(room.id).emit('settings', { settings: room.settings, ownerId: room.ownerId });
  };

  // How far each member's player is from the room clock, sent at most every 2 s and only
  // when something changed. Kept out of `members` so those broadcasts don't churn.
  const scheduleDrifts = (room) => {
    if (room.timers.drift) return;
    room.timers.drift = setTimeout(() => {
      room.timers.drift = null;
      const out = {};
      for (const m of room.members.values()) out[m.id] = m.connected ? m.drift ?? null : null;
      const key = JSON.stringify(out);
      if (key === room.driftKey) return;
      room.driftKey = key;
      io.to(room.id).emit('drifts', out);
    }, 2000);
  };

  io.on('connection', (socket) => {
    let room = null;
    let me = null;
    const buckets = { chat: { t: 0, n: 0 }, rename: { t: 0, n: 0 }, drift: { t: 0, n: 0 } };
    const limited = (kind, perSec) => {
      const b = buckets[kind];
      const t = Math.floor(now() / 1000);
      if (b.t !== t) Object.assign(b, { t, n: 0 });
      return ++b.n > perSec;
    };
    const isOwner = () => me && room && me.id === room.ownerId;
    const canControl = () => me && room && (room.settings.controlMode === 'all' || isOwner());
    const deny = (ack, msg) => {
      socket.emit('toast', { kind: 'error', text: msg });
      ack?.({ ok: false, error: msg });
    };
    const onHostPc = isHostRequest(socket.handshake.address, socket.handshake.headers);

    attachVoice(io, socket, { room: () => room, me: () => me, membersChanged: () => room && emitMembers(room) });
    attachScreen(io, socket, {
      room: () => room,
      me: () => me,
      canControl,
      isOwner,
      deny,
      system,
      // The room's video waits, paused, while someone shares their screen.
      pause: (r, m) => {
        freeze(r);
        r.intendPlaying = false;
        r.running = false;
        recompute(r, { action: 'pause', by: m.name, byId: m.id }, true);
      },
    });

    socket.on('ping:clock', (_, ack) => ack?.(now()));

    socket.on('join', ({ roomId, clientId, name } = {}, ack) => {
      const id = String(roomId || '').toUpperCase();
      const r = rooms.get(id);
      if (!r) return ack?.({ ok: false, error: 'Room not found. Check the code or create a new room.' });
      const cid = clampText(clientId, 64);
      if (!cid) return ack?.({ ok: false, error: 'Missing client id' });
      if (r.bans.has(cid)) return ack?.({ ok: false, error: 'You were removed from this room by the owner.', kicked: true });
      // The host PC is never locked out of its own rooms.
      if (r.settings.locked && !r.allowed.has(cid) && !onHostPc) {
        return ack?.({ ok: false, error: 'No new people can join right now. Ask someone inside the room to unlock it.', locked: true });
      }

      room = r;
      room.allowed.add(cid);
      clearTimeout(room.timers.empty);
      let m = room.members.get(cid);
      const returning = Boolean(m);
      if (!m) {
        m = {
          id: cid,
          joinedAt: now(),
          color: COLORS[room.colorIdx++ % COLORS.length],
          ready: false,
          buffering: false,
          noWait: false,
          file: null,
        };
        room.members.set(cid, m);
      }
      clearTimeout(m.goneTimer);
      // A second tab with the same id replaces the old connection.
      if (m.connected && m.socketId && m.socketId !== socket.id) io.sockets.sockets.get(m.socketId)?.disconnect(true);
      // conn changes on every (re)join so peers know to rebuild their voice links with us.
      Object.assign(m, { name: clampText(name, 24) || 'Guest', socketId: socket.id, connected: true, ready: false, buffering: false, error: null, mic: false, ptt: false, drift: null, conn: (m.conn || 0) + 1 });
      me = m;
      socket.join(room.id);

      if (!room.ownerId || room.ownerId === cid) {
        room.ownerId = cid;
        clearTimeout(room.timers.owner);
      }
      ack?.({ ok: true, snapshot: snapshot(room, cid) });
      if (!returning) system(room, `${m.name} joined`);
      emitMembers(room);
      recompute(room);
      recomputeVoice(io, room);
    });

    socket.on('status', ({ sourceVersion, ready, buffering, file, error, route } = {}) => {
      if (!room || !me) return;
      if (sourceVersion !== room.sourceVersion) return;
      const err = error ? clampText(error, 160) : null;
      // How this member gets the video: straight from the site, or relayed through the host.
      const rt = route === 'direct' || route === 'relay' ? route : null;
      const infoChanged = err !== me.error || rt !== (me.route || null);
      me.error = err;
      me.route = rt;
      if (file && typeof file === 'object') {
        me.file = {
          name: clampText(file.name, 200),
          size: Number(file.size) || 0,
          duration: Number(file.duration) || 0,
        };
      }
      const changed = infoChanged || me.ready !== Boolean(ready) || me.buffering !== Boolean(buffering) || file;
      me.ready = Boolean(ready);
      me.buffering = Boolean(buffering);
      if (changed) {
        emitMembers(room);
        recompute(room, undefined, true);
      }
    });

    socket.on('control', ({ action, position } = {}, ack) => {
      if (!room || !me) return;
      if (!canControl()) return deny(ack, 'Only the room owner can control playback right now.');
      if (!room.source) return deny(ack, 'Pick something to watch first.');
      if (action === 'play' && room.screen) return deny(ack, `${room.screen.name} is sharing their screen. Stop the screen share to watch the video.`);
      freeze(room);
      const before = room.pos;
      const wasPlaying = room.intendPlaying;
      const p = Number(position);
      if (action === 'play') {
        room.intendPlaying = true;
        if (Number.isFinite(p)) room.pos = Math.max(0, p);
      } else if (action === 'pause') {
        room.intendPlaying = false;
        room.running = false;
        if (Number.isFinite(p)) room.pos = Math.max(0, p);
      } else if (action === 'seek') {
        if (!Number.isFinite(p)) return;
        room.pos = Math.max(0, p);
      } else {
        return;
      }
      room.anchorAt = now();
      // Everyone re-buffers after a seek; the room resumes when all are ready again.
      recompute(room, { action, by: me.name, byId: me.id }, true);
      // A repeated play/pause (two people pressing at once) changes nothing, so no new line.
      if (action === 'seek' || (action === 'play') !== wasPlaying) playbackLine(room, me, action, before, room.pos);
      ack?.({ ok: true, intendPlaying: room.intendPlaying });
    });

    socket.on('source', async (payload = {}, ack) => {
      if (!room || !me) return;
      if (!canControl()) return deny(ack, 'Only the room owner can change what is playing.');
      const r = room;
      const m = me;
      let src = null;
      try {
        if (payload.candidate?.type === 'torrent') {
          // The host PC downloads (and shares) torrents, so only it can start one.
          if (!onHostPc) throw new Error('Only the computer running Watchparty can play torrents. Ask the host to open it.');
          src = await torrentSource(payload.candidate);
          if (r !== room || m !== me) return;
        } else if (payload.kind === 'local') {
          const duration = Number(payload.file?.duration);
          if (!Number.isFinite(duration) || duration <= 0) throw new Error('Could not read the video length of that file.');
          src = {
            kind: 'local',
            name: clampText(payload.file.name, 200),
            size: Number(payload.file.size) || 0,
            duration,
            title: clampText(payload.file.name, 200),
          };
        } else if (payload.candidate) {
          src = toPlayableSource({ ...payload.candidate, page: clampText(payload.page, 2000) }, payload);
          src.title = clampText(payload.candidate.title || src.title, 200);
        } else if (payload.clear) {
          src = null;
        } else {
          throw new Error('Nothing to play');
        }
      } catch (e) {
        return deny(ack, e.message || 'Invalid source');
      }
      setRoomSource(room, src, me, { startAt: payload.startAt, autoplay: payload.autoplay === true });
      ack?.({ ok: true });
    });

    // Continue a website video from history: look at its page again for a fresh stream link.
    socket.on('reopen', async (payload = {}, ack) => {
      if (!room || !me) return;
      if (!canControl()) return deny(ack, 'Only the room owner can change what is playing.');
      const r = room;
      const m = me;
      let fallback = null;
      let page;
      try {
        page = new URL(String(payload.page || '')).href;
        if (!/^https?:/.test(page)) throw new Error();
        // Validates the saved candidate the same way a fresh pick is validated.
        if (payload.candidate) {
          toPlayableSource({ ...payload.candidate, page });
          fallback = { ...payload.candidate, title: clampText(payload.candidate.title, 200) };
        }
      } catch {
        return deny(ack, 'That saved video can’t be opened anymore.');
      }
      try {
        const ok = await loadFromPage(r, m, {
          page,
          prefer: fallback && toPlayableSource({ ...fallback, page }),
          fallback,
          subtitles: payload.subtitles,
          startAt: Number(payload.startAt) || 0,
        });
        ack?.({ ok });
      } catch (e) {
        deny(ack, e.message || 'Couldn’t open that video.');
      }
    });

    socket.on('chat', ({ text, replyTo } = {}) => {
      if (!room || !me || limited('chat', 4)) return;
      const t = String(text ?? '').trim().slice(0, 500);
      if (!t) return;
      const msg = { id: crypto.randomUUID(), from: me.id, name: me.name, color: me.color, text: t, at: now() };
      // A reply keeps a small copy of what it answers, so the quote survives renames and
      // the original scrolling out of the room's chat history.
      const orig = replyTo && room.chat.find((m) => m.id === String(replyTo) && !m.system);
      if (orig) msg.reply = { id: orig.id, from: orig.from, name: orig.name, color: orig.color, text: orig.text.slice(0, 140) };
      room.chat.push(msg);
      if (room.chat.length > 80) room.chat.shift();
      io.to(room.id).emit('chat', msg);
    });

    socket.on('rename', ({ name } = {}, ack) => {
      if (!room || !me) return;
      if (limited('rename', 1)) return deny(ack, 'Slow down a little and try again.');
      const next = clampText(name, 24);
      if (!next) return deny(ack, 'Your name can’t be empty.');
      if (next === me.name) return ack?.({ ok: true, name: next });
      const old = me.name;
      me.name = next;
      system(room, `${old} is now called ${next}`);
      emitMembers(room);
      // Names show up in the "waiting for…" banner.
      recompute(room, undefined, true);
      ack?.({ ok: true, name: next });
    });

    // Seconds this member's player is ahead (+) or behind (−) the room; null when not playing.
    socket.on('drift', ({ d } = {}) => {
      if (!room || !me || limited('drift', 1)) return;
      const v = Number(d);
      me.drift = d == null || !Number.isFinite(v) ? null : Math.round(Math.max(-600, Math.min(600, v)) * 10) / 10;
      scheduleDrifts(room);
    });

    socket.on('typing', (typing) => {
      if (!room || !me) return;
      socket.to(room.id).emit('typing', { id: me.id, name: me.name, typing: Boolean(typing) });
    });

    socket.on('subtitle', ({ name, vtt, clear } = {}, ack) => {
      if (!room || !me) return;
      if (clear) {
        room.subtitle = null;
      } else {
        const text = String(vtt ?? '');
        if (!text.startsWith('WEBVTT') || text.length > 1_500_000) return deny(ack, 'Subtitle file is invalid or too large.');
        room.subtitle = { name: clampText(name, 120), vtt: text, by: me.name, at: now() };
      }
      io.to(room.id).emit('subtitle', room.subtitle);
      system(room, clear ? `${me.name} removed the shared subtitles` : `${me.name} shared subtitles: ${room.subtitle.name}`, { kind: 'subs', byId: me.id });
      ack?.({ ok: true });
    });

    socket.on('settings', (s = {}, ack) => {
      if (!isOwner()) return deny(ack, 'Only the room owner can change settings.');
      const st = room.settings;
      const notes = [];
      if ((s.controlMode === 'all' || s.controlMode === 'owner') && s.controlMode !== st.controlMode) {
        st.controlMode = s.controlMode;
        notes.push(st.controlMode === 'all' ? 'let everyone control playback' : 'made playback owner-only');
      }
      if (typeof s.waitForAll === 'boolean' && s.waitForAll !== st.waitForAll) {
        st.waitForAll = s.waitForAll;
        notes.push(st.waitForAll ? 'turned on pausing for buffering' : 'turned off pausing for buffering');
      }
      if (typeof s.locked === 'boolean' && s.locked !== st.locked) {
        st.locked = s.locked;
        notes.push(st.locked ? 'locked the room' : 'unlocked the room');
      }
      io.to(room.id).emit('settings', { settings: st, ownerId: room.ownerId });
      if (notes.length) system(room, `${me.name} ${notes.join(' and ')}`);
      recompute(room, undefined, true);
      ack?.({ ok: true });
    });

    socket.on('member', ({ id, action } = {}, ack) => {
      if (!isOwner()) return deny(ack, 'Only the room owner can manage members.');
      const target = room.members.get(id);
      if (!target || target.id === me.id) return;
      if (action === 'kick') {
        room.bans.add(target.id);
        room.allowed.delete(target.id);
        room.members.delete(target.id);
        const s = io.sockets.sockets.get(target.socketId);
        if (s) {
          s.emit('kicked', { by: me.name });
          s.leave(room.id);
          setTimeout(() => s.disconnect(true), 200);
        }
        if (room.screen?.by === target.id) stopScreen(io, room, null, system);
        system(room, `${target.name} was removed by ${me.name}`);
      } else if (action === 'owner') {
        room.ownerId = target.id;
        system(room, `${me.name} made ${target.name} the room owner`);
        io.to(room.id).emit('settings', { settings: room.settings, ownerId: room.ownerId });
      } else if (action === 'nowait') {
        target.noWait = !target.noWait;
        system(room, target.noWait ? `Not waiting for ${target.name} anymore` : `Waiting for ${target.name} again`);
      } else {
        return;
      }
      emitMembers(room);
      recompute(room, undefined, true);
      recomputeVoice(io, room);
      ack?.({ ok: true });
    });

    // ----- live capture window (host PC only) -----
    socket.on('capture:start', async ({ url } = {}, ack) => {
      if (!room || !me) return;
      if (!onHostPc) return deny(ack, 'Only the computer running Watchparty can open the capture window.');
      if (!findBrowser()) return deny(ack, 'No Chrome or Edge was found on this PC.');
      let start = '';
      if (url) {
        const raw = clampText(url, 2000);
        start = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
        try { new URL(start); } catch { return deny(ack, 'That link doesn’t look right.'); }
      }
      try {
        const st = await startCapture({
          url: start,
          onFound: (candidate) => socket.emit('capture:found', candidate),
          onClosed: () => socket.emit('capture:state', captureState()),
        });
        socket.emit('capture:state', st);
        ack?.({ ok: true });
      } catch (e) {
        deny(ack, `Couldn't open the capture window: ${e.message}`);
      }
    });

    socket.on('capture:stop', async (_, ack) => {
      if (!onHostPc) return deny(ack, 'Only the computer running Watchparty can do this.');
      await stopCapture();
      ack?.({ ok: true });
    });

    socket.on('disconnect', () => {
      if (!room || !me || me.socketId !== socket.id) return;
      const r = room;
      const m = me;
      m.connected = false;
      m.buffering = false;
      m.mic = false;
      m.drift = null;
      if (r.screen?.by === m.id) stopScreen(io, r, `${m.name} stopped sharing their screen (left the room)`, system);
      emitMembers(r);
      scheduleDrifts(r);
      recompute(r);
      recomputeVoice(io, r);
      m.goneTimer = setTimeout(() => {
        if (m.connected || !r.members.has(m.id)) return;
        r.members.delete(m.id);
        system(r, `${m.name} left`);
        emitMembers(r);
      }, MEMBER_GONE_MS);
      if (r.ownerId === m.id) {
        clearTimeout(r.timers.owner);
        r.timers.owner = setTimeout(() => {
          if (!m.connected && r.ownerId === m.id) pickNewOwner(r);
        }, OWNER_GRACE_MS);
      }
      scheduleEmptyCheck(r);
    });
  });
}

function scheduleEmptyCheck(room) {
  clearTimeout(room.timers.empty);
  room.timers.empty = setTimeout(() => {
    if (![...room.members.values()].some((m) => m.connected)) {
      setRoomTorrent(room.id, null);
      for (const t of Object.values(room.timers)) clearTimeout(t);
      for (const m of room.members.values()) clearTimeout(m.goneTimer);
      rooms.delete(room.id);
    }
  }, EMPTY_ROOM_MS);
  room.timers.empty.unref?.();
}
