// Screen sharing, one person at a time. The sharer sends its screen (plus tab or system
// sound, if chosen) to each other member over its own WebRTC connection, separate from
// voice chat. Whoever sends always makes the offer, so there's no glare to resolve.
// When the sharer can't reach someone directly, the server names a member who already
// gets the picture to pass it on ("relay", see server/screen.js).
import { ICE_SERVERS } from './voice.js';

const STALE_MS = 12_000; // a viewer link with no picture after this long counts as failed

export function screenSupport() {
  return {
    share: Boolean(window.isSecureContext && navigator.mediaDevices?.getDisplayMedia),
    secure: Boolean(window.isSecureContext),
  };
}

const plainDesc = (d) => ({ type: d.type, sdp: d.sdp });
const newId = () => (crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^\w-]/g, '').slice(0, 36);

export class ScreenShare {
  constructor(socket, { myId, onChange } = {}) {
    this.socket = socket;
    this.myId = myId;
    this.onChange = onChange || (() => {});
    this.info = null; // {by, name, sid} from the room, or null
    this.local = null; // our own screen while we share
    this.out = new Map(); // peerId -> {pc, sid}: links we send the picture on (sharer or relay)
    this.inbound = new Map(); // senderId -> {pc, sid, stream, state, since}
    this.routes = [];
    this.members = [];
    this.blockedPeers = () => [];
    socket.on('screen:signal', ({ from, data } = {}) => this.onSignal(from, data));
    setInterval(() => this.report(), 2000);
  }

  get sharing() { return Boolean(this.local) && this.info?.by === this.myId; }

  // ---------- starting and stopping ----------

