# Setup

How to run, configure and maintain the player with Docker. For how it works internally see
[TECHNICAL.md](TECHNICAL.md).

Pick one:

| You want | Use | Section |
|---|---|---|
| To run it on one computer or a home server | Docker Compose, `docker-compose.yml` | 2 and 3 |
| To run it on Docker Swarm | `stack.yml` | 4 |
| To try it without Docker | Node.js | 5 |

You also need an m3u playlist. Playlists are uploaded through the web page after the server is
running, so there is nothing to copy to the server by hand.

## 1. Requirements

| For | You need |
|---|---|
| Docker Compose | Docker Engine and the Docker Compose plugin (`docker compose version` should print a version) |
| Docker Swarm | A Swarm node (`docker swarm init` on a single machine is enough) |
| Without Docker | Node.js 18 or newer, npm, and ffmpeg (only for live channels) |

The image includes Node and ffmpeg. You build it yourself from the `Dockerfile` in this folder; no image
is downloaded from a registry except the Node base image.

## 2. Run with Docker Compose

Everything below runs from this folder.

### 2.1 Create the password file

The login password lives in a file that is never committed or built into the image. It must be at least
12 characters; the server refuses to start with a shorter one rather than run unprotected.

```bash
mkdir -p secrets
head -c 24 /dev/urandom | base64 | tr -d '\n' > secrets/videoplayer_password.txt
```

That creates a random 32-character password. To choose your own instead:

```bash
read -rsp "Player password (12+ chars): " PW; echo
printf '%s' "$PW" > secrets/videoplayer_password.txt
unset PW
```

To read it later (you need it to sign in): `cat secrets/videoplayer_password.txt`.

The container runs as user ID 1000 and must be able to read the file. If your own user ID is 1000
(`id -u`, usual for a single-user Linux machine) it works as created. Otherwise, make it readable:
`chmod 644 secrets/videoplayer_password.txt`.

### 2.2 Optional settings

```bash
cp .env.example .env
```

Edit `.env` to change the port, the login name, the time zone and so on. Every setting has a default,
so you can skip this step. `.env` is git-ignored.

### 2.3 Build and start

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail 30 videoplayer
```

A healthy start logs lines like:

```
Video player: http://localhost:8080  (players: main)
Login: on
Live channels: ffmpeg ready (video: copy, up to 4 at once)
```

### 2.4 First use

1. Open http://localhost:8080 and sign in (user `admin` unless you changed `AUTH_USER`).
2. Choose **Update playlist** and upload your m3u file.
3. Add more players at `/dashboard/admin`; each gets its own playlist at `/<name>`.

## 3. Reach it from other devices on your network

By default the port is published on `127.0.0.1`, so only the computer running Docker can connect.
To let a TV, phone or another computer connect, set the address in `.env`:

```bash
BIND_ADDRESS=0.0.0.0       # every network interface, or use this computer's LAN address, e.g. 192.168.1.20
```

Then recreate the container and open `http://<this-computer's-address>:8080` from the other device:

```bash
docker compose up -d
```

Find this computer's address on your network:

- Windows: `ipconfig` (look for "IPv4 Address" on your Wi-Fi or Ethernet adapter).
- macOS: `ipconfig getifaddr en0` (Wi-Fi is usually `en0`).
- Linux: `hostname -I` (the first address is usually the right one).

It looks like `192.168.x.x` or `10.x.x.x`. Use it in the other device's address, for example
`http://192.168.1.20:8080`.

Things to know before you do this:

- The address can change. Home routers usually hand out addresses automatically, so after a reboot or a
  reconnect the computer may get a different one and a TV or phone that saved the old address stops working.
  Give the computer a fixed address, or a DHCP reservation in your router's settings, to keep it stable.
- A computer firewall may block the connection from the other device. On Windows, Windows Defender Firewall can
  ask or silently block incoming connections to Docker; allow Docker Desktop on private networks (or allow
  TCP port 8080 on the private profile). On macOS, check System Settings > Network > Firewall. If it works
  on the computer but not from the other device, this is the first thing to check.
- The computer has to be awake and on the same network. If it sleeps, the player stops answering until it wakes.
- Docker Desktop (Windows and macOS) is not covered by the testing behind these instructions: they were checked
  with Docker Engine on Linux. The same `docker compose` commands are expected to work, but if something
  behaves differently, see the troubleshooting table in section 7.

