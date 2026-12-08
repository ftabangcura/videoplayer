// Video player: lists the entries of m3u playlists and streams them to the browser.
// The playlists' URLs stay on the server; the browser only sees <playlist>/stream/<number>.
// The files are H.264 MP4, which browsers play directly, so nothing is transcoded.
//
// The main playlist is served at /. Every other player gets its own list at /<name>, its
// upload page at /<name>/upload and its file <name>.m3u next to PLAYLIST_FILE.
// /dashboard links to all players and /dashboard/admin adds, renames and removes them.
// A guest login (see auth.js) sees and plays only the players the admin has marked for guests;
// it cannot upload, manage players or open the admin page.
// The player list is kept in players.json next to PLAYLIST_FILE; PLAYLISTS (comma
// separated names) only seeds it the first time.
//
// Playlists can be very large (100 MB+). Uploads stream to disk, and only a compact index
// (title, group, position of the address in the file) is kept in memory. The list is
// searched and paged on the server; stream addresses are read from the file on demand.
//
// Live channels (continuous MPEG-TS, which browsers cannot play) are repackaged to HLS by
// ffmpeg, one shared session per channel, stopped when its last viewer leaves.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const auth = require('./auth');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1'; // set HOST=0.0.0.0 to allow other devices
const PLAYLIST_FILE = process.env.PLAYLIST_FILE || path.join(__dirname, 'playlist.m3u');
const MAX_UPLOAD = (Number(process.env.MAX_UPLOAD_MB) || 300) * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20000; // time to wait for the source to start answering
const RESERVED = new Set(['api', 'stream', 'upload', 'dashboard', 'hls', 'hls.js', 'app.js', 'style.css']);
const MAX_PLAYERS = 20;
const PAGE_SIZE = 200;
const MAX_LIVE = Number(process.env.MAX_LIVE) || 4;          // live channels running at once
const LIVE_VIDEO = process.env.LIVE_VIDEO_ENCODER || 'copy';  // 'copy' repackages; e.g. libx264 re-encodes
const IDLE_MS = 20000;                                        // stop a channel this long after its last viewer goes quiet
const START_TIMEOUT_MS = 25000;
const HLS_ROOT = path.join(os.tmpdir(), `videoplayer-hls-${process.pid}`);

const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript'],
  '/hls.js': ['node_modules/hls.js/dist/hls.min.js', 'text/javascript'],
  '/style.css': ['public/style.css', 'text/css'],
  '/upload': ['public/upload.html', 'text/html; charset=utf-8'],
  '/dashboard': ['public/dashboard.html', 'text/html; charset=utf-8'],
  '/dashboard/admin': ['public/admin.html', 'text/html; charset=utf-8'],
};

const fail = (status, message) => Object.assign(new Error(message), { status });

// ---------- playlist index ----------

const EMPTY = { count: 0, titles: [], live: new Uint8Array(0), groupOf: new Uint32Array(0), starts: new Uint32Array(0), lens: new Uint16Array(0), groups: [], groupCounts: [], lower: null };

// The title follows the last comma after the attributes (attribute values may contain commas).
function parseExtinf(line) {
  const comma = line.indexOf(',', line.lastIndexOf('"') + 1);
  const group = line.includes('group-title=') ? (/group-title="([^"]*)"/.exec(line) || [])[1] || '' : '';
  const type = line.includes('tvg-type=') ? (/tvg-type="([^"]*)"/.exec(line) || [])[1] || '' : '';
  return { title: comma < 0 ? '' : line.slice(comma + 1).trim(), group, type: type.toLowerCase() };
}

const isHttp = (buf, s) => buf[s] === 0x68 && buf[s + 1] === 0x74 && buf[s + 2] === 0x74 && buf[s + 3] === 0x70 &&
  (buf[s + 4] === 0x3a || (buf[s + 4] === 0x73 && buf[s + 5] === 0x3a)); // "http:" or "https:"

