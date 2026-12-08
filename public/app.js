'use strict';

const $ = id => document.getElementById(id);
const video = $('video');
// Playlists live under their own path (/livingroom); the main one is at /.
const base = location.pathname.replace(/\/+$/, '');
let heading = base ? base.slice(1).replace(/^./, c => c.toUpperCase()) : 'Video Player';
document.title = heading;
$('now').textContent = heading;
$('upload-link').href = `${base}/upload`;
fetch('/api/players').then(r => r.json()).then(players => {
  const me = players.find(p => p.path === (base || '/'));
  if (!me) return;
  heading = me.label;
  document.title = heading;
  if (!current) $('now').textContent = heading;
}).catch(() => {});

const PAGE = 200;
let items = [];      // the entries loaded so far for the current search
let total = 0;       // all entries matching the current search
let current = null;
let ticket = 0;      // ignores replies to searches that have been replaced
let progress = JSON.parse(localStorage.getItem('progress') || '{}'); // title -> { t, done }
let lastSave = 0;
let hls = null;      // hls.js instance while a live channel plays
let request = 0;     // ignores replies for videos the user has already left
const viewer = Math.random().toString(36).slice(2, 12); // identifies this tab to the live-channel sessions

function overlay(text) {
  $('overlay').textContent = text;
  $('overlay').hidden = !text;
}

function saveProgress(done) {
  if (!current || !isFinite(video.duration)) return;
  const entry = progress[current.title] || {};
  progress[current.title] = { t: done ? 0 : Math.floor(video.currentTime), done: done || entry.done || video.currentTime / video.duration > 0.9 };
  localStorage.setItem('progress', JSON.stringify(progress));
}

function teardown() {
  if (hls) { hls.destroy(); hls = null; }
  video.removeAttribute('src');
  video.load();
}

// The server frees a live channel when nobody is watching it.
const releaseLive = () => fetch(`${base}/api/stop?v=${viewer}`, { method: 'POST' }).catch(() => {});

function playRejected(err) {
  if (err.name === 'NotAllowedError') overlay('Press play to start.'); // the browser blocked autoplay
  else if (err.name !== 'AbortError') overlay('This video cannot be played in this browser.');
}

function play(item) {
  saveProgress(false);
  const mine = ++request;
  current = item;
  $('now').textContent = item.title;
  teardown();
  overlay(item.live ? 'Starting channel…' : 'Loading…');
  render();
  if (item.live) return startLive(item, mine);
  releaseLive();
  video.src = `${base}/stream/${item.id}`;
  const resume = progress[item.title]?.t || 0;
  if (resume > 5) video.addEventListener('loadedmetadata', () => { video.currentTime = resume; }, { once: true });
  video.play().catch(playRejected);
}

// Live channels are continuous MPEG-TS; the server repackages them as HLS.
async function startLive(item, mine) {
  try {
    const res = await fetch(`${base}/api/watch?id=${item.id}&v=${viewer}`, { method: 'POST' });
    if (res.status === 401) return location.assign('/login');
    const body = await res.json();
    if (mine !== request) return;
    if (!res.ok) throw new Error(body.error);
    attachLive(body.playlist);
  } catch (err) {
    if (mine === request) overlay(err.message || 'Could not start the channel.');
  }
}

function attachLive(url) {
  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({ liveSyncDurationCount: 2 });
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (!data.fatal) return;
      if (data.response?.code === 401) return location.assign('/login');
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      else { teardown(); overlay('Stream interrupted. Select the channel again to retry.'); }
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  } else {
    video.src = url; // Safari plays HLS natively
  }
  video.play().catch(playRejected);
}

function stop() {
  saveProgress(false);
  request++;
  current = null;
  teardown();
  releaseLive();
  $('now').textContent = heading;
  overlay('Pick a video');
  render();
}

// Loads a page of results from the server (search and category filtering happen there).
async function load(reset) {
  const mine = ++ticket;
  const params = new URLSearchParams({ q: $('search').value.trim(), group: $('group').value, offset: reset ? 0 : items.length, limit: PAGE });
  try {
    const res = await fetch(`${base}/api/videos?${params}`);
    if (res.status === 401) return location.assign('/login');
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    if (mine !== ticket) return;
    items = reset ? body.items : items.concat(body.items);
    total = body.total;
    if (reset && !total && !$('search').value.trim() && !$('group').value) overlay('No playlist loaded. Use “Update playlist” to upload an m3u file.');
    render();
  } catch (err) {
    if (mine === ticket) overlay(`Could not load the list: ${err.message}`);
  }
}

function visible() {
  return $('unwatched').checked ? items.filter(v => v.live || !progress[v.title]?.done) : items;
}

function render() {
  const rows = visible().map(v => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = current && current.id === v.id ? 'active' : '';
    const title = document.createElement('span');
    title.textContent = v.title;
    const mark = document.createElement('span');
    mark.className = 'hd';
    mark.textContent = v.live ? 'LIVE' : progress[v.title]?.done ? 'Watched' : '';
    button.append(title, mark);
    button.onclick = () => play(v);
    const item = document.createElement('li');
    item.append(button);
    return item;
  });
  if (items.length < total) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'more';
    more.textContent = `Show more (${(total - items.length).toLocaleString()} left)`;
    more.onclick = () => load(false);
    const item = document.createElement('li');
    item.append(more);
    rows.push(item);
  }
  $('list').replaceChildren(...rows);
  $('count').textContent = total ? `${total.toLocaleString()} videos` : '';
}

function step(delta) {
  const list = visible();
  if (!list.length) return;
  const index = list.findIndex(v => current && v.id === current.id);
  play(list[index < 0 ? 0 : (index + delta + list.length) % list.length]);
}

let typing;
$('search').oninput = () => { clearTimeout(typing); typing = setTimeout(() => load(true), 300); };
$('group').onchange = () => load(true);
$('unwatched').onchange = render;
$('stop').onclick = stop;
video.onplaying = () => overlay('');
video.onwaiting = () => { if (current) overlay('Buffering…'); };
video.oncanplay = () => overlay('');
video.onerror = () => { if (current) overlay('This video could not be played. The source may be unavailable or use a format the browser does not support.'); };
video.onended = () => { saveProgress(true); render(); };
video.ontimeupdate = () => {
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); saveProgress(false); }
};
// Free the live channel as soon as the tab closes.
window.addEventListener('pagehide', () => { saveProgress(false); navigator.sendBeacon(`${base}/api/stop?v=${viewer}`); });

document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.key === 'PageUp') { e.preventDefault(); step(-1); }
  if (e.key === 'PageDown') { e.preventDefault(); step(1); }
  if (e.key === 'f') video.requestFullscreen?.();
});

fetch('/api/session').then(r => r.json()).then(s => {
  $('logout').hidden = !s.login;
  $('upload-link').hidden = s.role !== 'admin'; // guests cannot replace playlists
}).catch(() => {});

fetch(`${base}/api/groups`).then(r => r.json()).then(groups => {
  $('group').replaceChildren(new Option('All categories', ''), ...groups.map(g => new Option(`${g.name} (${g.count.toLocaleString()})`, g.name)));
  $('group').hidden = groups.length < 2;
}).catch(() => {});

load(true);
