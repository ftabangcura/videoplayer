'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { startServer, m3u } = require('./helpers');

const small = n => m3u(Array.from({ length: n }, (_, i) => ({ title: `Item ${i}`, group: 'G', url: `http://example.invalid/${i}.mp4` })));
let srv;
before(async () => { srv = await startServer({ env: { MAX_UPLOAD_MB: '1' } }); });
after(() => srv.stop());

const post = (body, headers = {}) => srv.request('/upload', { method: 'POST', body, headers });

test('starts empty', async () => {
  assert.equal((await (await srv.request('/api/videos')).json()).total, 0);
});

test('rejects a file that is not an m3u', async () => {
  const res = await post('hello world');
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /EXTM3U/);
});

test('rejects a playlist with no http addresses and leaves the folder clean', async () => {
  const res = await post('#EXTM3U\n#EXTINF:-1,Local\nfile.mp4\n');
  assert.equal(res.status, 400);
  assert.deepEqual(fs.readdirSync(srv.dir).filter(f => f.endsWith('.tmp')), []);
});

test('accepts a playlist and starts using it immediately', async () => {
  const res = await post(small(5));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).entries, 5);
  assert.equal((await (await srv.request('/api/videos')).json()).total, 5);
});

test('keeps the previous playlist and swaps atomically', async () => {
  await post(small(3));
  assert.equal((await (await srv.request('/api/videos')).json()).total, 3);
  assert.ok(fs.existsSync(`${srv.file}.previous`));
  assert.equal(fs.readFileSync(`${srv.file}.previous`, 'utf8'), small(5));
});

test('a bad upload leaves the working playlist alone', async () => {
  await post('not a playlist');
  assert.equal((await (await srv.request('/api/videos')).json()).total, 3);
});

test('a file over the limit gets a readable 413', async () => {
  const res = await post(small(40000)); // well over 1 MB
  assert.equal(res.status, 413);
  assert.match((await res.json()).error, /too large/i);
  assert.equal((await (await srv.request('/api/videos')).json()).total, 3);
  assert.deepEqual(fs.readdirSync(srv.dir).filter(f => f.endsWith('.tmp')), []);
});

test('refuses uploads from another site', async () => {
  const res = await post(small(2), { Origin: 'https://evil.example' });
  assert.equal(res.status, 403);
});

test('only one upload per player at a time', async () => {
  const net = require('net');
  const url = new URL(srv.base);
  // Open an upload and hold it half-sent.
  const slow = net.connect(Number(url.port), url.hostname);
  slow.write(`POST /upload HTTP/1.1\r\nHost: ${url.host}\r\nContent-Length: 500\r\n\r\n#EXTM3U\n`);
  await new Promise(r => setTimeout(r, 300));
  const res = await post(small(2));
  assert.equal(res.status, 409);
  slow.destroy();
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await post(small(2))).status, 200); // free again
});

test('the playlist survives a restart', async () => {
  const again = await startServer({ playlist: fs.readFileSync(srv.file, 'utf8') });
  try { assert.equal((await (await again.request('/api/videos')).json()).total, 2); } finally { await again.stop(); }
});
