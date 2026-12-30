// Screen sharing, one person at a time. The sharer's browser sends its screen (and tab or
// system sound) straight to every other member over WebRTC; this server only passes the
// connection messages along. There's no TURN server, so when someone can't be reached
// directly, a member who already receives the picture and has a working link to them
// (seen from voice chat) passes it on.
import { linkOk } from './voice.js';

const STUCK_MS = 8_000; // a viewer "connecting" this long counts as unreachable

export function screenOf(room) {
  const s = room.screen;
  return s ? { by: s.by, name: s.name, sid: s.sid, since: s.since } : null;
}

// ctx: room(), me(), canControl(), isOwner(), deny(ack, msg), pause(room, me), system(room, text, extra)
export function attachScreen(io, socket, ctx) {
  socket.on('screen:start', ({ sid } = {}, ack) => {
    const room = ctx.room();
    const me = ctx.me();
    if (!room || !me) return;
    if (!ctx.canControl()) return ctx.deny(ack, 'Only the room owner can share their screen right now.');
    if (room.screen && room.screen.by !== me.id) return ctx.deny(ack, `${room.screen.name} is already sharing their screen. Ask them to stop first.`);
    const id = String(sid || '').slice(0, 40);
    if (!/^[\w-]{8,40}$/.test(id)) return ctx.deny(ack, 'Couldn’t start sharing. Try again.');
    room.screen = { by: me.id, name: me.name, sid: id, since: Date.now(), links: new Map(), routes: [], routesKey: '[]' };
    ctx.pause(room, me);
    io.to(room.id).emit('screen', screenOf(room));
    ctx.system(room, `${me.name} is sharing their screen`, { kind: 'screen', byId: me.id });
    ack?.({ ok: true });
  });

  socket.on('screen:stop', (_, ack) => {
    const room = ctx.room();
    const me = ctx.me();
    if (!room || !me || !room.screen) return ack?.({ ok: true });
    if (room.screen.by !== me.id && !ctx.isOwner()) return ctx.deny(ack, 'Only the person sharing (or the room owner) can stop it.');
    stopScreen(io, room, room.screen.by === me.id ? `${me.name} stopped sharing their screen` : `${me.name} stopped ${room.screen.name}’s screen share`, ctx.system);
    ack?.({ ok: true });
  });

  socket.on('screen:signal', ({ to, data } = {}) => {
    const room = ctx.room();
    const me = ctx.me();
    if (!room?.screen || !me || !data || typeof data !== 'object') return;
    const target = room.members.get(String(to));
    if (!target?.connected || target.id === me.id) return;
    if (JSON.stringify(data).length > 64_000) return;
    io.to(target.socketId).emit('screen:signal', { from: me.id, data });
  });

  // Each viewer says how its link from the sharer is doing: 'connected' | 'connecting' | 'failed'.
  socket.on('screen:links', ({ direct } = {}) => {
    const room = ctx.room();
    const me = ctx.me();
    const s = room?.screen;
    if (!s || !me || me.id === s.by || !['connected', 'connecting', 'failed'].includes(direct)) return;
    const prev = s.links.get(me.id);
    s.links.set(me.id, { state: direct, since: prev?.state === direct ? prev.since : Date.now() });
    recomputeScreenRoutes(io, room);
  });
}

// For every viewer the sharer can't reach, pick a viewer who receives the picture fine and
// has a working link to them. Spread the work: each relay takes the fewest viewers it can.
export function recomputeScreenRoutes(io, room) {
  const s = room.screen;
  if (!s) return;
  const now = Date.now();
  const live = [...room.members.values()].filter((m) => m.connected && m.id !== s.by);
  const ok = (id) => s.links.get(id)?.state === 'connected';
  const unreachable = (id) => {
    const l = s.links.get(id);
    return l && (l.state === 'failed' || (l.state === 'connecting' && now - l.since > STUCK_MS));
  };
  const prev = new Map(s.routes.map((r) => [r.to, r.via]));
  const load = new Map();
  const routes = [];
  for (const v of live) {
    if (!unreachable(v.id)) continue;
    const relays = live.filter((r) => r !== v && ok(r.id) && linkOk(room, r.id, v.id));
    if (!relays.length) continue;
    const keep = relays.find((r) => r.id === prev.get(v.id));
    const best = keep || relays.sort((a, b) => (load.get(a.id) || 0) - (load.get(b.id) || 0))[0];
    load.set(best.id, (load.get(best.id) || 0) + 1);
    routes.push({ to: v.id, via: best.id });
  }
  const key = JSON.stringify(routes);
  if (key === s.routesKey) return;
  s.routes = routes;
  s.routesKey = key;
  io.to(room.id).emit('screen:routes', routes);
}

export function stopScreen(io, room, line, system) {
  if (!room.screen) return;
  room.screen = null;
  io.to(room.id).emit('screen', null);
  if (line) system(room, line, { kind: 'screen' });
}
