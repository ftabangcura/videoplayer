'use strict';
// Starts the real server as a child process against a scratch data folder, plus a fake video source.
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PASSWORD = 'correct horse battery';
const GUEST_PASSWORD = 'guest horse battery';

function freePort() {
  return new Promise(resolve => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Options: env (extra environment), login (true to enable the password), guest (true to also
// enable the guest login; needs login), playlist (file text).
async function startServer({ env = {}, login = false, guest = false, playlist } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-'));
  const file = path.join(dir, 'playlist.m3u');
  if (playlist !== undefined) fs.writeFileSync(file, playlist);
  const pwFile = path.join(dir, 'password');
  fs.writeFileSync(pwFile, PASSWORD);
  const guestFile = path.join(dir, 'guest-password');
  fs.writeFileSync(guestFile, GUEST_PASSWORD);
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      PATH: process.env.PATH, PORT: String(port), HOST: '127.0.0.1', PLAYLIST_FILE: file,
      FFMPEG_PATH: '/nonexistent', ...(login ? { AUTH_PASSWORD_FILE: pwFile } : {}), ...(guest ? { GUEST_PASSWORD_FILE: guestFile } : {}), ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${log}`)), 10000);
    const check = setInterval(() => { if (log.includes('Video player:')) { clearTimeout(timer); clearInterval(check); resolve(); } }, 20);
    child.on('exit', code => { clearTimeout(timer); clearInterval(check); reject(new Error(`server exited (${code}):\n${log}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    base, dir, file, log: () => log,
    request: (p, opts = {}) => fetch(base + p, { redirect: 'manual', ...opts }),
    async stop() { child.removeAllListeners('exit'); child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

// A video source: serves /video (with Range support), /redirect -> /video, /missing (404).
function startSource(body = Buffer.from('0123456789'.repeat(100))) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/video' }); return res.end(); }
    if (req.url !== '/video') { res.writeHead(404); return res.end(); }
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : body.length - 1;
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${start}-${end}/${body.length}`, 'Content-Length': end - start + 1 });
      return res.end(body.subarray(start, end + 1));
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': body.length });
    res.end(body);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, body, seen, close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }),
  })));
}

// Builds a playlist text. entries: [{ title, group, type, url }]
function m3u(entries) {
  return `#EXTM3U\n${entries.map(e =>
    `#EXTINF:-1 tvg-id="" ${e.type ? `tvg-type="${e.type}" ` : ''}group-title="${e.group || ''}",${e.title}\n${e.url}\n`).join('')}`;
}

// Logs in and returns the Cookie header value.
async function signIn(srv, password = PASSWORD, user = 'admin') {
  const res = await srv.request('/login', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: user, password }),
  });
  const set = res.headers.get('set-cookie');
  return { res, cookie: set ? set.split(';')[0] : null };
}

module.exports = { PASSWORD, GUEST_PASSWORD, startServer, startSource, m3u, signIn };
