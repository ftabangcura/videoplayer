# Technical overview

## 1. Design goals

- Play m3u playlists in a browser without VLC.
- Handle very large playlists (100 MB+, several hundred thousand entries) in modest memory.
- Keep stream addresses, which usually embed account tokens, off the browser.
- Use as little CPU as possible: repackage instead of re-encoding wherever the format allows.
- No framework and almost no dependencies (Node's standard library, ffmpeg, and hls.js in the browser).

## 2. Architecture

```
Browser ──HTTP(S)──▶ [optional reverse proxy] ──▶ Node server (server.js) ──▶ playlist source (HTTP)
                                  │                  └──▶ ffmpeg (live channels) ──▶ playlist source
                                  └── /data volume: <name>.m3u, players.json
```

One Node process serves the web pages, the JSON API, the video proxy and the live HLS output.
One replica only: live sessions and sessions (logins) are held in memory.

| File | Role |
|---|---|
| `server.js` | HTTP server, playlist index, upload, player management, live sessions, video proxy |
| `auth.js` | Login, sessions, rate limiting, same-origin check |
| `test/` | Automated tests (`npm test`) |
| `public/index.html`, `app.js` | The player page |
| `public/dashboard.html`, `admin.html` | Player list and player management |
| `public/upload.html` | Playlist upload with progress |
| `public/login.html`, `style.css` | Login page and shared styles |
| `Dockerfile` | Node 24 (bookworm-slim) plus ffmpeg; runs as the `node` user |
| `docker-compose.yml`, `stack.yml`, `.env.example` | Docker Compose file, Docker Swarm stack file and optional settings |

## 3. Players and routing

A *player* is a named playlist. The main player is served at `/`; every other player at
`/<name>`. The request path is matched against the known player names first
(`/^\/([a-z0-9_-]+)(\/.*)?$/`); the remainder is the route within that player.

| Route within a player | Purpose |
|---|---|
| `GET /` | Player page |
| `GET /upload`, `POST /upload` | Upload page; upload endpoint |
| `GET /api/videos?q=&group=&offset=&limit=` | Page of entries: `{ total, items: [{ id, title, group, live }] }` (limit up to 500, default 200) |
| `GET /api/groups` | `[{ name, count }]` categories |
| `GET /stream/<id>` | Proxy for a video file (supports `Range`) |
| `POST /api/watch?id=<id>&v=<viewer>` | Start or join a live channel; returns the HLS playlist path |

Global routes (same for every player):

| Route | Purpose |
|---|---|
| `GET /login`, `POST /login`, `POST /logout` | Authentication |
| `GET /api/session` | `{ login: true/false }` |
| `GET /dashboard`, `GET /dashboard/admin` | Dashboard and admin pages |
| `GET /api/players` | `[{ name, label, path, videos }]` |
| `POST /api/players`, `/api/players/update`, `/api/players/remove` | Manage players (JSON body) |
| `POST /api/stop?v=<viewer>` | Release the viewer's live channel |
| `GET /hls/<session>/index.m3u8`, `seg<N>.ts` | Live HLS output |
| `GET /app.js`, `/style.css`, `/hls.js` | Static assets (`/hls.js` is served from `node_modules`) |

Reserved names that cannot be used for players: `api`, `stream`, `upload`, `dashboard`, `hls`,
`hls.js`, `app.js`, `style.css`. Names are 1 to 32 characters of `a-z 0-9 _ -`. At most 20 players.

## 4. Playlist handling

### 4.1 Index

Parsing a 120 MB playlist into one object per entry would cost gigabytes and make the page
unusable, so the server keeps only a compact index per playlist:

| Data | Type |
|---|---|
| Title | JS string array |
| Group (category) | `Uint32Array` of indexes into a small group table |
| Live flag | `Uint8Array` |
| Byte offset and length of the stream address in the file | `Uint32Array`, `Uint16Array` |

The file is read in 1 MiB chunks with `await`, so other requests are served while a large file is
indexed. Lines are split on the `\n` byte; `\r` and surrounding spaces are trimmed. A "line" over
256 KiB is discarded. Stream addresses must start with `http:` or `https:` and be under 64 KiB.
Offsets are 32-bit, so playlists must stay under 4 GiB (uploads are capped at 300 MB by default).

For `#EXTINF` lines, the title is the text after the last comma that follows the final quote
(attribute values such as `tvg-name="A, B"` may contain commas). The group comes from
`group-title="..."`, the kind from `tvg-type="..."`.

Measured on a synthetic 118 MB file with 428,000 entries: about 1 s to index, roughly 220 MB of
memory, about 30 ms to fetch a page, 55 to 110 ms to search.

### 4.2 Cache and reload

`ensureIndex()` compares the file's `mtime:size` with the cached key and rebuilds the index when
it changed (concurrent callers share one rebuild). Replacing the file by any means therefore needs
no restart. A missing file is an empty playlist.

### 4.3 Search

Every whitespace-separated word of `q` must appear in the lowercased title. The lowercased title
array is built lazily on the first search and kept. The category filter compares group indexes.
Paging is by `offset` and `limit`; results are not sorted (playlist order).

### 4.4 Stream addresses

The address is never stored in memory or sent to the browser. When a video is played, the server
reads exactly that byte range from the file. The browser only ever sees `<player>/stream/<id>`
or `/hls/<session>/...`. Entry ids are positions in the current index and change when the
playlist is replaced.

### 4.5 Live or file?

An entry is treated as a live channel unless it is clearly a file: `tvg-type` is `movie` or
`series`, or the address ends in a video extension (`mp4 mkv avi m4v mov webm flv wmv mpg mpeg`).
`tvg-type="live"` is always live. This is a heuristic based on how common playlists are
structured; it avoids opening a provider connection just to sniff the format.

## 5. Playback

### 5.1 Video files

`GET /stream/<id>` fetches the source with the browser's `Range` header, follows redirects
(sources commonly redirect to another host over plain HTTP, which an HTTPS page could not load
directly), and relays status, `Content-Type`, `Content-Length`, `Content-Range` and validators
(`ETag`, `Last-Modified`). It always advertises `Accept-Ranges: bytes` on partial responses so
browsers allow seeking. Aborting the browser request aborts the upstream request. There is no
transcoding and no caching.

### 5.2 Live channels

Live sources send a continuous MPEG-TS stream (often labelled `video/mp4`), with no seeking.
Browsers cannot play that, so the server runs ffmpeg and serves its HLS output:

```
ffmpeg -reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 5 -rw_timeout 15000000
       -fflags +genpts+discardcorrupt -i <address> -map 0:v:0 -map 0:a:0?
       -c:v copy -c:a aac -ac 2 -b:a 128k -af aresample=async=1
       -f hls -hls_time 2 -hls_list_size 8
       -hls_flags delete_segments+independent_segments+omit_endlist  <dir>/index.m3u8
```

- Video is copied (no CPU cost); audio is converted to AAC stereo. Set `LIVE_VIDEO_ENCODER=libx264`
  to re-encode video when a source is not browser-compatible H.264.
- One session per channel, shared by all viewers of it. A *viewer* is a random id generated by each
  browser tab. A viewer watches one channel at a time: starting another releases the first.
- A session is stopped when its last viewer leaves (`POST /api/stop`, also sent by `sendBeacon` when
  the tab closes) or when no viewer has touched it for 20 seconds (every playlist reload by hls.js
  counts as a touch). A sweep runs every 5 seconds.
- At most `MAX_LIVE` (default 4) sessions run at once, which also protects the provider's
  connection limit and the CPU. Starting and stopping are serialized so the limit is exact.
- Start-up waits up to 25 seconds for two segments; failures are logged with addresses redacted and
  reported to the user in plain words.
- Segments live in the system temp directory, which the Swarm stack mounts as a 256 MB tmpfs.

## 6. Upload

`POST /upload` streams the request body to `<file>.<pid>.tmp` through a size-counting transform
(limit `MAX_UPLOAD_MB`, default 300 MB), so memory use does not depend on file size. Then:

1. The first bytes must start with `#EXTM3U` (a UTF-8 BOM is tolerated).
2. The file is indexed; it must contain at least one `http(s)` address.
3. The old file is hard-linked to `<file>.previous` (no copy of a large file is made), and the new
   file is renamed over the old one atomically.
4. The already-built index is installed, so the first page after an upload needs no second parse.

A declared `Content-Length` over the limit is refused immediately with a readable 413. A body that
exceeds the limit without a declared length is cut off (the connection is closed). Only one upload
per player at a time (409 otherwise). Temporary files left by a crash are removed at startup. Request
timeout is 15 minutes.

## 7. Player management and data layout

Everything persistent is in the data directory (the folder containing `PLAYLIST_FILE`, `/data` in
Docker):

| File | Content |
|---|---|
| `playlist.m3u` | Main player's playlist |
| `<name>.m3u` | Playlist of the player `<name>` |
| `<file>.previous` | Playlist before the last upload |
| `players.json` | `[{ "name": "", "label": "Main" }, { "name": "livingroom", "label": "Livingroom", "guest": true }, ...]`; the empty name is the main player; `guest` is omitted when false |

`PLAYLISTS` only seeds `players.json` the first time (when the file does not exist). Writes are atomic
(write to `.tmp`, rename). Removing a player deletes only its entry; its `.m3u` stays. Playlist files are
created with mode `0600`.

## 8. Security model

The intended deployment is a trusted LAN (or behind a reverse proxy that restricts who can connect). The server itself:

- **Authentication:** an admin user (`AUTH_USER`) whose password comes from `AUTH_PASSWORD_FILE` (a Docker
  secret) or `AUTH_PASSWORD`. At least 12 characters; the server refuses to start otherwise. Comparisons are
  constant-time. If no password is configured the login is off (a warning is logged), which is meant for
  local use only.
- **Guest login (optional):** a second user (`GUEST_USER`, default `guest`) enabled by `GUEST_PASSWORD_FILE` or
  `GUEST_PASSWORD` (same 12-character rule). The server refuses to start if a guest is configured without the admin
  login or with the same name as the admin. A guest session is stored with `role: guest`. A guest sees and uses only
  the players the admin marked with "Guest access" (`guest: true` in `players.json`, default off, main player
  included). Guests get 403 for every other player's pages, videos, streams, live channels and HLS segments, and for
  `/upload`, `/dashboard/admin` and player management; browser navigations are sent to `/dashboard`. Changes take effect on
  the next request, without signing the guest out. `/api/session` reports `role`; guests are not told which players are flagged.
- **Sessions:** random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` when
  `COOKIE_SECURE=yes`), held in memory, valid `SESSION_HOURS` (default 168). A restart signs everyone out.
- **Brute force:** failed logins are limited to 10 per client address per 15 minutes and 100 in total;
  each failure also costs a one-second delay. The address comes from `X-Forwarded-For` when `TRUST_PROXY=yes`.
- **Access control:** every page, API call, stream and upload requires a session, except the login page and
  the stylesheet. Browser navigations without a session are redirected to `/login?next=...`; other requests get 401.
  The post-login redirect only accepts local paths.
- **CSRF:** `POST` requests with an `Origin` header must match the request's host; management calls also require
  `Content-Type: application/json`.
- **Secrets in the playlist:** addresses stay on the server; logs contain only failure reasons, and ffmpeg error
  text is scrubbed of addresses before it is logged.
- **Server-side fetching:** the server requests any address in an uploaded playlist. Only signed-in users can
  upload, but treat a login as trusted for that reason. Redirects from sources are followed.
- **Container:** runs as the unprivileged `node` user; no extra capabilities are needed.
- **Headers:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`,
  `Cache-Control: no-store`.

Not covered: TLS (done by a reverse proxy, if you use one), more than two roles or per-user player lists (all guests share one login and one list), audit logging.

## 9. Configuration reference

Environment variables read by the server:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listening port |
| `HOST` | `127.0.0.1` (`0.0.0.0` in the Docker image) | Listening address |
| `PLAYLIST_FILE` | `./playlist.m3u` | Main playlist; its folder is the data directory |
| `PLAYLISTS` | empty | Comma-separated extra player names, used only to seed `players.json` |
| `MAX_UPLOAD_MB` | `300` | Upload size limit |
| `MAX_LIVE` | `4` | Concurrent live channels |
| `LIVE_VIDEO_ENCODER` | `copy` | ffmpeg video codec for live channels (for example `libx264`) |
| `FFMPEG_PATH` | `ffmpeg` on `PATH` | ffmpeg binary |
| `AUTH_USER` | `admin` | Login name |
| `AUTH_PASSWORD_FILE` / `AUTH_PASSWORD` | unset (login off) | Password source; 12+ characters |
| `GUEST_USER` | `guest` | Guest login name; must differ from `AUTH_USER` |
| `GUEST_PASSWORD_FILE` / `GUEST_PASSWORD` | unset (no guest login) | Guest password source; 12+ characters; needs the admin login |
| `SESSION_HOURS` | `168` | Session lifetime |
| `COOKIE_SECURE` | unset | `yes` marks the cookie `Secure` (use behind HTTPS) |
| `TRUST_PROXY` | unset | `yes` trusts `X-Forwarded-For` for the client address |

The Compose and Swarm files (`docker-compose.yml`, `stack.yml`) are described in SETUP.md. They also set
`NODE_OPTIONS=--max-old-space-size=1024`, a 1.5 GB memory limit and a 2 CPU limit; the Swarm stack adds
`replicas: 1` and an optional placement constraint to the node that holds the data volume.

## 10. Resource sizing

| Resource | Notes |
|---|---|
| Memory | About 200 MB for a 120 MB playlist (index), plus per-request buffers. Uploading does not add to this. Limit set to 1.5 GB for headroom |
| CPU | Video files and copied live video are I/O only. Audio conversion to AAC is light. Re-encoding video (`libx264`) is heavy; budget about one core per 1080p channel |
| Disk | Playlist plus its `.previous` copy |
| Network | A viewer's stream passes through the server in both directions: provider to server, server to browser |
| Provider connections | One per playing video and one per live channel being watched (shared between viewers) |

## 11. Limitations

- Single replica and a node-local data volume: no high availability. If the node is down, the player is down.
- Only what browsers can decode plays: H.264 and (on supporting browsers) HEVC in MP4, and live H.264 via HLS.
  No on-the-fly re-encoding of VOD, no subtitles, no multiple audio tracks, no EPG.
- Entry ids are positions in the current playlist; they change when a playlist is replaced.
- "Hide watched" applies to the entries already loaded in the page; progress is stored in the browser's
  `localStorage`, not on the server.
- Results are in playlist order; there is no sorting or favourites.

## 12. Testing

`npm test` runs an automated suite (47 tests, about 13 seconds) with Node's built-in test runner; it needs
no extra packages. Each test file starts the real `server.js` as a child process on a free port with a
scratch data folder, and talks to it over HTTP. A small fake video source in `test/helpers.js` stands in for
the provider (ranges, redirects, 404).

| File | Covers |
|---|---|
| `test/playlist.test.js` | Parsing (commas in titles), search, category filter, paging limits, live detection, groups, range streaming, redirects, source errors, no address leaks, static pages, security headers |
| `test/upload.test.js` | Validation (not m3u, no addresses), atomic swap, `.previous` copy, failed upload leaves the playlist alone, size limit (413), cross-site refusal, one upload at a time (409), restart |
| `test/players.test.js` | Add, rename, remove, reserved and invalid names, the 20-player limit, JSON and origin checks, persistence, `PLAYLISTS` seeding |
| `test/auth.test.js` | Login required everywhere, redirect and `next` handling (local paths only), cookie flags, logout, lockout after repeated failures, short password refuses to start, login off without a password |

Not covered automatically: live channels (they need ffmpeg and a real MPEG-TS source; the tests only check
the error when ffmpeg is missing), and the browser pages. Those were checked by hand: HLS output with
ffprobe, session sharing, switching, the concurrency limit and idle cleanup, and a synthetic 118 MB playlist
for indexing time, memory and search latency.