// Reads the file in chunks (yielding to other requests between them) and records, for each
// stream address, its title, group and byte position. Never holds the whole file in memory.
async function buildIndex(file) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const titles = [], starts = [], lens = [], groupOf = [], liveFlags = [];
    const groupIds = new Map(), groups = [], groupCounts = [];
    let pending = null;

    const addLine = (buf, s, e, offset) => {
      while (e > s && (buf[e - 1] === 0x0d || buf[e - 1] === 0x20 || buf[e - 1] === 0x09)) e--;
      while (s < e && (buf[s] === 0x20 || buf[s] === 0x09)) s++;
      if (s >= e) return;
      if (buf[s] === 0x23) { // '#'
        if (e - s >= 7 && buf.toString('latin1', s, s + 7) === '#EXTINF') pending = parseExtinf(buf.toString('utf8', s, e));
        return;
      }
      if (isHttp(buf, s) && e - s < 65536) {
        const group = pending ? pending.group : '';
        let gi = groupIds.get(group);
        if (gi === undefined) { gi = groups.length; groupIds.set(group, gi); groups.push(group); groupCounts.push(0); }
        groupCounts[gi]++;
        titles.push((pending && pending.title) || `Item ${titles.length + 1}`);
        groupOf.push(gi);
        // Movies and series are files; anything else without a video file extension is a live channel.
        const type = pending ? pending.type : '';
        liveFlags.push(type === 'live' || (type !== 'movie' && type !== 'series' && !/\.(mp4|mkv|avi|m4v|mov|webm|flv|wmv|mpe?g)(\?|$)/i.test(buf.toString('latin1', s, e))) ? 1 : 0);
        starts.push(offset + s);
        lens.push(e - s);
      }
      pending = null;
    };

    const chunk = Buffer.allocUnsafe(1 << 20);
    let carry = Buffer.alloc(0);
    let carryOffset = 0; // file position of carry[0]
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, carryOffset + carry.length);
      const done = bytesRead === 0;
      const buf = done ? carry : Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
      let s = 0;
      for (let nl = buf.indexOf(0x0a, s); nl !== -1; nl = buf.indexOf(0x0a, s)) { addLine(buf, s, nl, carryOffset); s = nl + 1; }
      if (done) { addLine(buf, s, buf.length, carryOffset); break; }
      carryOffset += s;
      carry = Buffer.from(buf.subarray(s)); // copy: buf may be large
      if (carry.length > 262144) { carryOffset += carry.length; carry = Buffer.alloc(0); } // a 'line' this long is not a playlist line
    }
    return { count: titles.length, titles, live: Uint8Array.from(liveFlags), groupOf: Uint32Array.from(groupOf), starts: Uint32Array.from(starts), lens: Uint16Array.from(lens), groups, groupCounts, lower: null };
  } finally {
    await fh.close();
  }
}

const DATA_DIR = path.dirname(PLAYLIST_FILE);
const PLAYERS_FILE = path.join(DATA_DIR, 'players.json');
const validName = name => /^[a-z0-9_-]{1,32}$/.test(name) && !RESERVED.has(name);
const cleanLabel = (label, fallback) => String(label || '').replace(/\s+/g, ' ').trim().slice(0, 40) || fallback;
const capitalise = name => name.replace(/^./, c => c.toUpperCase());
const listName = list => list.name || 'main';

const lists = new Map(); // '' is the main player
function addList(name, label) {
  lists.set(name, { name, label, guest: false, file: name ? path.join(DATA_DIR, `${name}.m3u`) : PLAYLIST_FILE, index: null, key: '', loading: null, loadingKey: '', uploading: false });
}

function savePlayers() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = `${PLAYERS_FILE}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify([...lists.values()].map(({ name, label, guest }) => ({ name, label, ...(guest && { guest: true }) })), null, 2)}\n`);
  fs.renameSync(temp, PLAYERS_FILE);
}

