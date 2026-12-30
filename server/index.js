import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { attachRooms, createRoom, roomExists, roomCount } from './rooms.js';
import { proxyHandler, stats } from './proxy.js';
import { resolveLink } from './sniffer.js';
import { findBrowser } from './browser.js';
import { startTunnel, stopTunnel, tunnelState } from './tunnel.js';
import { isHostRequest } from './netguard.js';
import { resolveMagnet, torrentHandler, clearTorrentFolder, startTorrentStats } from './torrent.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, '..', 'public');
let port = Number(process.env.PORT) || 3000;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use(express.static(PUBLIC, { extensions: ['html'] }));

app.get('/room/:id', (req, res) => res.sendFile(path.join(PUBLIC, 'room.html')));

app.post('/api/rooms', (req, res) => res.json({ id: createRoom() }));
app.get('/api/rooms/:id', (req, res) => res.json({ exists: roomExists(req.params.id) }));

app.get('/api/resolve', async (req, res) => {
  const url = String(req.query.url || '').trim();
  if (!url) return res.status(400).json({ error: 'Paste a link first.' });
  if (/^magnet:/i.test(url)) {
    // The host PC joins the torrent swarm, so only it may open magnet links.
    if (!isHostMachine(req)) return res.status(403).json({ error: 'Only the computer running Watchparty can open magnet links. Ask the host to paste it.' });
    try {
      return res.json(await resolveMagnet(url));
    } catch (e) {
      return res.status(502).json({ error: e.message || 'Could not open that torrent.' });
    }
  }
  try {
    // deep=0: page scan only; deep=1: always also run the headless browser; default: only if nothing found.
    const deep = req.query.deep === '0' ? false : req.query.deep === '1' ? 'force' : true;
    res.json(await resolveLink(url, { deep }));
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message || 'Could not open that link.' });
  }
});

app.get(/^\/p\/.+/, proxyHandler);
app.get('/t/:hash/:idx/:name?', torrentHandler);

app.get('/api/stats', (req, res) => res.json({ ...stats, rooms: roomCount() }));

function isHostMachine(req) {
  return isHostRequest(req.socket.remoteAddress, req.headers);
}

function lanUrls() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${port}`);
}

app.get('/api/host', (req, res) => {
  const isHost = isHostMachine(req);
  res.json({
    isHost,
    tunnel: tunnelState(),
    lan: isHost ? lanUrls() : [],
    deepSniff: Boolean(findBrowser()),
  });
});

app.post('/api/tunnel', async (req, res) => {
  if (!isHostMachine(req)) return res.status(403).json({ error: 'Only the computer running Watchparty can do this.' });
  res.json(req.body?.stop ? stopTunnel() : await startTunnel(port));
});

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 2e6, pingInterval: 10000, pingTimeout: 15000 });
attachRooms(io);
// Torrent data from a previous run is never reused.
clearTorrentFolder();
startTorrentStats(io);

function listen() {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < 3020) {
      port++;
      listen();
    } else {
      throw err;
    }
  });
  server.listen(port, '0.0.0.0', () => {
    const browser = findBrowser();
    console.log('\n  Watchparty is running\n');
    console.log(`  On this PC:      http://localhost:${port}`);
    for (const u of lanUrls()) console.log(`  Same Wi-Fi/LAN:  ${u}`);
    console.log('  Friends elsewhere: click "Turn on public link" on the home page (or "Public link" in a room)\n');
    console.log(`  Deep page scan:  ${browser ? `using ${path.basename(browser)}` : 'unavailable (no Chrome/Edge found)'}\n`);
    if (process.env.OPEN_BROWSER === '1') {
      import('node:child_process').then(({ exec }) => {
        const url = `http://localhost:${port}`;
        const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
        exec(cmd);
      });
    }
  });
}
listen();
