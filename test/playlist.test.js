'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, startSource, m3u } = require('./helpers');

let srv, source;
before(async () => {
  source = await startSource();
  const entries = [
    { title: 'Alpha Movie, The', group: 'Movies', type: 'movie', url: `${source.url}/video` },
    { title: 'Beta Show S01E01', group: 'Series', type: 'series', url: `${source.url}/video` },
    { title: 'News 24', group: 'Live', type: 'live', url: `${source.url}/live/123` },
    { title: 'Gamma Movie', group: 'Movies', type: 'movie', url: `${source.url}/redirect` },
    { title: 'Gone', group: 'Movies', type: 'movie', url: `${source.url}/missing` },
    { title: 'Daily Radio', group: 'Live', url: `${source.url}/radio` }, // no type, no file extension: live
    { title: 'Clip', group: 'Movies', url: `${source.url}/clip.mp4` },    // has a video extension: not live
  ];
  srv = await startServer({ playlist: m3u(entries) });
});
after(async () => { await srv.stop(); await source.close(); });

const json = async p => (await srv.request(p)).json();

test('lists videos with a total and never exposes source addresses', async () => {
  const res = await srv.request('/api/videos');
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes(source.url));
  const data = JSON.parse(text);
  assert.equal(data.total, 7);
  assert.deepEqual(Object.keys(data.items[0]).sort(), ['group', 'id', 'live', 'title']);
});

test('keeps commas inside the title and attributes', async () => {
  const data = await json('/api/videos?q=alpha');
  assert.equal(data.items[0].title, 'Alpha Movie, The');
});

test('search matches every word, ignoring case', async () => {
  assert.equal((await json('/api/videos?q=BETA%20s01')).total, 1);
  assert.equal((await json('/api/videos?q=beta%20gamma')).total, 0);
  assert.equal((await json('/api/videos?q=movie')).total, 2);
});

test('filters by category and pages the results', async () => {
  const movies = await json('/api/videos?group=Movies');
  assert.equal(movies.total, 4);
  const page = await json('/api/videos?group=Movies&offset=3&limit=2');
  assert.equal(page.total, 4);
  assert.equal(page.items.length, 1);
  assert.equal((await json('/api/videos?group=Nope')).total, 0);
});

test('limit is capped and bad paging values fall back to defaults', async () => {
  assert.equal((await json('/api/videos?limit=1')).items.length, 1);
  assert.equal((await json('/api/videos?limit=abc&offset=-5')).total, 7);
});

test('marks live channels', async () => {
  const live = Object.fromEntries((await json('/api/videos')).items.map(i => [i.title, i.live]));
  assert.equal(live['News 24'], true);
  assert.equal(live['Daily Radio'], true);
  assert.equal(live['Clip'], false);
  assert.equal(live['Alpha Movie, The'], false);
});

test('groups come back sorted with counts', async () => {
  assert.deepEqual(await json('/api/groups'), [
    { name: 'Live', count: 2 }, { name: 'Movies', count: 4 }, { name: 'Series', count: 1 },
  ]);
});

test('streams a video and supports ranges', async () => {
  const full = await srv.request('/stream/0');
  assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), source.body);
  const part = await srv.request('/stream/0', { headers: { Range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('accept-ranges'), 'bytes');
  assert.equal(part.headers.get('content-range'), `bytes 10-19/${source.body.length}`);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString(), '0123456789');
});

test('follows redirects from the source', async () => {
  const res = await srv.request('/stream/3');
  assert.equal(res.status, 200);
  assert.equal((await res.arrayBuffer()).byteLength, source.body.length);
});

test('maps source errors and unknown ids', async () => {
  assert.equal((await srv.request('/stream/4')).status, 404);
  assert.equal((await srv.request('/stream/9999')).status, 404);
  assert.equal((await srv.request('/stream/abc')).status, 404);
});

test('an unreachable source gives 502 without leaking its address', async () => {
  const dead = await startServer({ playlist: m3u([{ title: 'X', url: 'http://127.0.0.1:1/video.mp4' }]) });
  try {
    const res = await dead.request('/stream/0');
    assert.equal(res.status, 502);
    assert.ok(!(await res.text()).includes('127.0.0.1:1'));
    assert.ok(!dead.log().includes('127.0.0.1:1'));
  } finally { await dead.stop(); }
});

test('live channels report a clear error when ffmpeg is missing', async () => {
  const res = await srv.request('/api/watch?id=2&v=test-viewer', { method: 'POST' });
  assert.ok(res.status >= 400);
  assert.ok(!(await res.text()).includes(source.url));
});

test('static pages and security headers', async () => {
  for (const p of ['/', '/app.js', '/style.css', '/upload', '/dashboard', '/dashboard/admin']) {
    assert.equal((await srv.request(p)).status, 200, p);
  }
  const res = await srv.request('/');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('unknown paths are 404', async () => {
  assert.equal((await srv.request('/nothing/here')).status, 404);
});