function loadPlayers() {
  addList('', 'Main');
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(PLAYERS_FILE, 'utf8')); } catch (err) {
    if (err.code !== 'ENOENT') console.error(`Cannot read ${PLAYERS_FILE} (${err.message}); using defaults`);
  }
  if (Array.isArray(saved)) {
    for (const { name, label, guest } of saved) {
      if (name === '') lists.get('').label = cleanLabel(label, 'Main');
      else if (typeof name === 'string' && validName(name)) addList(name, cleanLabel(label, capitalise(name)));
      else continue;
      lists.get(name).guest = guest === true;
    }
  } else {
    for (const name of (process.env.PLAYLISTS || '').split(',').map(n => n.trim().toLowerCase()).filter(Boolean)) {
      if (validName(name)) addList(name, capitalise(name)); else console.error(`Ignoring invalid player name '${name}'`);
    }
  }
}
loadPlayers();

// Returns the list's index, rebuilding it first if the file changed (so a replaced file needs
// no restart). Concurrent callers share one rebuild.
async function ensureIndex(list) {
  for (;;) {
    let st;
    try { st = await fs.promises.stat(list.file); } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      list.index = EMPTY; // no playlist yet: upload one
      list.key = '';
      return EMPTY;
    }
    const key = `${st.mtimeMs}:${st.size}`;
    if (list.index && list.key === key) return list.index;
    if (!list.loading || list.loadingKey !== key) {
      list.loadingKey = key;
      const started = Date.now();
      list.loading = buildIndex(list.file).then(index => {
        list.index = index;
        list.key = key;
        console.log(`Indexed ${index.count} entries from playlist '${listName(list)}' in ${Date.now() - started} ms`);
      }).finally(() => { if (list.loadingKey === key) list.loading = null; });
    }
    await list.loading;
  }
}

// Page of matching entries. Every word of q must appear in the title.
function search(index, q, group, offset, limit) {
  let gi = -1;
  if (group) { gi = index.groups.indexOf(group); if (gi < 0) return { total: 0, items: [] }; }
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length && !index.lower) index.lower = index.titles.map(t => t.toLowerCase());
  const ids = [];
  let total = 0;
  for (let i = 0; i < index.count; i++) {
    if (gi >= 0 && index.groupOf[i] !== gi) continue;
    if (words.length) {
      const text = index.lower[i];
      if (!words.every(w => text.includes(w))) continue;
    }
    if (total >= offset && ids.length < limit) ids.push(i);
    total++;
  }
  return { total, items: ids.map(id => ({ id, title: index.titles[id], group: index.groups[index.groupOf[id]], live: index.live[id] === 1 })) };
}

// The stream address is read from the file only when a video is played.
async function addressOf(list, index, id) {
  if (!(id >= 0 && id < index.count)) return null;
  const fh = await fs.promises.open(list.file, 'r');
  try {
    const buf = Buffer.alloc(index.lens[id]);
    await fh.read(buf, 0, buf.length, index.starts[id]);
    const url = buf.toString('utf8');
    return /^https?:\/\//i.test(url) ? url : null;
  } finally {
    await fh.close();
  }
}

// ---------- live channels ----------

function findFfmpeg() {
  return [process.env.FFMPEG_PATH, 'ffmpeg'].filter(Boolean).find(c => spawnSync(c, ['-version'], { windowsHide: true }).status === 0) || null;
}
const FFMPEG = findFfmpeg();

function ffmpegArgs(url, dir) {
  const video = LIVE_VIDEO === 'copy'
    ? ['-c:v', 'copy']
    : ['-c:v', LIVE_VIDEO, '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-force_key_frames', 'expr:gte(t,n_forced*2)'];
  return [
    '-hide_banner', '-loglevel', 'warning', '-nostats',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-rw_timeout', '15000000',
    '-fflags', '+genpts+discardcorrupt',
    '-i', url,
    '-map', '0:v:0', '-map', '0:a:0?',
    ...video,
    '-c:a', 'aac', '-ac', '2', '-b:a', '128k', '-af', 'aresample=async=1',
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '8',
    '-hls_flags', 'delete_segments+independent_segments+omit_endlist',
    '-hls_segment_filename', path.join(dir, 'seg%d.ts'),
    path.join(dir, 'index.m3u8'),
  ];
}

