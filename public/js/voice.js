// Voice chat: a WebRTC audio mesh (everyone ↔ everyone), signaled through the room socket.
//
// Each person's voice goes into its own GainNode (per-person volume, 0–200%), then a
// master GainNode (everyone together). If a direct link between two people fails, the
// server tells a third member to forward the audio ("relay"), or — when nobody can —
// carries small PCM frames itself. See server/voice.js for how routes are chosen.

export const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
const SPEAK_ON = 0.02;
const SPEAK_OFF = 0.012;
const SPEAK_HOLD_MS = 400;
const PCM_RATE = 16000;
// A real mic always picks up a little noise; a peak this low for this long means the
// browser is getting pure silence (laptop mute key, OS privacy switch, dead input).
const SILENT_PEAK = 0.0003;
const SILENT_MS = 3500;
const ICE_RESTART_AFTER_MS = 5000; // a link stuck "disconnected" this long gets an ICE restart

export function voiceSupport() {
  return {
    rtc: typeof RTCPeerConnection === 'function',
    mic: Boolean(window.isSecureContext && navigator.mediaDevices?.getUserMedia),
  };
}

const plainDesc = (d) => ({ type: d.type, sdp: d.sdp });
const stripCandidates = (d) => ({ type: d.type, sdp: d.sdp.replace(/a=candidate:[^\r\n]*\r?\n/g, '') });

