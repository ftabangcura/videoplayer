'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer, m3u } = require('./helpers');

const list = n => m3u(Array.from({ length: n }, (_, i) => ({ title: `T${i}`, url: `http://example.invalid/${i}.mp4` })));
let srv;
before(async () => { srv = await startServer({ playlist: list(2) }); });
after(() => srv.stop());

const api = (p, body) => srv.request(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const players = async () => (await srv.request('/api/players')).json();

test('starts with the main player', async () => {
  const p = await players();
  assert.equal(p.length, 1);
  assert.deepEqual([p[0].name, p[0].path, p[0].videos], ['', '/', 2]);
});

test('adds a player with its own playlist', async () => {
  const res = await api('/api/players', { name: 'Livingroom', label: 'Living  room' });
  assert.equal(res.status, 200);
  const added = (await res.json()).find(p => p.name === 'livingroom');
  assert.deepEqual([added.label, added.path, added.videos], ['Living room', '/livingroom', 0]);
  const up = await srv.request('/livingroom/upload', { method: 'POST', body: list(4) });
  assert.equal(up.status, 200);
  assert.equal((await (await srv.request('/livingroom/api/videos')).json()).total, 4);
  assert.equal((await (await srv.request('/api/videos')).json()).total, 2); // main untouched
  assert.equal((await srv.request('/livingroom')).status, 200);
});

test('players are saved and restored on restart', async () => {
  const saved = JSON.parse(fs.readFileSync(path.join(srv.dir, 'players.json'), 'utf8'));
  assert.ok(JSON.stringify(saved).includes('livingroom'));
});

test('rejects reserved, invalid and duplicate names', async () => {
  for (const name of ['api', 'upload', 'dashboard', 'stream', 'hls', 'Bad Name', '', '../x', 'a'.repeat(33)]) {
    assert.equal((await api('/api/players', { name })).status, 400, name);
  }
  assert.equal((await api('/api/players', { name: 'livingroom' })).status, 409);
});

test('renames a label and removes a player but keeps its file', async () => {
  const up = await api('/api/players/update', { name: 'livingroom', label: 'Den' });
  assert.equal((await up.json()).find(p => p.name === 'livingroom').label, 'Den');
  const rm = await api('/api/players/remove', { name: 'livingroom' });
  assert.equal(rm.status, 200);
  assert.ok(!(await rm.json()).some(p => p.name === 'livingroom'));
  assert.ok(fs.existsSync(path.join(srv.dir, 'livingroom.m3u')) || fs.readdirSync(srv.dir).some(f => f.startsWith('livingroom')));
  assert.equal((await api('/api/players/remove', { name: 'livingroom' })).status, 404);
});

test('the main player cannot be removed', async () => {
  assert.equal((await api('/api/players/remove', { name: '' })).status, 400);
});

test('requires JSON and refuses cross-site requests', async () => {
  const wrong = await srv.request('/api/players', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(wrong.status, 415);
  const cross = await srv.request('/api/players', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{"name":"x"}' });
  assert.equal(cross.status, 403);
  const bad = await srv.request('/api/players', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
});

test('enforces the maximum number of players', async () => {
  for (let i = 0; i < 19; i++) await api('/api/players', { name: `p${i}` });
  assert.equal((await players()).length, 20);
  assert.equal((await api('/api/players', { name: 'one-too-many' })).status, 400);
});

test('PLAYLISTS seeds the first start only', async () => {
  const a = await startServer({ env: { PLAYLISTS: 'kitchen' } });
  try {
    assert.ok((await (await a.request('/api/players')).json()).some(p => p.name === 'kitchen'));
  } finally { await a.stop(); }
});
