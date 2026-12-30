// Free Cloudflare "quick tunnel" so friends outside your Wi-Fi can join.
// The cloudflared binary is downloaded automatically the first time.
import fs from 'node:fs';
import cf from 'cloudflared';

const state = { status: 'off', url: null, error: null };
let tunnel = null;
let starting = null;

export function tunnelState() {
  return { ...state };
}

export function startTunnel(port) {
  if (state.status === 'on') return Promise.resolve(tunnelState());
  if (starting) return starting;
  starting = (async () => {
    try {
      state.error = null;
      if (!fs.existsSync(cf.bin)) {
        state.status = 'installing';
        console.log('[tunnel] downloading cloudflared (first time only)…');
        await cf.install(cf.bin);
      }
      state.status = 'starting';
      tunnel = cf.Tunnel.quick(`http://localhost:${port}`);
      const url = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for Cloudflare')), 60_000);
        tunnel.once('url', (u) => { clearTimeout(timer); resolve(u); });
        tunnel.once('error', (e) => { clearTimeout(timer); reject(e); });
        tunnel.once('exit', (code) => { clearTimeout(timer); reject(new Error(`cloudflared exited (${code})`)); });
      });
      // The URL is printed before the edge connection is up; give it a moment to register.
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 15_000);
        tunnel.once('connected', () => { clearTimeout(t); setTimeout(resolve, 1500); });
      });
      tunnel.on('exit', () => Object.assign(state, { status: 'off', url: null }));
      Object.assign(state, { status: 'on', url });
      console.log(`[tunnel] public link: ${url}`);
    } catch (e) {
      tunnel?.stop();
      tunnel = null;
      Object.assign(state, { status: 'error', url: null, error: e.message });
      console.error('[tunnel] failed:', e.message);
    } finally {
      starting = null;
    }
    return tunnelState();
  })();
  return starting;
}

export function stopTunnel() {
  tunnel?.stop();
  tunnel = null;
  Object.assign(state, { status: 'off', url: null, error: null });
  return tunnelState();
}

process.on('exit', () => tunnel?.stop());
