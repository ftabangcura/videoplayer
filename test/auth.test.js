'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { startServer, m3u, signIn, PASSWORD } = require('./helpers');

let srv;
before(async () => { srv = await startServer({ login: true, playlist: m3u([{ title: 'A', url: 'http://example.invalid/a.mp4' }]) }); });
after(() => srv.stop());

test('everything but the login page and stylesheet needs a session', async () => {
  for (const p of ['/api/videos', '/api/players', '/stream/0', '/upload', '/api/groups']) {
    const res = await srv.request(p, { headers: { Accept: 'application/json' } });
    assert.equal(res.status, 401, p);
  }
  assert.equal((await srv.request('/login')).status, 200);
  assert.equal((await srv.request('/style.css')).status, 200);
});

test('browsers are redirected to the login page and brought back afterwards', async () => {
  const res = await srv.request('/dashboard', { headers: { Accept: 'text/html' } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/login?next=%2Fdashboard');
});

test('uploads and player changes also need a session', async () => {
  assert.equal((await srv.request('/upload', { method: 'POST', body: m3u([]) })).status, 401);
  const res = await srv.request('/api/players', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"x"}' });
  assert.equal(res.status, 401);
});

test('a wrong password is refused and sets no cookie', async () => {
  const { res, cookie } = await signIn(srv, 'wrong password!!');
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /^\/login\?error=bad/);
  assert.equal(cookie, null);
});

test('a wrong user name is refused', async () => {
  const { cookie } = await signIn(srv, PASSWORD, 'someone');
  assert.equal(cookie, null);
});

test('signing in gives a hardened cookie and access', async () => {
  const { res, cookie } = await signIn(srv);
  assert.equal(res.status, 303);
  assert.match(res.headers.get('set-cookie'), /HttpOnly/);
  assert.match(res.headers.get('set-cookie'), /SameSite=Strict/);
  assert.ok(cookie);
  const data = await (await srv.request('/api/videos', { headers: { Cookie: cookie } })).json();
  assert.equal(data.total, 1);
  assert.deepEqual(await (await srv.request('/api/session', { headers: { Cookie: cookie } })).json(), { login: true, role: 'admin', guestLogin: false });
});

test('user names are not case sensitive', async () => {
  assert.ok((await signIn(srv, PASSWORD, 'ADMIN')).cookie);
});

test('a forged or malformed cookie does not work', async () => {
  for (const c of ['session=' + 'a'.repeat(64), 'session=short', 'session=']) {
    assert.equal((await srv.request('/api/videos', { headers: { Cookie: c } })).status, 401, c);
  }
});

test('signing out ends the session', async () => {
  const { cookie } = await signIn(srv);
  const out = await srv.request('/logout', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(out.status, 303);
  assert.equal((await srv.request('/api/videos', { headers: { Cookie: cookie } })).status, 401);
});

test('only local paths are honoured after login', async () => {
  const go = async next => (await srv.request('/login', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: PASSWORD, next }),
  })).headers.get('location');
  assert.equal(await go('/dashboard'), '/dashboard');
  assert.equal(await go('//evil.example'), '/');
  assert.equal(await go('https://evil.example'), '/');
  assert.equal(await go('/\\evil.example'), '/');
});

test('cross-site POSTs are refused', async () => {
  const res = await srv.request('/login', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example' },
    body: new URLSearchParams({ username: 'admin', password: PASSWORD }),
  });
  assert.equal(res.status, 403);
});

test('too many failed attempts lock the address out, even for the right password', async () => {
  const locked = await startServer({ login: true, role: 'admin', guestLogin: false });
  try {
    for (let i = 0; i < 10; i++) await signIn(locked, 'wrong password!!');
    const { res, cookie } = await signIn(locked);
    assert.match(res.headers.get('location'), /error=locked/);
    assert.equal(cookie, null);
  } finally { await locked.stop(); }
});

test('a password shorter than 12 characters stops the server from starting', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pw-'));
  fs.writeFileSync(path.join(dir, 'pw'), 'short');
  const run = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, PORT: '0', AUTH_PASSWORD_FILE: path.join(dir, 'pw'), PLAYLIST_FILE: path.join(dir, 'p.m3u') },
    encoding: 'utf8', timeout: 8000,
  });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /at least 12 characters/);
});

test('with no password configured the login is off', async () => {
  const open = await startServer({ playlist: m3u([{ title: 'A', url: 'http://example.invalid/a.mp4' }]) });
  try {
    assert.equal((await open.request('/api/videos')).status, 200);
    assert.deepEqual(await (await open.request('/api/session')).json(), { login: false, role: 'admin', guestLogin: false });
  } finally { await open.stop(); }
});
