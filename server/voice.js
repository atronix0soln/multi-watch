// Voice chat: signaling for the browser-to-browser (WebRTC) mesh, plus relay routing.
//
// Every client reports how its direct link to each other member is doing (state, round
// trip time, estimated upload bandwidth). When a direct link between a speaker A and a
// listener B is broken, the room picks a relay member R that has working links to both,
// preferring low latency and enough upload, and spreading several broken pairs over
// different relays. R forwards A's audio to B over its own WebRTC link. Only when no
// member can bridge the pair does the audio go through this server (small PCM frames).

const CONNECTING_GIVE_UP_MS = 8_000;
const HEARD_RECENTLY_S = 6; // a listener "hears you" if your voice reached them this recently
const MIN_RELAY_KBPS = 64;
const DEFAULT_RTT = 150;
const LOAD_PENALTY = 0.5;
const SWITCH_GAIN = 0.7; // only move an existing route if the new one is 30% cheaper
const STATES = new Set(['connected', 'connecting', 'failed']);

const voiceOf = (room) => {
  room.voice ||= { links: new Map(), routes: [], routesKey: '[]' };
  return room.voice;
};

function linkInfo(v, a, b) {
  return v.links.get(a)?.get(b);
}

function pair(v, a, b) {
  const ab = linkInfo(v, a, b);
  const ba = linkInfo(v, b, a);
  const t = Date.now();
  const stuck = (l) => l?.state === 'connecting' && t - l.since > CONNECTING_GIVE_UP_MS;
  const broken = ab?.state === 'failed' || ba?.state === 'failed' || stuck(ab) || stuck(ba);
  const ok = !broken && (ab?.state === 'connected' || ba?.state === 'connected');
  const rtt = ab?.rtt ?? ba?.rtt ?? DEFAULT_RTT;
  return { ok, broken, rtt, kbps: ab?.outKbps ?? null };
}

export function computeRoutes(room) {
  const v = voiceOf(room);
  const live = [...room.members.values()].filter((m) => m.connected).sort((a, b) => a.joinedAt - b.joinedAt);
  const prev = new Map(v.routes.map((r) => [`${r.from}>${r.to}`, r.via]));
  const load = new Map();
  const routes = [];
  for (const a of live) {
    if (!a.mic) continue;
    for (const b of live) {
      if (a === b || !pair(v, a.id, b.id).broken) continue;
      let best = null;
      const costOf = (r) => {
        const ar = pair(v, a.id, r.id);
        const rb = pair(v, r.id, b.id);
        if (!ar.ok || !rb.ok) return null;
        if (rb.kbps != null && rb.kbps < MIN_RELAY_KBPS) return null;
        const bw = Math.min(ar.kbps ?? 1e6, rb.kbps ?? 1e6);
        return { r, cost: (ar.rtt + rb.rtt) * (1 + LOAD_PENALTY * (load.get(r.id) || 0)), bw };
      };
      for (const r of live) {
        if (r === a || r === b) continue;
        const c = costOf(r);
        if (c && (!best || c.cost < best.cost || (c.cost === best.cost && c.bw > best.bw))) best = c;
      }
      const old = prev.get(`${a.id}>${b.id}`);
      if (best && old && old !== 'server' && old !== best.r.id) {
        const keep = live.find((m) => m.id === old);
        const k = keep && costOf(keep);
        if (k && best.cost > k.cost * SWITCH_GAIN) best = k;
      }
      if (best) load.set(best.r.id, (load.get(best.r.id) || 0) + 1);
      routes.push({ from: a.id, to: b.id, via: best ? best.r.id : 'server' });
    }
  }
  return routes;
}

export function recomputeVoice(io, room) {
  const v = voiceOf(room);
  for (const id of v.links.keys()) if (!room.members.get(id)?.connected) v.links.delete(id);
  const routes = computeRoutes(room);
  const key = JSON.stringify(routes);
  if (key === v.routesKey) return;
  v.routes = routes;
  v.routesKey = key;
  io.to(room.id).emit('voice:routes', routes);
}

