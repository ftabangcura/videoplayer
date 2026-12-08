# Video Player

A small self-hosted web player for m3u playlists. Upload a playlist, then browse, search
and watch it from any browser on your network, instead of opening the stream in VLC.

It handles both kinds of entry a typical IPTV-style playlist contains:

- **Movies and series** (MP4 files): streamed with seeking and resume.
- **Live channels** (continuous MPEG-TS): repackaged to HLS by ffmpeg so browsers can play them.

## Features

- Playlists of 100 MB and more (hundreds of thousands of entries), searched and paged on the server
- Search by words in the title, and filter by category
- Several players, each with its own playlist, at `/<name>`; a dashboard at `/dashboard` links to them
- Admin page to add, rename and remove players (`/dashboard/admin`)
- Upload a new playlist from the browser, with a progress bar; the previous one is kept
- Playback position remembered per video; "Watched" marks; Page Up / Page Down for next / previous, `F` for fullscreen
- Login (single user, password from a Docker secret or a file)
- The playlist's stream addresses (which usually contain account tokens) never reach the browser
- No dependencies beyond Node.js, ffmpeg and hls.js

## Quick start with Docker

You need Docker with the Compose plugin. From this folder:

```bash
mkdir -p secrets
head -c 24 /dev/urandom | base64 | tr -d '\n' > secrets/videoplayer_password.txt   # or write your own, 12+ characters
docker compose up -d --build
```

Open http://localhost:8080, sign in as `admin` (the password is the contents of
`secrets/videoplayer_password.txt`), go to **Update playlist** and upload your `.m3u` file.

By default only the computer running Docker can connect. Letting other devices on your network
connect, running it on Docker Swarm, changing the password, backups and upgrades are all covered in
**[SETUP.md](SETUP.md)**.

## Quick start without Docker

```bash
npm install                       # installs hls.js (the browser's HLS player)
sudo apt install ffmpeg           # only needed for live channels
node server.js
```

Open http://localhost:8080 and go to **Update playlist**. Without a password set, anyone who can
reach the port can use the player, so the server listens on `127.0.0.1` only unless you set
`HOST=0.0.0.0`.

On Windows, `start.bat` starts the server and opens the page. `npm test` runs the automated tests.

## Android TV app

An Android TV client for this server (browse, search and play, and switch channels without stopping playback)
is at [github.com/ftabangcura/bricetube](https://github.com/ftabangcura/bricetube). Download the APK from its
Releases page, install it on the TV, and enter this server's address, the user name and the password in the app.
The TV must be able to reach the server: set `BIND_ADDRESS=0.0.0.0` (see section 3 of [SETUP.md](SETUP.md)) and
use the server computer's address on your network, for example `http://192.168.1.20:8080`.
The app can also be set up from a computer with one `adb` command, with nothing typed on the TV; see the app's README.

## Documentation

| File | What it covers |
|---|---|
| [SETUP.md](SETUP.md) | Running with Docker Compose or Docker Swarm, reaching it from other devices, passwords, upgrades, backups, troubleshooting |
| [TECHNICAL.md](TECHNICAL.md) | Architecture, endpoints, settings, data layout, security model and design decisions |
| `docker-compose.yml`, `stack.yml`, `.env.example` | The Docker Compose file, the Docker Swarm stack file and the optional settings |

## What plays in a browser

| Entry type | Result |
|---|---|
| H.264 MP4 movie or episode | Plays, with seeking |
| Live channel with H.264 video | Plays (repackaged to HLS, no re-encoding) |
| HEVC (H.265) video | Plays in Safari and in browsers with hardware HEVC support; elsewhere shows "cannot be played in this browser" |
| Other containers or codecs (for example some MKV files) | May not play |

## Security notes

- Keep the player on a network you trust. The login protects against casual use on that network; it is not
  built to face the internet. If you put it behind a reverse proxy, use HTTPS, restrict who can reach it, and
  set `COOKIE_SECURE=yes` and `TRUST_PROXY=yes` (see TECHNICAL.md).
- The playlist file contains per-account addresses. It is git-ignored and stored with owner-only permissions;
  do not commit or share it.
- Playlists are fetched server-side: whoever can log in can make the server request any address that appears
  in a playlist they upload.

## License

The code in this repository is released under the [MIT License](LICENSE). Software it uses or installs keeps
its own license: hls.js (bundled in the browser, Apache-2.0) and the ffmpeg that the Docker image installs from
Debian (LGPL/GPL, depending on how Debian builds it). Those are not covered by this license.