- Anyone who can reach the port can try to sign in. The login limits repeated failures, but it is built for a
  trusted home or office network. Do not forward the port from your router to the internet.
- Docker publishes ports through its own firewall rules, which bypass `ufw` and `firewalld` rules written for
  the host. To limit access to one device or subnet, bind to a specific LAN address (not `0.0.0.0`) and
  restrict the source in the `DOCKER-USER` iptables chain, or put the player behind a reverse proxy you control.
- Plain HTTP means the password crosses your network unencrypted. For a trusted LAN that is a common choice.
  For anything else, use a reverse proxy that serves HTTPS and set `COOKIE_SECURE=yes` and `TRUST_PROXY=yes`
  on the service (add them to `environment` in `docker-compose.yml`). With `COOKIE_SECURE=yes` the site only
  works over HTTPS.

## 4. Run on Docker Swarm

`stack.yml` is a plain Swarm stack: one replica, a named volume for the data, a Docker secret for the
password, and the port published on the node. Commands run on a Swarm manager, from this folder.

### 4.1 Build the image

Swarm does not build images. With a single node, build it on that node:

```bash
docker build -t videoplayer:local .
```

With several nodes, every node that might run the service must be able to get the image. Build it, push it to
a registry they can all pull from, and tell the stack where it is:

```bash
docker build -t registry.example.com/videoplayer:1 .
docker push registry.example.com/videoplayer:1
export IMAGE=registry.example.com/videoplayer:1
```

### 4.2 Create the password secret

At least 12 characters, as above.

```bash
read -rsp "Player password (12+ chars): " PW; echo
printf '%s' "$PW" | docker secret create videoplayer_password -
unset PW
```

### 4.3 Deploy

```bash
docker stack deploy --resolve-image never -c stack.yml videoplayer
docker service ls --filter name=videoplayer
docker service logs --tail 30 videoplayer_app
```

`--resolve-image never` stops Docker looking for the image in a registry, which a locally built image
doesn't have. Drop it when you use a registry image.

Settings in `stack.yml` come from your shell, not from `.env`: `export PORT=9090` (and so on) before the
`docker stack deploy` command, or edit the file. The names are the same as in `.env.example`, plus `IMAGE` and
`PASSWORD_SECRET`.

The port is published on every node and every network interface. Use a firewall to limit who can connect.
The data volume is local to one node, so for several nodes uncomment the `placement` constraint in
`stack.yml` and set it to the node that should keep the data.

Then use the player as in section 2.4, at `http://<node address>:8080`.

## 5. Run without Docker

```bash
npm install                  # hls.js, used by the browser for live channels
node server.js               # http://localhost:8080
```

Install ffmpeg if you want live channels (`sudo apt install ffmpeg`, or `winget install Gyan.FFmpeg` on
Windows; open a new terminal afterwards). Without it, movies and series still play and live channels show an
error. The playlist is stored as `playlist.m3u` next to `server.js` (set `PLAYLIST_FILE` to put it elsewhere).

```bash
HOST=0.0.0.0 node server.js                       # allow other devices on the network
PLAYLISTS=livingroom,kitchen node server.js       # extra players at /livingroom and /kitchen
AUTH_PASSWORD='at-least-12-characters' node server.js   # turn on the login (user: admin)
```

`HOST=0.0.0.0` without a password exposes the player to everyone who can reach the port. The full list of
settings is in TECHNICAL.md.

To run the automated tests (Node 24 or newer, no other packages needed): `npm test`. Without Node installed:

```bash
docker run --rm -v "$PWD":/src:ro node:24-alpine sh -c 'cp -r /src /app && cd /app && npm ci --ignore-scripts >/dev/null && npm test'
```

## 6. Everyday tasks

The commands below are for Docker Compose. For Swarm, replace `docker compose ...` with the matching
`docker service ...` / `docker stack ...` command.

### Update a playlist

Open `/upload` (main player) or `/<name>/upload`, choose the file and upload. It takes effect immediately,
with no restart. The previous playlist is kept as `<name>.m3u.previous` in the data volume. Uploads over
300 MB are refused (`MAX_UPLOAD_MB`).

### Add, rename or remove a player

Use `/dashboard/admin`. Removing a player hides it but keeps its playlist file, so adding the same address
name again brings it back.

### Guest login (restricted access)

A second login that can only watch the players you choose. It cannot upload playlists, add or remove
players, or see the other players at all. It is off until you set it up.