// Tells each speaker which listeners are actually receiving their voice, so someone whose
// mic "is on" but who nobody hears can see it (and see whether it's everyone or one link).
function sendHearing(io, room) {
  const v = voiceOf(room);
  v.hearKeys ||= new Map();
  for (const sp of room.members.values()) {
    if (!sp.connected || !sp.mic) {
      v.hearKeys.delete(sp.id);
      continue;
    }
    const out = {};
    for (const l of room.members.values()) {
      if (l === sp || !l.connected) continue;
      const h = linkInfo(v, l.id, sp.id)?.heard;
      out[l.id] = h != null && h <= HEARD_RECENTLY_S;
    }
    const key = JSON.stringify(out);
    if (v.hearKeys.get(sp.id) === key) continue;
    v.hearKeys.set(sp.id, key);
    io.to(sp.socketId).emit('voice:hearing', out);
  }
}

export function voiceRoutes(room) {
  return voiceOf(room).routes;
}

// Whether two members have a working direct WebRTC link (screen sharing uses this to
// pick someone who can pass the picture on).
export function linkOk(room, a, b) {
  return pair(voiceOf(room), a, b).ok;
}

// Socket handlers. ctx.room()/ctx.me() return the socket's current room/member;
// ctx.membersChanged() rebroadcasts the member list (mic icons).
export function attachVoice(io, socket, ctx) {
  const pcm = { t: 0, n: 0 };

  socket.on('voice:signal', ({ to, data } = {}) => {
    const room = ctx.room();
    const me = ctx.me();
    if (!room || !me || !data || typeof data !== 'object') return;
    const target = room.members.get(String(to));
    if (!target?.connected || target.id === me.id) return;
    if (JSON.stringify(data).length > 64_000) return;
    io.to(target.socketId).emit('voice:signal', { from: me.id, data });
  });

  socket.on('voice:mic', ({ on, ptt } = {}) => {
    const room = ctx.room();
    const me = ctx.me();
    if (!room || !me) return;
    // Push-to-talk keeps the mic (and its routes) open; only the label changes.
    const pttOn = Boolean(on && ptt);
    if (me.mic === Boolean(on) && Boolean(me.ptt) === pttOn) return;
    me.ptt = pttOn;
    if (me.mic === Boolean(on)) return ctx.membersChanged();
    me.mic = Boolean(on);
    ctx.membersChanged();
    recomputeVoice(io, room);
  });

  socket.on('voice:links', (report = {}) => {
    const room = ctx.room();
    const me = ctx.me();
    if (!room || !me || typeof report !== 'object') return;
    const v = voiceOf(room);
    const old = v.links.get(me.id) || new Map();
    const next = new Map();
    for (const [peerId, l] of Object.entries(report)) {
      if (!room.members.has(peerId) || peerId === me.id || !l || !STATES.has(l.state)) continue;
      const prev = old.get(peerId);
      next.set(peerId, {
        state: l.state,
        since: prev?.state === l.state ? prev.since : Date.now(),
        rtt: Number.isFinite(l.rtt) ? Math.max(0, Math.min(10_000, l.rtt)) : null,
        outKbps: Number.isFinite(l.outKbps) ? Math.max(0, l.outKbps) : null,
        // Seconds since this member last heard peerId's voice (any path), null = never.
        heard: Number.isFinite(l.heard) ? Math.max(0, l.heard) : null,
      });
    }
    v.links.set(me.id, next);
    recomputeVoice(io, room);
    sendHearing(io, room);
  });

  // Last-resort relay: 16 kHz mono PCM frames, forwarded only along 'server' routes.
  socket.on('voice:pcm', (buf) => {
    const room = ctx.room();
    const me = ctx.me();
    if (!room || !me || !me.mic || !buf || !(buf.byteLength <= 4096)) return;
    const t = Math.floor(Date.now() / 1000);
    if (pcm.t !== t) Object.assign(pcm, { t, n: 0 });
    if (++pcm.n > 30) return;
    for (const r of voiceOf(room).routes) {
      if (r.from !== me.id || r.via !== 'server') continue;
      const target = room.members.get(r.to);
      if (target?.connected) io.to(target.socketId).emit('voice:pcm', { from: me.id, data: buf });
    }
  });
}