export class VoiceChat {
  constructor(socket, { myId, onChange, onSpeaking } = {}) {
    this.socket = socket;
    this.myId = myId;
    this.onChange = onChange || (() => {});
    this.onSpeaking = onSpeaking || (() => {});
    this.myConn = 0;
    this.members = new Map();
    this.peers = new Map(); // peerId -> link state
    this.chans = new Map(); // speaker id -> audio channel (gain, analyser, sources)
    this.relays = new Map(); // `${from}>${to}` -> what we forward for others
    this.routes = [];
    this.volumes = new Map();
    this.master = 1;
    this.muteAll = false;
    this.mic = false;
    this.ptt = false; // push-to-talk: the mic stays open but only sends while talking
    this.talking = false;
    this.deviceId = '';
    this.micStream = null;
    this.micTrack = null;
    this.micMuted = false;
    this.micSeq = 0;
    this.localSink = null;
    this.ctx = null;
    this.uplink = null;
    this.meterBuf = new Float32Array(512);
    this.localLevel = 0; // your mic's level (RMS) right now
    this.lastSoundAt = 0; // last time your mic delivered anything but silence
    this.localSpokeAt = 0; // last time you were speaking
    this.sendingSince = 0; // when your voice last started going out (mic on / talk pressed)

    socket.on('voice:signal', ({ from, data } = {}) => this.onSignal(from, data));
    socket.on('voice:routes', (r) => this.setRoutes(r));
    socket.on('voice:pcm', ({ from, data } = {}) => this.onPcm(from, data));
    // Browsers only allow sound after the user interacts with the page.
    const unlock = () => {
      const ctx = this.audio();
      if (ctx.state === 'suspended') {
        ctx.resume().then(() => {
          for (const c of this.chans.values()) {
            for (const s of c.sources.values()) s.el.play().catch(() => {});
          }
          this.onChange();
        }).catch(() => {});
      }
    };
    for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, unlock, true);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.ctx?.state === 'suspended') this.ctx.resume().then(() => this.onChange()).catch(() => {});
    });
    navigator.mediaDevices?.addEventListener?.('devicechange', () => this.onChange());
    setInterval(() => this.report(), 3000);
    setInterval(() => this.meter(), 120);
  }

  // ---------- audio graph ----------

  audio() {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.masterGain = this.ctx.createGain();
      this.masterGain.connect(this.ctx.destination);
      this.applyMaster();
      this.ctx.onstatechange = () => this.onChange();
    }
    return this.ctx;
  }

  // True when someone's voice is arriving but the browser is still blocking sound.
  get needsUnlock() {
    return Boolean(this.ctx && this.ctx.state !== 'running' && [...this.chans.values()].some((c) => c.sources.size));
  }

  chan(id) {
    let c = this.chans.get(id);
    if (!c) {
      const ctx = this.audio();
      c = { input: ctx.createGain(), gain: ctx.createGain(), analyser: ctx.createAnalyser(), sources: new Map(), speaking: false, quietSince: 0, nextTime: 0 };
      c.analyser.fftSize = 512;
      c.input.connect(c.gain);
      c.input.connect(c.analyser);
      c.gain.connect(this.masterGain);
      c.gain.gain.value = this.volumes.get(id) ?? 1;
      this.chans.set(id, c);
    }
    return c;
  }

  addSource(speaker, key, stream) {
    const c = this.chan(speaker);
    this.removeSource(speaker, key);
    // Chrome bug workaround: remote WebRTC audio is silent in Web Audio unless the
    // stream is also attached to a (muted) media element.
    const el = new Audio();
    el.muted = true;
    el.autoplay = true;
    el.playsInline = true;
    el.setAttribute('playsinline', '');
    el.srcObject = stream;
    el.play().catch(() => {});
    const node = this.ctx.createMediaStreamSource(stream);
    node.connect(c.input);
    c.sources.set(key, { el, node });
    this.onChange();
  }

  removeSource(speaker, key) {
    const c = this.chans.get(speaker);
    const s = c?.sources.get(key);
    if (!s) return;
    s.node.disconnect();
    try { s.el.pause(); } catch {}
    s.el.srcObject = null;
    c.sources.delete(key);
  }

  removeSourcesVia(peerId) {
    for (const [speaker, c] of this.chans) {
      for (const key of [...c.sources.keys()]) if (key.startsWith(`${peerId}:`)) this.removeSource(speaker, key);
    }
  }

  setPeerVolume(id, v) {
    this.volumes.set(id, v);
    const c = this.chans.get(id);
    if (c) c.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  setMasterVolume(v) {
    this.master = v;
    this.applyMaster();
  }

  setMuteAll(on) {
    this.muteAll = on;
    this.applyMaster();
  }

  applyMaster() {
    if (this.masterGain) this.masterGain.gain.setTargetAtTime(this.muteAll ? 0 : this.master, this.ctx.currentTime, 0.02);
  }

  // ---------- microphone ----------

  async openMicStream() {
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    const fallbackErr = (e) => e && ['OverconstrainedError', 'NotFoundError', 'NotReadableError', 'AbortError', 'TypeError'].includes(e.name);
    if (this.deviceId) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: this.deviceId } } });
      } catch (e) {
        // Chosen mic was unplugged, busy or rejected constraints: try default mic.
        if (!fallbackErr(e)) throw e;
      }
    }
    try {
      return await navigator.mediaDevices.getUserMedia({ audio });
    } catch (e) {
      // Some laptops, Bluetooth headsets and virtual mics fail with processing flags.
      if (!fallbackErr(e)) throw e;
      return navigator.mediaDevices.getUserMedia({ audio: true });
    }
  }

  // Swaps a new mic stream in everywhere (peer links, meter, server uplink).
  useMicStream(stream) {
    const old = this.micStream;
    this.micStream = stream;
    this.micTrack = stream.getAudioTracks()[0];
    this.micMuted = Boolean(this.micTrack?.muted);
    this.micTrack.enabled = !this.ptt || this.talking;
    this.micTrack.onended = () => { if (this.micStream === stream) this.setMic(false).catch(() => {}); };
    this.micTrack.onmute = () => {
      if (this.micStream !== stream) return;
      this.micMuted = true;
      this.onChange();
    };
    this.micTrack.onunmute = () => {
      if (this.micStream !== stream) return;
      this.micMuted = false;
      this.sendingSince = Date.now();
      this.onChange();
    };
    const ctx = this.audio();
    ctx.resume().catch(() => {});
    this.localSrc?.disconnect();
    this.localSrc = ctx.createMediaStreamSource(stream);
    this.localAnalyser ||= ctx.createAnalyser();
    this.localAnalyser.fftSize = 512;
    this.localSrc.connect(this.localAnalyser);
    // Keep a silent route to destination so Safari/WebKit and mobile engines pull samples.
    if (!this.localSink) {
      this.localSink = ctx.createGain();
      this.localSink.gain.value = 0;
      this.localSink.connect(ctx.destination);
    }
    this.localAnalyser.connect(this.localSink);
    for (const p of this.peers.values()) p.tx.sender.replaceTrack(this.micTrack).catch(() => {});
    if (old && old !== stream) old.getTracks().forEach((t) => t.stop());
    this.sendingSince = Date.now();
    this.lastSoundAt = 0;
  }

  // True when your voice should be going out but the mic gives nothing but silence.
  get micSilent() {
    if (!this.micStream || (this.ptt && !this.talking) || this.ctx?.state !== 'running') return false;
    if (this.micMuted) return true;
    const since = Math.max(this.sendingSince, this.lastSoundAt);
    return Boolean(since) && Date.now() - since > SILENT_MS;
  }

  async setMic(on) {
    on = Boolean(on);
    const seq = ++this.micSeq;
    if (on === this.mic) return;
    if (on) {
      if (!voiceSupport().mic) throw new Error('The microphone needs a secure (https) link. Use the public invite link.');
      const stream = await this.openMicStream();
      // Turned off or superseded while the permission prompt was open.
      if (seq !== this.micSeq) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.useMicStream(stream);
    } else {
      // Stop the track (not just mute it) so the browser's "mic in use" light goes off.
      this.micStream?.getTracks().forEach((t) => t.stop());
      this.localSrc?.disconnect();
      this.localAnalyser?.disconnect();
      this.micStream = this.micTrack = this.localSrc = this.localAnalyser = null;
      this.micMuted = false;
      this.talking = false;
      if (this.localSpeaking) {
        this.localSpeaking = false;
        if (this.local) this.local.speaking = false;
        this.onSpeaking(this.myId, false);
      }
      for (const p of this.peers.values()) p.tx.sender.replaceTrack(null).catch(() => {});
    }
    this.mic = on;
    this.emitMic();
    this.syncUplink();
    this.onChange();
  }

  emitMic() {
    this.socket.emit('voice:mic', { on: this.mic, ptt: this.ptt });
  }

  // Open mic or push-to-talk. In push-to-talk the mic stays on but sends silence until held.
  setPtt(on) {
    this.ptt = Boolean(on);
    this.talking = false;
    if (this.micTrack) this.micTrack.enabled = !this.ptt;
    this.sendingSince = Date.now();
    if (this.mic) this.emitMic();
    this.onChange();
  }

  setTalking(on) {
    on = Boolean(on && this.mic);
    if (on === this.talking) return;
    this.talking = on;
    if (this.micTrack && this.ptt) this.micTrack.enabled = on;
    if (on) this.sendingSince = Date.now();
    this.onChange();
  }

  async setDevice(id) {
    this.deviceId = id || '';
    if (!this.mic) return this.onChange();
    this.useMicStream(await this.openMicStream());
    this.syncUplink();
    this.onChange();
  }

  // Audio inputs; labels stay empty until the page has been allowed to use the mic once.
  async listMics() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      return all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
    } catch {
      return [];
    }
  }

  // The mic that is actually in use (may differ from the chosen one if it was unplugged).
  get activeDeviceId() {
    return this.micTrack?.getSettings?.().deviceId || this.deviceId;
  }

  // ---------- members & peer links ----------

  setMembers(members) {
    const mine = members.find((m) => m.id === this.myId);
    if (!mine) return;
    if (mine.conn !== this.myConn) {
      // We (re)joined: everyone rebuilds their link with us, so start over too.
      this.myConn = mine.conn;
      for (const id of [...this.peers.keys()]) this.closePeer(id);
      if (this.mic) this.emitMic();
    }
    this.members = new Map(members.map((m) => [m.id, m]));
    for (const m of members) {
      if (m.id === this.myId) continue;
      const p = this.peers.get(m.id);
      if (!m.connected) {
        if (p) this.closePeer(m.id);
        continue;
      }
      if (p && m.conn > p.remoteConn) this.closePeer(m.id);
      if (!this.peers.has(m.id)) this.openPeer(m.id, m.conn);
    }
    for (const id of [...this.peers.keys()]) if (!this.members.has(id)) this.closePeer(id);
    this.syncRelays();
    this.onChange();
  }

  blocked(id) {
    // Test hook: localStorage 'wp.debug.blockPeers' = comma-separated ids/names whose
    // direct link should fail, to exercise relaying.
    try {
      const list = (localStorage.getItem('wp.debug.blockPeers') || '').split(',').map((s) => s.trim()).filter(Boolean);
      return list.includes(id) || list.includes(this.members.get(id)?.name);
    } catch {
      return false;
    }
  }

  openPeer(id, remoteConn) {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    const p = {
      id, pc, remoteConn, polite: this.myId > id, makingOffer: false, ignoreOffer: false,
      queue: Promise.resolve(), origins: new Map(), pending: new Map(), directTrack: null, link: { state: 'connecting' },
    };
    // Our own sending slot; the mic is swapped in/out with replaceTrack (no renegotiation).
    p.tx = pc.addTransceiver('audio', { direction: 'sendrecv' });
    if (this.micTrack) p.tx.sender.replaceTrack(this.micTrack).catch(() => {});
    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        this.send(p, { description: plainDesc(pc.localDescription) });
      } catch { /* superseded */ } finally {
        p.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && !this.blocked(id)) this.send(p, { candidate: candidate.toJSON() });
    };
    pc.ontrack = (ev) => this.onTrack(p, ev);
    const onState = () => {
      if (this.peers.get(id) !== p) return;
      // Networks change (Wi-Fi hiccups, a laptop switching access points): try a fresh set
      // of connection paths once before relays take over.
      clearTimeout(p.iceTimer);
      const s = this.peerState(p);
      if (s === 'failed') this.restartIce(p);
      else if (s === 'disconnected') p.iceTimer = setTimeout(() => { if (this.peerState(p) === 'disconnected') this.restartIce(p); }, ICE_RESTART_AFTER_MS);
      else if (s === 'connected') p.iceRestarts = 0;
      this.syncRelays();
      this.report();
      this.onChange();
    };
    pc.onconnectionstatechange = onState;
    pc.oniceconnectionstatechange = onState;
    this.peers.set(id, p);
    return p;
  }

  // Some browsers (Safari/older Edge) update iceConnectionState before connectionState.
  peerState(p) {
    const cs = p.pc.connectionState;
    const is = p.pc.iceConnectionState;
    if (cs === 'connected' || cs === 'failed' || cs === 'closed') return cs;
    if (is === 'connected' || is === 'completed') return 'connected';
    if (is === 'failed' || is === 'closed') return is;
    if (cs === 'disconnected' || is === 'disconnected') return 'disconnected';
    return cs || is || 'connecting';
  }

  restartIce(p) {
    if (this.peers.get(p.id) !== p || (p.iceRestarts || 0) >= 2 || p.pc.signalingState === 'closed') return;
    p.iceRestarts = (p.iceRestarts || 0) + 1;
    try { p.pc.restartIce(); } catch { /* old browser: relays take over */ }
  }

  closePeer(id) {
    const p = this.peers.get(id);
    if (!p) return;
    clearTimeout(p.iceTimer);
    this.peers.delete(id);
    p.pc.close();
    this.removeSourcesVia(id);
    for (const [k, r] of this.relays) if (r.pc === p.pc || r.from === id) this.dropRelay(k);
  }

  send(p, data) {
    if (data.description && this.blocked(p.id)) data.description = stripCandidates(data.description);
    this.socket.emit('voice:signal', { to: p.id, data: { ...data, fromConn: this.myConn, toConn: p.remoteConn } });
  }

  onSignal(from, data) {
    if (!data || !this.myConn || data.toConn !== this.myConn || !this.members.get(from)?.connected) return;
    let p = this.peers.get(from);
    if (p && data.fromConn < p.remoteConn) return; // from an old session of theirs
    if (p && data.fromConn > p.remoteConn) {
      this.closePeer(from);
      p = null;
    }
    if (!p) p = this.openPeer(from, data.fromConn);
    // Handle one message at a time per peer (candidates must wait for descriptions).
    p.queue = p.queue.then(() => this.handleSignal(p, data)).catch((e) => console.warn('[voice]', e));
  }

  async handleSignal(p, data) {
    if (this.peers.get(p.id) !== p) return;
    const pc = p.pc;
    if (data.description) {
      const desc = this.blocked(p.id) ? stripCandidates(data.description) : data.description;
      const offer = desc.type === 'offer';
      const collision = offer && (p.makingOffer || pc.signalingState !== 'stable');
      p.ignoreOffer = !p.polite && collision;
      if (p.ignoreOffer) return;
      await pc.setRemoteDescription(desc);
      if (offer) {
        await pc.setLocalDescription();
        this.send(p, { description: plainDesc(pc.localDescription) });
      }
    } else if (data.candidate) {
      if (this.blocked(p.id)) return;
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (e) {
        if (!p.ignoreOffer) throw e;
      }
    } else if (data.relay) {
      // The next track on this link carries someone else's voice, forwarded by this peer.
      const { streamId, origin } = data.relay;
      p.origins.set(streamId, origin);
      const waiting = p.pending.get(streamId);
      if (waiting) {
        p.pending.delete(streamId);
        this.addSource(origin, `${p.id}:${streamId}`, waiting);
      }
    } else if (data.relayEnd) {
      const origin = p.origins.get(data.relayEnd);
      p.origins.delete(data.relayEnd);
      if (origin) this.removeSource(origin, `${p.id}:${data.relayEnd}`);
    }
  }

  onTrack(p, ev) {
    const stream = ev.streams[0];
    if (!stream) {
      // The peer's own voice (their transceiver has no stream id).
      p.directTrack = ev.track;
      this.audio();
      this.addSource(p.id, `${p.id}:direct`, new MediaStream([ev.track]));
      this.syncRelays();
      return;
    }
    const origin = p.origins.get(stream.id);
    this.audio();
    if (origin) this.addSource(origin, `${p.id}:${stream.id}`, stream);
    else p.pending.set(stream.id, stream);
  }

  // ---------- relaying ----------

  setRoutes(routes) {
    this.routes = Array.isArray(routes) ? routes : [];
    this.syncRelays();
    this.syncUplink();
    this.onChange();
  }

  dropRelay(key) {
    const r = this.relays.get(key);
    if (!r) return;
    this.relays.delete(key);
    try { r.pc.removeTrack(r.sender); } catch { /* closed */ }
    const dst = this.peers.get(r.to);
    if (dst?.pc === r.pc) this.send(dst, { relayEnd: r.streamId });
  }

  // Forward speaker A's voice to listener B for every route that goes through us.
  syncRelays() {
    const want = new Map();
    for (const r of this.routes) if (r.via === this.myId) want.set(`${r.from}>${r.to}`, r);
    for (const [k, r] of this.relays) {
      const ok = want.has(k) && this.peers.get(r.to)?.pc === r.pc && this.peers.get(r.from)?.directTrack === r.track;
      if (!ok) this.dropRelay(k);
    }
    for (const [k, r] of want) {
      if (this.relays.has(k)) continue;
      const src = this.peers.get(r.from);
      const dst = this.peers.get(r.to);
      if (!src?.directTrack || !dst || this.peerState(dst) !== 'connected') continue;
      const stream = new MediaStream([src.directTrack]);
      this.send(dst, { relay: { streamId: stream.id, origin: r.from } });
      try {
        const sender = dst.pc.addTrack(src.directTrack, stream);
        this.relays.set(k, { pc: dst.pc, sender, streamId: stream.id, from: r.from, to: r.to, track: src.directTrack });
      } catch (e) {
        console.warn('[voice] relay failed', e);
      }
    }
  }

  // Last resort: when nobody can bridge us to someone, send our mic through the server.
  async syncUplink() {
    const need = Boolean(this.micStream && this.routes.some((r) => r.from === this.myId && r.via === 'server'));
    if (!need) {
      if (this.uplink) {
        this.uplink.src.disconnect();
        this.uplink.node.port.onmessage = null;
        this.uplink.node.disconnect();
        this.uplink = null;
      }
      return;
    }
    if (this.uplink?.stream === this.micStream || this.uplinkStarting) return;
    this.uplinkStarting = true;
    try {
      const ctx = this.audio();
      this.workletReady ||= ctx.audioWorklet.addModule('/js/voice-worklet.js');
      await this.workletReady;
      if (this.uplink) {
        this.uplink.src.disconnect();
        this.uplink.node.disconnect();
      }
      const stream = this.micStream;
      if (!stream) return;
      const node = new AudioWorkletNode(ctx, 'wp-capture');
      const src = ctx.createMediaStreamSource(stream);
      const sink = ctx.createGain();
      sink.gain.value = 0;
      src.connect(node);
      node.connect(sink);
      sink.connect(ctx.destination);
      // Push-to-talk: don't send silence through the server while the key isn't held.
      node.port.onmessage = (e) => { if (!this.ptt || this.talking) this.socket.emit('voice:pcm', e.data); };
      this.uplink = { node, src, stream };
    } catch (e) {
      this.workletReady = null; // allow retry after a transient failure
      console.warn('[voice] server relay unavailable', e);
    } finally {
      this.uplinkStarting = false;
    }
    this.syncUplink();
  }

  onPcm(from, data) {
    const ctx = this.audio();
    if (ctx.state !== 'running' || !data) return;
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength);
    const pcm = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength & ~1)));
    if (!pcm.length) return;
    const c = this.chan(from);
    const buf = ctx.createBuffer(1, pcm.length, PCM_RATE);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    // Small jitter buffer: play ~120 ms behind, resync if we fall behind or drift too far ahead.
    const now = ctx.currentTime;
    if (c.nextTime < now + 0.02 || c.nextTime > now + 0.6) c.nextTime = now + 0.12;
    const s = ctx.createBufferSource();
    s.buffer = buf;
    s.connect(c.input);
    s.start(c.nextTime);
    c.nextTime += buf.duration;
    c.serverAt = Date.now();
  }

  // ---------- link reports & meters ----------

  async report() {
    if (!this.socket.connected || !this.myConn) return;
    const out = {};
    for (const p of this.peers.values()) {
      const s = this.peerState(p);
      const link = { state: s === 'connected' ? 'connected' : s === 'failed' || s === 'closed' ? 'failed' : 'connecting' };
      // Seconds since their voice last reached us (by any path), so they can see who hears them.
      const heardAt = this.chans.get(p.id)?.heardAt;
      if (heardAt) link.heard = Math.round((Date.now() - heardAt) / 1000);
      if (link.state === 'connected') {
        try {
          (await p.pc.getStats()).forEach((r) => {
            if (r.type !== 'candidate-pair' || !r.nominated || r.state !== 'succeeded') return;
            if (Number.isFinite(r.currentRoundTripTime)) link.rtt = Math.round(r.currentRoundTripTime * 1000);
            if (Number.isFinite(r.availableOutgoingBitrate)) link.outKbps = Math.round(r.availableOutgoingBitrate / 1000);
          });
        } catch { /* closed meanwhile */ }
      }
      p.link = link;
      out[p.id] = link;
    }
    this.socket.emit('voice:links', out);
  }

  level(analyser) {
    analyser.getFloatTimeDomainData(this.meterBuf);
    let sum = 0;
    let peak = 0;
    for (const v of this.meterBuf) {
      sum += v * v;
      if (Math.abs(v) > peak) peak = Math.abs(v);
    }
    return { rms: Math.sqrt(sum / this.meterBuf.length), peak };
  }

  meter() {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const t = Date.now();
    const update = (id, rms, holder) => {
      let on = holder.speaking;
      if (rms > SPEAK_ON) {
        on = true;
        holder.quietSince = 0;
      } else if (on && rms < SPEAK_OFF) {
        holder.quietSince ||= t;
        if (t - holder.quietSince > SPEAK_HOLD_MS) on = false;
      }
      if (on !== holder.speaking) {
        holder.speaking = on;
        this.onSpeaking(id, on);
      }
    };
    for (const [id, c] of this.chans) {
      c.lastLevel = this.level(c.analyser).rms;
      if (c.lastLevel > SPEAK_OFF) c.heardAt = t;
      update(id, c.lastLevel, c);
    }
    if (this.localAnalyser) {
      this.local ||= { speaking: false, quietSince: 0 };
      const { rms, peak } = this.level(this.localAnalyser);
      this.localLevel = rms;
      if (peak > SILENT_PEAK) this.lastSoundAt = t;
      if (this.localLevel > SPEAK_ON) this.localSpokeAt = t;
      update(this.myId, this.localLevel, this.local);
      this.localSpeaking = this.local.speaking;
    } else {
      this.localLevel = 0;
    }
  }

  // ---------- for the UI ----------

  peerInfo(id) {
    const p = this.peers.get(id);
    const route = this.routes.find((r) => (r.from === id && r.to === this.myId) || (r.from === this.myId && r.to === id));
    let path = 'off';
    if (route) path = route.via === 'server' ? 'server' : `via:${route.via}`;
    else if (p) {
      const s = this.peerState(p);
      path = s === 'connected' ? 'direct' : s === 'failed' ? 'failed' : 'connecting';
    }
    return { path, speaking: Boolean(this.chans.get(id)?.speaking), volume: this.volumes.get(id) ?? 1 };
  }

  // Test helper: each speaker's incoming level (before volume), their sources and volume.
  levels() {
    return Object.fromEntries([...this.chans].map(([id, c]) => [id, { level: c.lastLevel || 0, sources: [...c.sources.keys()], volume: c.gain.gain.value }]));
  }
}