1. Create its password (12+ characters, different from the admin's).
   Compose: save it to `secrets/videoplayer_guest_password.txt`. Swarm:

   ```bash
   read -rsp "Guest password (12+ chars): " PW; echo
   printf '%s' "$PW" | docker secret create videoplayer_guest_password -
   unset PW
   ```

2. In `docker-compose.yml` or `stack.yml`, uncomment the guest lines (the secret under the service, the
   `GUEST_PASSWORD_FILE` variable and the top-level secret entry), then recreate or redeploy.
   Without Docker: `GUEST_PASSWORD='...' AUTH_PASSWORD='...' node server.js`. The guest name is `guest`
   unless you set `GUEST_USER`.
3. Sign in as the admin, open `/dashboard/admin` and tick **Guest access** on each player the guest may use.
   Players stay hidden from the guest until ticked; changes apply immediately.

### Change the password

Compose: replace the contents of `secrets/videoplayer_password.txt`, then recreate the container.

```bash
docker compose up -d --force-recreate
```

Swarm: secrets cannot be edited, so create a new one under a new name and redeploy:

```bash
read -rsp "New password (12+ chars): " PW; echo
printf '%s' "$PW" | docker secret create videoplayer_password_2 -
unset PW
export PASSWORD_SECRET=videoplayer_password_2
docker stack deploy --resolve-image never -c stack.yml videoplayer
docker secret rm videoplayer_password      # the old one, once the service is healthy
```

Sessions are kept in memory, so everyone is signed out when the container restarts.

### Upgrade

```bash
git pull                          # or copy in the new files
docker compose up -d --build
```

For Swarm, rebuild the image under a new tag and redeploy with `IMAGE` set to it. The service restarts, which
interrupts any playback in progress. The data volume is kept.

### Back up

Everything that matters is in the data volume: the playlists (`*.m3u`), their `.previous` copies and
`players.json`. The playlists contain account tokens, so store backups privately. Find the volume name with
`docker volume ls` (Compose prefixes it with the folder name, for example `videoplayer_playlist`):

```bash
docker run --rm -v videoplayer_playlist:/data:ro -v "$PWD":/backup alpine \
  tar czf /backup/videoplayer-data.tar.gz -C /data .
```

### Stop and remove

```bash
docker compose down              # stops and removes the container; the data volume is kept
# only if you really want to delete all playlists and the player list:
docker volume rm videoplayer_playlist
```

Swarm: `docker stack rm videoplayer`, then `docker secret rm videoplayer_password`.

## 7. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `secrets/videoplayer_password.txt: no such file` when starting | Create the password file first (section 2.1). Nothing was started |
| The container restarts in a loop; logs say `The login password must be at least 12 characters` | The password file is empty or shorter than 12 characters. Write a longer one and recreate the container |
| The container restarts in a loop; logs say `EACCES` or `permission denied` for the password | The container user (ID 1000) cannot read the file. `chmod 644 secrets/videoplayer_password.txt` |
| `port is already allocated` | Something else uses the port. Set `PORT=9090` (or another free port) in `.env` and run `docker compose up -d` again |
| Works on this computer but not from another device | `BIND_ADDRESS` is still `127.0.0.1` (section 3), a firewall blocks the port, or you used `localhost` instead of this computer's address |
| Redirected to the login page again and again | Cookies are marked `Secure` (`COOKIE_SECURE=yes`), so the site must be opened over HTTPS |
| Upload fails with "File is too large" | The file is over `MAX_UPLOAD_MB` (default 300) |
| Upload stalls on a very large file | A proxy timeout; raise the read timeout of the proxy in front of the player |
| "Press play to start." | The browser blocked autoplay; press play |
| "This video cannot be played in this browser" | The video uses a codec the browser lacks (commonly HEVC). Try Safari, or another browser with hardware HEVC support |
| "The source refused this channel" or a video will not start | The source is offline, the address expired, or your provider's connection limit is reached (each live channel and each playing video uses a connection) |
| Live channels do not play at all | `docker compose logs videoplayer` for `WARNING: ffmpeg not found` (local installs need ffmpeg) |
| "Only N live channels can run at once" | Stop a channel, or raise `MAX_LIVE` |
| `docker compose ps` shows `unhealthy` | `docker compose logs videoplayer` for the reason; the check requests the login page from inside the container |
| A removed player's page still shows up in a browser | Reload; the list comes from `/api/players` |

When reading logs, remember that the player never logs stream addresses, only the reason a source failed.
