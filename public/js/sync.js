// Keeps the local player on the room's timeline.

export class Clock {
  constructor(socket) {
    this.socket = socket;
    this.offset = 0; // serverTime ≈ Date.now() + offset
    this.rtt = Infinity;
  }

  sample() {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const timer = setTimeout(() => resolve(null), 3000);
      this.socket.emit('ping:clock', null, (serverNow) => {
        clearTimeout(timer);
        const t1 = Date.now();
        resolve({ rtt: t1 - t0, offset: serverNow - (t0 + (t1 - t0) / 2) });
      });
    });
  }

  async sync(n = 5) {
    const samples = [];
    for (let i = 0; i < n; i++) {
      const s = await this.sample();
      if (s) samples.push(s);
    }
    if (!samples.length) return;
    const best = samples.sort((a, b) => a.rtt - b.rtt)[0];
    // Keep a better (lower-latency) estimate unless it's stale by a lot.
    if (best.rtt <= this.rtt * 1.5 || Math.abs(best.offset - this.offset) > 250) {
      this.offset = best.offset;
      this.rtt = best.rtt;
    }
  }

  now() {
    return Date.now() + this.offset;
  }
}

export class SyncEngine {
  /**
   * @param {Clock} clock
   * @param {{getPlayer: () => any, myId: () => string, isScrubbing: () => boolean,
   *          onNeedGesture: (need: boolean) => void, pendingIntent?: () => boolean|null}} hooks
   */
  constructor(clock, hooks) {
    this.clock = clock;
    this.hooks = hooks;
    this.state = null;
    this.lastHardSeek = 0;
    this.timer = setInterval(() => this.enforce(false), 500);
  }

  setState(state) {
    this.state = state;
    this.enforce(true);
  }

  expected() {
    const s = this.state;
    if (!s) return 0;
    let pos = s.running ? s.pos + (this.clock.now() - s.anchorAt) / 1000 : s.pos;
    const d = this.hooks.getPlayer()?.duration();
    if (Number.isFinite(d) && d > 0) pos = Math.min(pos, d);
    return Math.max(0, pos);
  }

  amWaitedFor() {
    const s = this.state;
    return Boolean(s && s.intendPlaying && !s.running && s.waitingFor?.some((w) => w.id === this.hooks.myId()));
  }

  enforce(fromServer) {
    const p = this.hooks.getPlayer();
    const s = this.state;
    if (!p || !s || !p.isReady() || this.hooks.isScrubbing()) return;
    // This person just pressed play/pause and the room hasn't confirmed yet: don't undo it.
    const intent = this.hooks.pendingIntent?.() ?? null;
    if (intent === false) {
      if (!p.paused()) p.pause();
      return;
    }
    if (intent === true && !s.running) return;
    const exp = this.expected();
    const cur = p.time();
    const drift = cur - exp;
    const now = Date.now();

    if (s.running) {
      if (p.ended() && Math.abs(drift) < 1) return;
      const threshold = fromServer ? 0.6 : p.canRate() ? 1.5 : 0.8;
      if (Math.abs(drift) > threshold && now - this.lastHardSeek > 1500) {
        this.lastHardSeek = now;
        // Aim slightly ahead to absorb the seek's own latency.
        p.seek(exp + (fromServer ? 0 : 0.15));
        p.setRate(1);
      } else if (p.canRate()) {
        p.setRate(Math.abs(drift) > 0.2 ? (drift > 0 ? 0.95 : 1.05) : 1);
      }
      if (p.paused()) {
        p.play().then(() => this.hooks.onNeedGesture(false)).catch((e) => {
          if (e?.name === 'NotAllowedError') this.hooks.onNeedGesture(true);
        });
      }
      return;
    }

    p.setRate(1);
    // YouTube only loads while playing, so if the room is waiting on *me*, keep loading.
    if (p.kind === 'youtube' && this.amWaitedFor()) {
      if (p.state === 1) {
        // Became playable: stop and let the room resume us all together.
        p.pause();
        this.ytLoadedAt = now;
      } else if (p.state !== 3 && now - (this.ytLoadedAt || 0) > 2000) {
        if (Math.abs(drift) > 0.5) p.seek(exp);
        p.play();
      }
      return;
    }
    if (!p.paused()) p.pause();
    if (Math.abs(drift) > 0.3 && now - this.lastHardSeek > 300) {
      this.lastHardSeek = now;
      p.seek(exp);
    }
  }

  // "Sync now": jump straight to the room's position instead of waiting for drift correction.
  resync() {
    const p = this.hooks.getPlayer();
    if (!p || !this.state || !p.isReady()) return false;
    this.lastHardSeek = 0;
    p.setRate(1);
    p.seek(this.expected() + (this.state.running ? 0.15 : 0));
    this.lastHardSeek = Date.now();
    this.enforce(true);
    return true;
  }

  // Seconds ahead (+) or behind (−) the room, or null when it can't be measured.
  drift() {
    const p = this.hooks.getPlayer();
    if (!p || !this.state || !p.isReady()) return null;
    return p.time() - this.expected();
  }

  destroy() {
    clearInterval(this.timer);
  }
}

// Reports ready/buffering with a little hysteresis so brief hiccups don't pause everyone.
export class StatusReporter {
  constructor(send) {
    this.send = send;
    this.sent = null;
    this.bufferingSince = 0;
    this.clearSince = 0;
  }

  reset() {
    this.sent = null;
    this.bufferingSince = 0;
    this.clearSince = 0;
  }

  update({ sourceVersion, ready, rawBuffering, file, error = null, route = null }) {
    const now = Date.now();
    if (rawBuffering) {
      this.clearSince = 0;
      this.bufferingSince ||= now;
    } else {
      this.bufferingSince = 0;
      this.clearSince ||= now;
    }
    const prev = this.sent?.buffering ?? false;
    let buffering = prev;
    if (rawBuffering && now - this.bufferingSince >= 500) buffering = true;
    if (!rawBuffering && now - this.clearSince >= 150) buffering = false;
    if (!ready) buffering = false;
    const fileKey = file ? `${file.name}|${file.size}|${Math.round(file.duration)}` : '';
    const next = { sourceVersion, ready, buffering, fileKey, error, route };
    if (this.sent && Object.keys(next).every((k) => next[k] === this.sent[k])) return;
    this.sent = next;
    this.send({ sourceVersion, ready, buffering, file: file || undefined, error, route });
  }
}
