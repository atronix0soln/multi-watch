// Landing page: create or join a room, and (on the PC running Watchparty) the public link.
import { icon } from './icons.js';
import { bindThemeSwitches } from './theme.js';

const $ = (id) => document.getElementById(id);
bindThemeSwitches();

const nameInput = $('nameInput');
const codeInput = $('codeInput');
const err = $('formError');
try { nameInput.value = localStorage.getItem('wp.name') || ''; } catch {}

const saveName = () => {
  const n = nameInput.value.trim();
  if (!n) { nameInput.focus(); err.textContent = 'Enter your name first.'; return false; }
  try { localStorage.setItem('wp.name', n); } catch {}
  return true;
};

$('startForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  err.textContent = '';
  if (!saveName()) return;
  $('createBtn').disabled = true;
  try {
    const { id } = await (await fetch('/api/rooms', { method: 'POST' })).json();
    location.href = `/room/${id}`;
  } catch {
    $('createBtn').disabled = false;
    err.textContent = 'Could not reach Watchparty. Is it still running?';
  }
});

const join = async () => {
  err.textContent = '';
  if (!saveName()) return;
  const raw = codeInput.value.trim();
  const code = (raw.match(/room\/([A-Za-z0-9]+)/)?.[1] || raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!code) { err.textContent = 'Enter a room code.'; codeInput.focus(); return; }
  try {
    const { exists } = await (await fetch(`/api/rooms/${code}`)).json();
    if (!exists) { err.textContent = 'No room with that code. It may have expired.'; return; }
    location.href = `/room/${code}`;
  } catch {
    err.textContent = 'Could not reach Watchparty. Is it still running?';
  }
};
$('joinBtn').addEventListener('click', join);
codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); join(); } });

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.style.cssText = 'position:fixed;opacity:0';
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

// ---------- public link (host PC only) ----------
// The tunnel lives in the server, so it keeps running when you go on to create a room;
// the room then uses it for its invite link.

let tunnel = { status: 'off' };
let pollTimer = null;
let offArmed = null;

function chip(kind, text, ic) {
  const el = document.createElement('span');
  el.className = `pc pc--${kind}`;
  el.append(ic === 'spin' ? Object.assign(document.createElement('span'), { className: 'spinner' }) : icon(ic), text);
  return el;
}

function renderPublic() {
  const { status, url, error } = tunnel;
  const busy = status === 'starting' || status === 'installing';
  const on = status === 'on';
  $('publicStatus').replaceChildren(
    on ? chip('ok', 'On', 'check')
      : busy ? chip('warn', 'Starting… (about 1 min)', 'spin')
        : status === 'error' ? chip('bad', 'Didn’t start', 'danger')
          : chip('info', 'Off', 'info'),
  );
  if (status === 'error' && error) $('publicStatus').append(Object.assign(document.createElement('span'), { className: 'public-err', textContent: error }));
  $('publicUrlRow').classList.toggle('hidden', !on);
  if (on) $('publicUrl').value = url;
  $('publicHint').textContent = on
    ? 'Rooms you create now use this link in their invite, so friends anywhere can join.'
    : busy ? 'You can create your room now; its invite switches to the public link when it’s ready.'
      : 'For friends who aren’t on your Wi-Fi. Turn it on before you invite them; it takes about a minute.';
  $('publicOn').classList.toggle('hidden', on);
  $('publicOn').disabled = busy;
  $('publicOn').lastChild.textContent = status === 'error' ? 'Try again' : 'Turn on public link';
  $('publicOff').classList.toggle('hidden', !on);
  if (!on) disarmOff();
}

function disarmOff() {
  clearTimeout(offArmed);
  offArmed = null;
  $('publicOff').textContent = 'Turn off';
  $('publicOff').classList.remove('btn--bad');
}

async function refreshHost() {
  try {
    const info = await (await fetch('/api/host')).json();
    if (!info.isHost) return false;
    tunnel = info.tunnel;
    renderPublic();
    // A start begun elsewhere (another tab, a room) shows up here too.
    clearTimeout(pollTimer);
    if (tunnel.status === 'starting' || tunnel.status === 'installing') pollTimer = setTimeout(refreshHost, 3000);
    return true;
  } catch {
    return false;
  }
}

async function postTunnel(body) {
  const res = await fetch('/api/tunnel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}

$('publicOn').addEventListener('click', async () => {
  tunnel = { status: 'starting' };
  renderPublic();
  pollTimer = setTimeout(refreshHost, 3000);
  try {
    tunnel = await postTunnel({});
  } catch (e) {
    tunnel = { status: 'error', error: e.message };
  }
  clearTimeout(pollTimer);
  renderPublic();
  if (tunnel.status === 'on') $('publicCopy').focus();
});

$('publicCopy').addEventListener('click', async () => {
  await copyText($('publicUrl').value);
  $('publicCopy').textContent = 'Copied';
  setTimeout(() => { $('publicCopy').textContent = 'Copy'; }, 2000);
});
$('publicUrl').addEventListener('focus', () => $('publicUrl').select());

// Two clicks, so nobody cuts off their friends by accident.
$('publicOff').addEventListener('click', async () => {
  if (!offArmed) {
    $('publicOff').textContent = 'Cut off public guests?';
    $('publicOff').classList.add('btn--bad');
    offArmed = setTimeout(disarmOff, 4000);
    return;
  }
  disarmOff();
  try {
    tunnel = await postTunnel({ stop: true });
  } catch (e) {
    tunnel = { status: 'error', error: e.message };
  }
  renderPublic();
});

refreshHost().then((isHost) => { if (isHost) $('publicCard').classList.remove('hidden'); });