const sessions = new Map(); // id -> { id, key, list (player name), dir, proc, viewers: Map(viewer -> last seen), log, exited, done }
let nextSession = 1;
let queue = Promise.resolve(); // serialises starting and stopping, so limits are checked fairly
const locked = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };
const redact = text => text.replace(/https?:\/\/\S+/g, '<address>');

function stopSession(session) {
  sessions.delete(session.id);
  if (!session.exited) session.proc.kill('SIGKILL');
  return session.done.then(() => fs.promises.rm(session.dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {}));
}

async function releaseViewer(viewer, keep) {
  for (const s of [...sessions.values()]) {
    if (s === keep || !s.viewers.delete(viewer)) continue;
    if (s.viewers.size === 0) await stopSession(s);
  }
}

function startSession(key, url, listName) {
  const id = String(nextSession++);
  const dir = path.join(HLS_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const proc = spawn(FFMPEG, ffmpegArgs(url, dir), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const session = { id, key, list: listName, dir, proc, viewers: new Map(), log: '', exited: false };
  proc.stderr.on('data', d => { session.log = (session.log + d).slice(-4000); });
  session.done = new Promise(resolve => {
    const finish = () => { session.exited = true; resolve(); };
    proc.on('close', finish);
    proc.on('error', err => { session.log += err.message; finish(); });
  });
  sessions.set(id, session);
  return session;
}

function describeFailure(log) {
  if (/40[134]|forbidden|unauthori|45\d/i.test(log)) return 'The source refused this channel. It may be offline, or your account may be at its connection limit.';
  if (/timed out|refused|unreachable|resolve|connection/i.test(log)) return 'Cannot reach the video source.';
  return 'No video received from this channel. It may be offline.';
}

async function waitForPlaylist(session) {
  const playlist = path.join(session.dir, 'index.m3u8');
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (session.exited || !sessions.has(session.id)) break;
    try {
      if (((await fs.promises.readFile(playlist, 'utf8')).match(/#EXTINF/g) || []).length >= 2) return true;
    } catch { /* not written yet */ }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

async function watchLive(list, id, viewer) {
  if (!FFMPEG) throw fail(500, 'ffmpeg was not found, so live channels cannot play.');
  const url = await addressOf(list, await ensureIndex(list), id);
  if (!url) throw fail(404, 'Unknown video');
  const key = `${list.name}:${id}`;
  const session = await locked(async () => {
    let s = [...sessions.values()].find(x => x.key === key && !x.exited);
    await releaseViewer(viewer, s); // a viewer watches one channel at a time
    if (!s) {
      if (sessions.size >= MAX_LIVE) throw fail(503, `Only ${MAX_LIVE} live channels can run at once. Stop one first.`);
      s = startSession(key, url, list.name);
    }
    s.viewers.set(viewer, Date.now());
    return s;
  });
  if (!(await waitForPlaylist(session))) {
    if (session.log) console.error(`[live ${key}] ${redact(session.log.trim())}`);
    const message = describeFailure(session.log);
    await locked(() => (sessions.has(session.id) ? stopSession(session) : null));
    throw fail(502, message);
  }
  session.viewers.set(viewer, Date.now());
  return { playlist: `/hls/${session.id}/index.m3u8?v=${encodeURIComponent(viewer)}` };
}

// Stop channels nobody is watching any more (closed tab, lost connection).
setInterval(() => locked(async () => {
  for (const s of [...sessions.values()]) {
    for (const [viewer, seen] of s.viewers) if (Date.now() - seen > IDLE_MS) s.viewers.delete(viewer);
    if (s.viewers.size === 0 || s.exited) await stopSession(s);
  }
}), 5000).unref();

// ---------- upload ----------

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) return reject(fail(413, 'Request is too large'));
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Rejects POSTs sent by other websites.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // not a browser, e.g. curl
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

const tooLarge = () => fail(413, `File is too large (the limit is ${Math.round(MAX_UPLOAD / 1048576)} MB)`);

// Streams the body to a temporary file, checks it, then swaps it in. The previous playlist is
// kept as <file>.previous (a hard link, so no copy of a large file is made).
async function upload(req, res, list) {
  if (!sameOrigin(req)) return send(res, 403, { error: 'Cross-site request refused' });
  if (Number(req.headers['content-length']) > MAX_UPLOAD) {
    res.setHeader('Connection', 'close');
    return send(res, 413, { error: tooLarge().message });
  }
  if (list.uploading) return send(res, 409, { error: 'An upload for this player is already in progress.' });
  list.uploading = true;
  const temp = `${list.file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    let size = 0;
    let head = Buffer.alloc(0);
    const counter = new Transform({
      transform(chunk, _, done) {
        size += chunk.length;
        if (size > MAX_UPLOAD) return done(tooLarge());
        if (head.length < 64) head = Buffer.concat([head, chunk.subarray(0, 64 - head.length)]);
        done(null, chunk);
      },
    });
    await pipeline(req, counter, fs.createWriteStream(temp, { mode: 0o600 }));
    if (!head.toString('utf8').replace(/^﻿/, '').trimStart().startsWith('#EXTM3U')) {
      throw fail(400, 'This is not an m3u playlist (it should start with #EXTM3U).');
    }
    const index = await buildIndex(temp);
    if (!index.count) throw fail(400, 'No http(s) stream addresses were found in the file.');
    try { await fs.promises.unlink(`${list.file}.previous`); } catch { /* none yet */ }
    try { await fs.promises.link(list.file, `${list.file}.previous`); } catch { /* first upload */ }
    await fs.promises.rename(temp, list.file); // never leaves a half-written playlist
    const st = await fs.promises.stat(list.file);
    list.index = index; // the offsets are valid for the renamed file
    list.key = `${st.mtimeMs}:${st.size}`;
    console.log(`Playlist '${listName(list)}' replaced by upload: ${index.count} entries, ${Math.round(size / 1048576)} MB`);
    send(res, 200, { entries: index.count });
  } catch (err) {
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw err;
  } finally {
    list.uploading = false;
  }
}

// ---------- player management ----------

// Admins see every player and which ones guests may use; guests see only their own.
const playerInfo = async (list, admin) => ({ name: list.name, label: list.label, path: list.name ? `/${list.name}` : '/', videos: (await ensureIndex(list)).count, ...(admin && { guest: list.guest }) });
const allPlayers = admin => Promise.all([...lists.values()].filter(l => admin || l.guest).map(l => playerInfo(l, admin)));
const mayUse = (role, list) => role === 'admin' || list.guest;

async function readJson(req) {
  if (!sameOrigin(req)) throw fail(403, 'Cross-site request refused');
  if (!/^application\/json/.test(req.headers['content-type'] || '')) throw fail(415, 'Expected JSON');
  try { return JSON.parse((await readBody(req, 4096)).toString('utf8')) || {}; } catch (err) {
    throw fail(err.status || 400, err.status ? err.message : 'Invalid JSON');
  }
}

// POST /api/players, /api/players/update, /api/players/remove
async function managePlayers(req, res, action) {
  const body = await readJson(req);
  const name = typeof body.name === 'string' ? body.name.trim().toLowerCase() : '';
  if (action === 'add') {
    if (!validName(name)) return send(res, 400, { error: 'Use 1-32 lowercase letters, numbers, dash or underscore. Names like api, upload and dashboard are reserved.' });
    if (lists.has(name)) return send(res, 409, { error: `A player named '${name}' already exists.` });
    if (lists.size >= MAX_PLAYERS) return send(res, 400, { error: `At most ${MAX_PLAYERS} players.` });
    addList(name, cleanLabel(body.label, capitalise(name)));
  } else {
    const list = lists.get(name);
    if (!list) return send(res, 404, { error: 'No such player.' });
    if (action === 'update') {
      list.label = cleanLabel(body.label, list.label);
      if (typeof body.guest === 'boolean') list.guest = body.guest;
    }
    else if (!name) return send(res, 400, { error: 'The main player cannot be removed.' });
    else lists.delete(name); // its playlist file stays in the volume, so adding the name again restores it
  }
  savePlayers();
  console.log(`Players: ${action} '${name || 'main'}'`);
  send(res, 200, await allPlayers(true));
}

// ---------- HTTP ----------

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];

// Relays the source's answer, including partial content, so seeking works.
async function stream(req, res, id, url) {
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  let upstream;
  try {
    upstream = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
    });
  } catch (err) {
    if (controller.signal.aborted) return;
    // Log the reason only: the message may contain the source address.
    console.error(`[${id}] source unreachable (${err.cause?.code || err.name})`);
    return send(res, 502, { error: 'Cannot reach the video source.' });
  }
  if (!upstream.ok && upstream.status !== 206) {
    console.error(`[${id}] source answered HTTP ${upstream.status}`);
    upstream.body?.cancel().catch(() => {});
    return send(res, upstream.status === 404 ? 404 : 502, { error: `The source refused this video (HTTP ${upstream.status}).` });
  }
  const out = { 'Cache-Control': 'no-store' };
  for (const name of PASS_HEADERS) if (upstream.headers.has(name)) out[name] = upstream.headers.get(name);
  if (upstream.status === 206) out['accept-ranges'] = 'bytes';
  res.writeHead(upstream.status, out);
  if (req.method === 'HEAD' || !upstream.body) return res.end();
  const body = Readable.fromWeb(upstream.body);
  body.on('error', () => res.destroy());
  body.pipe(res);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');

  if (req.method === 'POST' && !auth.sameOrigin(req)) return send(res, 403, { error: 'Cross-site request refused' });
  if (req.method === 'POST' && url.pathname === '/login') return auth.login(req, res);
  if (req.method === 'POST' && url.pathname === '/logout') return auth.logout(req, res);
  if (req.method === 'GET' && url.pathname === '/login') {
    return send(res, 200, await fs.promises.readFile(path.join(__dirname, 'public/login.html')), 'text/html; charset=utf-8');
  }
  // Everything except the login page and its stylesheet needs a session.
  if (url.pathname !== '/style.css' && !auth.signedIn(req)) {
    if (req.method === 'GET' && (req.headers.accept || '').includes('text/html')) {
      return auth.redirect(res, `/login?next=${encodeURIComponent(url.pathname)}`);
    }
    return send(res, 401, { error: 'Sign in required' });
  }
  const role = auth.role(req);
  if (req.method === 'GET' && url.pathname === '/api/session') return send(res, 200, { login: auth.enabled, role, guestLogin: auth.guestEnabled });

  if (req.method === 'GET' && url.pathname === '/api/players') return send(res, 200, await allPlayers(role === 'admin'));
  const manage = req.method === 'POST' && /^\/api\/players(?:\/(update|remove))?$/.exec(url.pathname);
  if (manage) {
    if (role !== 'admin') return send(res, 403, { error: 'Only the admin can manage players.' });
    return managePlayers(req, res, manage[1] || 'add');
  }

  // /<name>/... selects that playlist; everything else belongs to the main one.
  let list = lists.get('');
  let route = url.pathname.replace(/(.)\/+$/, '$1');
  const prefix = /^\/([a-z0-9_-]+)(\/.*)?$/.exec(route);
  if (prefix && lists.has(prefix[1])) { list = lists.get(prefix[1]); route = (prefix[2] || '/').replace(/(.)\/+$/, '$1'); }

  // Guests get the pages and streams of the players marked for them, nothing else.
  const adminOnly = route === '/upload' || url.pathname === '/dashboard/admin';
  if (role !== 'admin' && (adminOnly || (route !== '/dashboard' && !STATIC[url.pathname]?.[0].endsWith('.css') && !mayUse(role, list)))) {
    if (req.method === 'GET' && (req.headers.accept || '').includes('text/html')) return auth.redirect(res, '/dashboard');
    return send(res, 403, { error: 'Your login does not have access to this.' });
  }

  if (req.method === 'GET' && STATIC[route]) {
    const [file, type] = STATIC[route];
    return send(res, 200, await fs.promises.readFile(path.join(__dirname, file)), type);
  }
  if (req.method === 'GET' && route === '/api/videos') {
    // ?q=words&group=name&offset=0&limit=200. The source addresses are never included.
    const p = url.searchParams;
    const offset = Math.max(0, parseInt(p.get('offset'), 10) || 0);
    const limit = Math.min(500, Math.max(1, parseInt(p.get('limit'), 10) || PAGE_SIZE));
    return send(res, 200, search(await ensureIndex(list), (p.get('q') || '').slice(0, 200), p.get('group') || '', offset, limit));
  }
  if (req.method === 'GET' && route === '/api/groups') {
    const index = await ensureIndex(list);
    return send(res, 200, index.groups.map((name, i) => ({ name, count: index.groupCounts[i] })).filter(g => g.name).sort((a, b) => a.name.localeCompare(b.name)));
  }
  if (req.method === 'POST' && route === '/upload') return upload(req, res, list);
  const viewer = (url.searchParams.get('v') || '').slice(0, 64);
  if (req.method === 'POST' && route === '/api/watch' && viewer) {
    return send(res, 200, await watchLive(list, Number(url.searchParams.get('id')), viewer));
  }
  if (req.method === 'POST' && route === '/api/stop' && viewer) {
    await locked(() => releaseViewer(viewer));
    return send(res, 200, {});
  }
  const hls = route.match(/^\/hls\/(\d+)\/(index\.m3u8|seg\d+\.ts)$/);
  if (req.method === 'GET' && hls) {
    const session = sessions.get(hls[1]);
    if (!session) return send(res, 404, { error: 'Stream ended' });
    if (role !== 'admin' && !lists.get(session.list)?.guest) return send(res, 403, { error: 'Your login does not have access to this.' });
    if (viewer) session.viewers.set(viewer, Date.now());
    const data = await fs.promises.readFile(path.join(session.dir, hls[2])).catch(() => null);
    if (!data) return send(res, 404, { error: 'Not found' });
    return send(res, 200, data, hls[2].endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl');
  }
  const match = route.match(/^\/stream\/(\d{1,8})$/);
  if (match && (req.method === 'GET' || req.method === 'HEAD')) {
    const id = Number(match[1]);
    const url2 = await addressOf(list, await ensureIndex(list), id);
    if (!url2) return send(res, 404, { error: 'Unknown video' });
    return stream(req, res, id, url2);
  }
  send(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    console.error(err.message);
    // Errors that carry a status (too large, bad request) are meant for the user; others are not.
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
    else res.destroy();
  });
});
server.requestTimeout = 15 * 60 * 1000; // a large upload may take a while

function shutdown() {
  server.close();
  for (const s of sessions.values()) s.proc.kill('SIGKILL');
  try { fs.rmSync(HLS_ROOT, { recursive: true, force: true }); } catch { /* temp folder */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Clear half-written uploads left by a crash.
try {
  for (const f of fs.readdirSync(DATA_DIR)) if (/\.tmp$/.test(f) && f !== 'players.json.tmp') fs.rmSync(path.join(DATA_DIR, f), { force: true });
} catch { /* data folder does not exist yet */ }

server.listen(PORT, HOST, () => {
  console.log(`Video player: http://localhost:${PORT}  (players: ${[...lists.values()].map(listName).join(', ')})`);
  console.log(auth.enabled ? 'Login: on' : 'Login: OFF (do not expose this to the internet)');
  console.log(FFMPEG ? `Live channels: ffmpeg ready (video: ${LIVE_VIDEO}, up to ${MAX_LIVE} at once)` : 'WARNING: ffmpeg not found, live channels will not play.');
  // Index in the background; requests wait for it if they arrive first.
  for (const list of lists.values()) {
    ensureIndex(list).then(index => {
      if (!index.count) console.log(`No playlist '${listName(list)}' yet. Upload one at /${list.name ? `${list.name}/` : ''}upload.`);
    }).catch(err => console.error(`Cannot read the playlist at ${list.file}: ${err.message}`));
  }
});