  // Must be called from a click: the browser asks which screen, window or tab to share.
  async start() {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: true,
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
    const [video] = stream.getVideoTracks();
    if (video) video.contentHint = 'motion';
    const sid = newId();
    const res = await new Promise((resolve) => this.socket.timeout(8000).emit('screen:start', { sid }, (err, r) => resolve(err ? { ok: false, error: 'Couldn’t reach the room.' } : r)));
    if (!res?.ok) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error(res?.error || 'Couldn’t start sharing.');
    }
    this.local = stream;
    // The browser's own "Stop sharing" bar ends the video track.
    video?.addEventListener('ended', () => this.stop());
    this.setInfo({ by: this.myId, sid, name: '' });
  }

  stop() {
    if (this.local) {
      this.local.getTracks().forEach((t) => t.stop());
      this.local = null;
      this.socket.emit('screen:stop');
    }
    this.closeOut();
    this.onChange();
  }

  // The room says who is sharing (or nobody).
  setInfo(info) {
    const changed = (info?.sid || null) !== (this.info?.sid || null);
    this.info = info ? { ...(changed ? {} : this.info), ...info } : null;
    if (changed) {
      this.closeOut();
      this.closeInbound();
      if (this.local && info?.by !== this.myId) {
        this.local.getTracks().forEach((t) => t.stop());
        this.local = null;
      }
    }
    this.sync();
    this.onChange();
  }

  setMembers(members) {
    this.members = members;
    this.sync();
  }

  setRoutes(routes) {
    this.routes = Array.isArray(routes) ? routes : [];
    this.sync();
  }

  // ---------- links ----------

  // Who we should be sending the picture to right now.
  wanted() {
    const want = new Set();
    if (!this.info) return want;
    if (this.sharing) {
      for (const m of this.members) if (m.connected && m.id !== this.myId) want.add(m.id);
    } else if (this.stream()) {
      for (const r of this.routes) if (r.via === this.myId && r.to !== this.info.by) want.add(r.to);
    }
    return want;
  }

  sync() {
    const want = this.wanted();
    for (const [id, o] of this.out) {
      if (!want.has(id) || o.source !== this.sendStream()) this.closeOut(id);
    }
    for (const id of want) if (!this.out.has(id)) this.openOut(id);
  }

  sendStream() { return this.sharing ? this.local : this.stream(); }

  openOut(to) {
    const stream = this.sendStream();
    if (!stream || !this.info) return;
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const sid = `${this.info.sid}:${this.myId}`;
    const o = { pc, sid, source: stream };
    this.out.set(to, o);
    for (const t of stream.getTracks()) pc.addTrack(t, stream);
    // Share the upload between viewers: about 6 Mbps in total, 1.2–4 Mbps each.
    const viewers = Math.max(1, this.wanted().size);
    const kbps = Math.min(4000, Math.max(1200, 6000 / viewers));
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && !this.isBlocked(to)) this.send(to, { sid, dir: 'down', candidate: candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && this.out.get(to) === o) {
        try { pc.restartIce(); } catch { /* relays take over */ }
      }
    };
    (async () => {
      try {
        for (const s of pc.getSenders()) {
          if (s.track?.kind !== 'video') continue;
          const p = s.getParameters();
          p.encodings = p.encodings?.length ? p.encodings : [{}];
          p.encodings[0].maxBitrate = kbps * 1000;
          await s.setParameters(p).catch(() => {});
        }
        await pc.setLocalDescription(await pc.createOffer());
        this.send(to, { sid, dir: 'down', description: plainDesc(pc.localDescription) });
      } catch (e) {
        console.warn('[screen] offer failed', e);
      }
    })();
  }

  closeOut(id) {
    for (const [k, o] of this.out) {
      if (id && k !== id) continue;
      o.pc.close();
      this.out.delete(k);
    }
  }

  closeInbound(id) {
    for (const [k, l] of this.inbound) {
      if (id && k !== id) continue;
      l.pc.close();
      this.inbound.delete(k);
    }
  }

  send(to, data) {
    this.socket.emit('screen:signal', { to, data });
  }

  // Test hook: localStorage 'wp.debug.blockScreen' = ids/names whose direct screen links
  // should fail, to exercise relaying (voice chat has its own, wp.debug.blockPeers).
  isBlocked(id) {
    try {
      const list = (localStorage.getItem('wp.debug.blockScreen') || '').split(',').map((s) => s.trim()).filter(Boolean);
      return list.includes(id) || list.includes(this.members.find((m) => m.id === id)?.name);
    } catch {
      return false;
    }
  }

  async onSignal(from, data) {
    if (!this.info || !data?.sid || !String(data.sid).startsWith(`${this.info.sid}:`)) return;
    try {
      if (data.dir === 'down') return await this.onDown(from, data);
      // A viewer lost the picture (Retry): start that link over.
      if (data.resend) {
        this.closeOut(from);
        return this.sync();
      }
      // Answers and candidates from a viewer to a link we send on.
      const o = this.out.get(from);
      if (!o || o.sid !== data.sid) return;
      if (data.description) await o.pc.setRemoteDescription(data.description);
      else if (data.candidate && !this.isBlocked(from)) await o.pc.addIceCandidate(data.candidate).catch(() => {});
    } catch (e) {
      console.warn('[screen]', e);
    }
  }

  // Someone is sending us the picture (the sharer, or a relay).
  async onDown(from, data) {
    let l = this.inbound.get(from);
    if (data.description?.type === 'offer') {
      if (l) this.closeInbound(from);
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      l = { pc, sid: data.sid, stream: null, state: 'connecting', since: Date.now(), queue: Promise.resolve() };
      this.inbound.set(from, l);
      pc.ontrack = (ev) => {
        l.stream ||= ev.streams[0] || new MediaStream();
        if (!l.stream.getTracks().includes(ev.track)) l.stream.addTrack(ev.track);
        this.sync(); // a relay can now pass it on
        this.onChange();
      };
      pc.onicecandidate = ({ candidate }) => {
        if (candidate && !this.isBlocked(from)) this.send(from, { sid: data.sid, dir: 'up', candidate: candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => {
        if (this.inbound.get(from) !== l) return;
        const s = pc.connectionState;
        l.state = s === 'connected' ? 'connected' : s === 'failed' || s === 'closed' ? 'failed' : 'connecting';
        this.report();
        this.onChange();
      };
      await pc.setRemoteDescription(data.description);
      await pc.setLocalDescription(await pc.createAnswer());
      this.send(from, { sid: data.sid, dir: 'up', description: plainDesc(pc.localDescription) });
    } else if (data.candidate && l?.sid === data.sid && !this.isBlocked(from)) {
      await l.pc.addIceCandidate(data.candidate).catch(() => {});
    }
  }

  // The picture to show: straight from the sharer if that works, else from a relay.
  stream() {
    if (this.sharing) return this.local;
    if (!this.info) return null;
    const direct = this.inbound.get(this.info.by);
    if (direct?.state === 'connected' && direct.stream) return direct.stream;
    for (const [id, l] of this.inbound) if (id !== this.info.by && l.state === 'connected' && l.stream) return l.stream;
    return direct?.stream || null;
  }

  // 'waiting' (no picture yet), 'ok', or 'failed' (nobody could get it to us).
  viewerState() {
    if (!this.info || this.sharing) return 'ok';
    if ([...this.inbound.values()].some((l) => l.state === 'connected' && l.stream)) return 'ok';
    const direct = this.inbound.get(this.info.by);
    const relayed = this.routes.some((r) => r.to === this.myId);
    const stuck = !direct || direct.state === 'failed' || Date.now() - direct.since > STALE_MS;
    return stuck && !relayed && Date.now() - (this.info.seenAt || Date.now()) > STALE_MS ? 'failed' : 'waiting';
  }

  report() {
    if (!this.info || this.sharing) return;
    this.info.seenAt ||= Date.now();
    const direct = this.inbound.get(this.info.by);
    let state = direct?.state || 'connecting';
    if (this.isBlocked(this.info.by)) state = 'failed';
    this.socket.emit('screen:links', { direct: state });
  }

  // Asks the sharer to connect again (the Retry button).
  retry() {
    if (!this.info || this.sharing) return;
    const senders = new Set([this.info.by, ...this.routes.filter((r) => r.to === this.myId).map((r) => r.via)]);
    this.closeInbound();
    this.info.seenAt = Date.now();
    for (const id of senders) this.send(id, { sid: `${this.info.sid}:${this.myId}`, dir: 'up', resend: true });
    this.onChange();
  }
}
