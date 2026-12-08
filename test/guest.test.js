'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { startServer, startSource, m3u, signIn, PASSWORD, GUEST_PASSWORD } = require('./helpers');

let srv, source, admin, guest;
const json = (cookie, body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });
const as = cookie => ({ headers: { Cookie: cookie } });
const names = async cookie => (await (await srv.request('/api/players', as(cookie))).json()).map(p => p.name);

before(async () => {
  source = await startSource();
  const list = title => m3u([{ title, url: `${source.url}/video` }]);
  srv = await startServer({ login: true, guest: true, playlist: list('Main video') });
  admin = (await signIn(srv)).cookie;
  guest = (await signIn(srv, GUEST_PASSWORD, 'guest')).cookie;
  for (const name of ['kids', 'private']) {
    await srv.request('/api/players', json(admin, { name }));
    await srv.request(`/${name}/upload`, { method: 'POST', headers: { Cookie: admin }, body: list(`${name} video`) });
  }
});
after(async () => { await srv.stop(); await source.close(); });

test('the guest can sign in, with the right password only', async () => {
  assert.ok(guest);
  assert.equal((await signIn(srv, PASSWORD, 'guest')).cookie, null);
  assert.equal((await signIn(srv, GUEST_PASSWORD, 'admin')).cookie, null);
  assert.deepEqual(await (await srv.request('/api/session', as(guest))).json(), { login: true, role: 'guest', guestLogin: true });
});

test('a guest sees no players until the admin allows one', async () => {
  assert.deepEqual(await names(guest), []);
  assert.deepEqual((await names(admin)).sort(), ['', 'kids', 'private']);
});

test('the admin marks players for guests, and only those appear', async () => {
  const res = await srv.request('/api/players/update', json(admin, { name: 'kids', guest: true }));
  assert.equal((await res.json()).find(p => p.name === 'kids').guest, true);
  assert.deepEqual(await names(guest), ['kids']);
  const seen = await (await srv.request('/api/players', as(guest))).json();
  assert.equal('guest' in seen[0], false); // guests are not told about the setting
});

test('a guest can browse and play an allowed player', async () => {
  assert.equal((await (await srv.request('/kids/api/videos', as(guest))).json()).total, 1);
  assert.equal((await srv.request('/kids/api/groups', as(guest))).status, 200);
  assert.equal((await srv.request('/kids', { ...as(guest), headers: { Cookie: guest, Accept: 'text/html' } })).status, 200);
  const video = await srv.request('/kids/stream/0', as(guest));
  assert.equal(video.status, 200);
  assert.equal(Buffer.from(await video.arrayBuffer()).length, source.body.length);
});

test('a guest cannot reach other players, in any form', async () => {
  for (const p of ['/', '/private', '/private/api/videos', '/private/api/groups', '/private/stream/0', '/api/videos', '/stream/0', '/unknown/api/videos']) {
    assert.equal((await srv.request(p, as(guest))).status, 403, p);
  }
  const page = await srv.request('/private', { headers: { Cookie: guest, Accept: 'text/html' } });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), '/dashboard');
  assert.equal((await srv.request('/private/api/watch?id=0&v=abc', { method: 'POST', headers: { Cookie: guest } })).status, 403);
});

test('a guest cannot upload or manage players, but the admin still can', async () => {
  assert.equal((await srv.request('/kids/upload', { method: 'POST', headers: { Cookie: guest }, body: m3u([]) })).status, 403);
  assert.equal((await srv.request('/upload', { method: 'POST', headers: { Cookie: guest }, body: m3u([]) })).status, 403);
  assert.equal((await srv.request('/kids/upload', as(guest))).status, 403);
  assert.equal((await srv.request('/dashboard/admin', as(guest))).status, 403);
  for (const [p, body] of [['/api/players', { name: 'mine' }], ['/api/players/update', { name: 'kids', guest: false }], ['/api/players/update', { name: 'private', guest: true }], ['/api/players/remove', { name: 'kids' }]]) {
    assert.equal((await srv.request(p, json(guest, body))).status, 403, p);
  }
  assert.deepEqual(await names(guest), ['kids']);
  assert.equal((await srv.request('/dashboard', as(guest))).status, 200);
  assert.equal((await srv.request('/dashboard/admin', as(admin))).status, 200);
});

test('the guest can use the main player once it is allowed, and loses access when it is withdrawn', async () => {
  await srv.request('/api/players/update', json(admin, { name: '', guest: true }));
  assert.equal((await (await srv.request('/api/videos', as(guest))).json()).total, 1);
  await srv.request('/api/players/update', json(admin, { name: '', guest: false }));
  assert.equal((await srv.request('/api/videos', as(guest))).status, 403);
  await srv.request('/api/players/update', json(admin, { name: 'kids', guest: false }));
  assert.equal((await srv.request('/kids/api/videos', as(guest))).status, 403); // effective at once, same session
});

test('the setting survives in players.json and is not set by label-only updates', async () => {
  await srv.request('/api/players/update', json(admin, { name: 'kids', guest: true }));
  await srv.request('/api/players/update', json(admin, { name: 'kids', label: 'Kids room' }));
  const saved = JSON.parse(fs.readFileSync(path.join(srv.dir, 'players.json'), 'utf8'));
  assert.equal(saved.find(p => p.name === 'kids').guest, true);
  assert.equal(saved.find(p => p.name === 'private').guest, undefined);
});

test('the admin keeps using a player that is not marked for guests', async () => {
  assert.equal((await (await srv.request('/private/api/videos', as(admin))).json()).total, 1);
});

test('a guest is signed out like anyone else', async () => {
  const { cookie } = await signIn(srv, GUEST_PASSWORD, 'guest');
  await srv.request('/logout', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal((await srv.request('/api/players', as(cookie))).status, 401);
});

test('the server refuses unsafe guest settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-guest-'));
  const start = env => spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { PATH: process.env.PATH, PORT: '0', PLAYLIST_FILE: path.join(dir, 'p.m3u'), ...env }, encoding: 'utf8', timeout: 8000,
  });
  try {
    const noAdmin = start({ GUEST_PASSWORD: 'guest horse battery' });
    assert.notEqual(noAdmin.status, 0);
    assert.match(noAdmin.stderr, /needs the admin login/);
    const same = start({ AUTH_PASSWORD: PASSWORD, GUEST_PASSWORD: 'guest horse battery', GUEST_USER: 'Admin' });
    assert.notEqual(same.status, 0);
    assert.match(same.stderr, /must differ/);
    const short = start({ AUTH_PASSWORD: PASSWORD, GUEST_PASSWORD: 'short' });
    assert.notEqual(short.status, 0);
    assert.match(short.stderr, /guest login password must be at least 12/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
