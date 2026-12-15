# Afterhours Personal Radio

Afterhours is a self-hosted internet radio station for a personal music library. It serves a website, a continuous MP3 stream, and an M3U playlist that can be opened by compatible radio players. Listeners hear the same station song at the same time.

The project is a small Node.js server with FFmpeg for audio conversion. Docker Compose runs it and keeps uploaded files in a named volume. There is no separate database or external storage service.

## Contents

- [Features](#features)
- [How playback and queues work](#how-playback-and-queues-work)
- [Requirements](#requirements)
- [Run with Docker Compose](#run-with-docker-compose)
- [Configuration](#configuration)
- [Use the station](#use-the-station)
- [Audio formats and streaming](#audio-formats-and-streaming)
- [Data, persistence, and backups](#data-persistence-and-backups)
- [Deploy on a server](#deploy-on-a-server)
- [Render hosting](#render-hosting)
- [Security and moderation](#security-and-moderation)
- [HTTP endpoints](#http-endpoints)
- [Troubleshooting](#troubleshooting)
- [Project files and license](#project-files-and-license)

## Features

- A responsive website player for desktop and phones.
- One shared, shuffled station stream.
- Public song requests with uploader names and admin review.
- Private browser previews of pending songs; previews do not change the live station.
- Search by title, queue editing, drag reordering, play-next, and reshuffle controls.
- Community votes for play-next and reshuffle requests.
- Admin controls for accepting or declining requests, removing tracks, skipping, and pausing or resuming the shared station.
- Persistent library and pending uploads when the server uses persistent storage.

## How playback and queues work

1. The server chooses a song from the station library and runs FFmpeg to convert it to MP3 while playing.
2. `/stream.mp3` broadcasts those encoded bytes to all connected listeners.
3. Once the current song ends, the server plays the next item in the queue. When the queue is empty, it refills from the library in shuffled order.
4. After manually queued items play, normal shuffle selection continues.

The upcoming queue and current playback position are held in server memory. They reset when the app process restarts; the station starts a fresh shuffle from the saved library. The song files and their catalog are stored on disk.

### Song requests and admin review

Anyone can submit one or more audio files and provide an uploader name of 3–8 letters or numbers. New submissions appear publicly under **Community requests**. They do not play until an admin previews and accepts them. Accepted tracks move into the station library and are appended to the queue. Declined requests are deleted.

An admin can preview a request or library song privately in the website. Preview links expire after 10 minutes. Preview audio does not go to the shared station stream.

### Up next and community voting

The **Up next** list shows the server's actual upcoming queue. Admins can put a library song at the front, append it to the queue, reorder items, clear the queue, or reshuffle upcoming songs. A skip advances the shared station for every listener.

Non-admin listeners can request a song for next or request a reshuffle. A vote waits until at least one listener is connected. The current rule is:

- One listener: that listener's yes vote accepts the request immediately.
- Two listeners: both yes votes are required.
- Three or more listeners: more than half of the original ballot must vote yes.

The requester is counted as a yes vote if they are listening when voting opens. Each source IP can vote once and must remain connected to vote. Requests expire after five minutes. IP addresses do not prove unique people; VPNs, shared networks, and changing addresses can affect voting.

### Website player and station controls

- **Play / pause in this browser** controls only the website player's audio. It does not pause the station for other listeners.
- **Pause station / Resume station** stops or resumes the shared broadcast for everyone. Resume continues the same source song from its saved approximate position.
- **Skip** ends the current broadcast song and moves to the next queued item.

## Requirements

- Docker Desktop with Docker Compose on Windows or macOS, or Docker Engine with the Compose plugin on Linux.
- A persistent disk for a public deployment.
- FFmpeg is installed inside the provided container image; it does not need to be installed on the host.

## Run with Docker Compose

From the repository folder:

```sh
docker compose up --build -d
```

Open <http://localhost:8080>. The first run builds the image and creates the `radio-data` named volume. The station can be opened without signing in, but admin actions require `RADIO_ADMIN_PASSWORD` to be configured.

Useful commands:

```sh
docker compose ps                 # show container state and port mapping
docker compose logs -f afterhours # follow server and FFmpeg errors
docker compose restart afterhours # restart the app without removing its volume
docker compose down               # stop and remove the container/network; retain music
docker compose up -d               # start again
```

To permanently remove the Compose volume and its songs, run `docker compose down -v`. This deletes the library, pending requests, and saved admin lock records. Do not use `-v` when you want to keep station data.

## Configuration

Compose reads values from the process environment or a `.env` file in the repository folder. Start from this example and replace the placeholder password:

```dotenv
RADIO_ADMIN_PASSWORD=replace-with-a-long-random-secret
RADIO_BIND_ADDRESS=127.0.0.1
MAX_REQUEST_UPLOAD_BYTES=262144000
MAX_REQUESTS_PER_HOUR=20
TRUST_PROXY=0
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `RADIO_ADMIN_PASSWORD` | Empty | Password required for all admin-only changes. If empty, admin controls are open to anyone who can reach the app. Set this before starting the station. |
| `RADIO_BIND_ADDRESS` | `127.0.0.1` | Host interface for Docker's port 8080. Use `127.0.0.1` when a reverse proxy on the same host connects to it. Use `0.0.0.0` only for trusted LAN access or when the host firewall separately limits access. |
| `MAX_REQUEST_UPLOAD_BYTES` | `262144000` (250 MiB) | Maximum size of one public upload. |
| `MAX_REQUESTS_PER_HOUR` | `20` | Maximum number of upload requests per source address each hour. |
| `TRUST_PROXY` | `0` | Set to `1` only behind a trusted reverse proxy that overwrites the forwarded client-IP header and when direct app access is blocked. Used for source-IP voting and password lockouts. |
| `PORT` | `8080` | Port used by the Node.js server inside the container. Normally leave this to the hosting platform or Docker image. |
| `DATA_DIR` | `/data` in Docker | Directory for music, catalogs, and lockout records. Keep it on persistent storage. |

`.env` is ignored by Git. Do not commit secrets or put them in frontend code, a public URL, or a GitHub issue. Environment variables configured on a hosting platform should be treated as secrets too.

## Use the station

### Listen on the website

Open the station website and tap **Play**. Browsers generally require a direct tap before they allow audio playback. Use the website volume control to change volume on that device only.

### Listen in a radio app

Use the public stream URL:

```text
https://your-domain.example/stream.mp3
```

Or use the M3U playlist URL:

```text
https://your-domain.example/listen.m3u
```

For local testing, replace the domain with `localhost:8080`. Some mobile radio apps expect a plain stream URL; others accept the M3U link. The station is an internet stream, not an FM transmission and does not transmit on an over-the-air frequency.

## Audio formats and streaming

Uploads are accepted with these extensions: MP3, M4A, AAC, WAV, FLAC, OGG, OPUS, AIFF, and WMA. The extension is checked at upload time; FFmpeg must still be able to decode the file when it is played. An admin can preview a pending request before accepting it.

The live stream is encoded as MP3 at 192 kbps and 44.1 kHz. Each listener consumes roughly 192 kilobits per second, plus network overhead. For example, one listener connected for an hour receives about 86 MB of audio; ten listeners receive about ten times that amount. Hosting bandwidth limits and charges therefore matter as listeners increase.

The host and reverse proxy must allow long-lived HTTP responses for `/stream.mp3`. A proxy timeout that closes long responses will interrupt listeners. The browser player reconnects only when the page's code or the listener starts it again.

## Data, persistence, and backups

Inside the container, the app stores data under `/data`:

| Path | Contents |
| --- | --- |
| `/data/music/` | Approved library audio files. |
| `/data/pending/` | Uploaded requests awaiting review. |
| `/data/catalog.json` | Approved library metadata. |
| `/data/pending.json` | Pending request metadata. |
| `/data/admin-locks.json` | Persistent failed-password lockout records. |

Docker Compose mounts a named volume at `/data`. Rebuilding or restarting the container preserves that volume. Removing the volume, losing the host disk, or deleting a cloud disk that contains the volume loses the songs. The library is not backed up automatically. Back up the entire `/data` directory or the Docker volume to a separate location and periodically confirm that the backup can be restored.

On a cloud VM, Docker's named volume lives on that VM's disk by default. For recovery from VM loss, use a separate persistent block volume or regular off-machine backups, and make sure the volume is retained when deleting or replacing a VM.

The app does not currently store uploaded songs in Cloudflare R2 or another object-storage provider. It also does not persist the live queue, current song, or playback position across process restarts.

## Deploy on a server

For an internet-facing station, use a host that can run Docker continuously and provides persistent disk storage. Provide:

1. A Linux VM or container host with Docker support and enough persistent storage for the music library.
2. A persistent mount for `/data`.
3. A long, unique `RADIO_ADMIN_PASSWORD` set in the host's secret/environment settings.
4. An HTTPS reverse proxy or a hosting platform's HTTPS endpoint.
5. Network and bandwidth capacity for long-running audio streams.

The container listens on port 8080. In production, do not expose the plain HTTP app port directly to the internet. Put a reverse proxy in front of it and publish the proxy's HTTPS port. For example, with Caddy installed on the same host:

```caddy
radio.example.com {
    reverse_proxy localhost:8080
}
```

Keep `RADIO_BIND_ADDRESS=127.0.0.1` for a host-local proxy. If the proxy runs in a separate container, put it on the same private Docker network and proxy to `afterhours:8080`; avoid publishing port 8080 publicly. When using `TRUST_PROXY=1`, ensure only the trusted proxy can reach the app and that it sets the forwarded protocol and client IP itself.

After deployment, the website is `https://radio.example.com/`, the stream is `https://radio.example.com/stream.mp3`, and the playlist is `https://radio.example.com/listen.m3u`.

## Render hosting

This app currently uses local disk for song files. Render's free web services have an ephemeral filesystem, can spin down when idle, and do not support persistent disks. As a result, **the current app is not suitable for keeping uploads on Render Free**: uploads may be lost on restarts, spin-downs, or redeploys, and the station is not guaranteed to stay online continuously.

To run it on Render with retained uploads, use a service that supports a persistent disk and mount that disk at `/data`. Set the app's environment variables in Render, especially `RADIO_ADMIN_PASSWORD`, and deploy the repository as a Docker web service. Keep in mind that a paid persistent disk removes the ephemeral-storage problem but does not make a free service continuously available. Render Free has no persistent disk. The current code has no R2 integration; adding R2 would require code changes and credentials configured as secrets.

Vercel Functions are not a fit for the current server because the station needs a long-running process, continuous stream responses, FFmpeg, and persistent song storage.

## Security and moderation

- The website, library, pending requests, and public radio stream are intentionally readable without an admin login. Upload requests are also public and go to pending review.
- All station mutations and moderation actions require the configured admin password. The browser keeps it in `sessionStorage` for that tab and sends it to the server as a bearer authorization header. Admin access ends when the tab session ends or the user logs out.
- Three incorrect admin passwords from one source address lock admin actions from that address for 365 days. The record is stored under `/data` and survives restarts. This policy can be abused to block the legitimate admin from a shared/public IP; choose a shorter lockout before public deployment if availability matters.
- Upload limits are per source address, not per human. IP addresses can be shared or changed. Community voting uses the same limitation and should not be treated as verified identity.
- Set a strong, unique admin password. Do not expose port 8080 directly to the internet; use HTTPS. Do not set `TRUST_PROXY=1` unless direct connections are blocked and forwarded headers come only from a trusted proxy.
- The supplied Dockerfile currently runs the Node.js service as the container's default user. Treat this as a personal/hobby deployment, keep the host and container image updated, and do not assume the container is a hardened multi-tenant security boundary.
- Only upload and stream music you own or have permission to distribute. Upload approval does not grant copyright permission. The repository's software license does not grant rights to song files.

## HTTP endpoints

The website uses these endpoints. Admin-only mutations require `Authorization: Bearer <RADIO_ADMIN_PASSWORD>` when a password is configured.

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| `GET` | `/` | Public | Website player and station controls. |
| `GET` | `/stream.mp3` | Public | Continuous shared MP3 stream. |
| `GET` | `/listen.m3u` | Public | M3U playlist containing the stream URL. |
| `GET` | `/health` | Public | Simple `ok` health response. |
| `GET` | `/api/state` | Public | Current song, queue, library, pending requests, community votes, and listener count. |
| `POST` | `/api/upload` | Public | Submit one audio file as the raw request body. Headers: `x-filename` and `x-uploader-name`. |
| `POST` | `/api/admin/session` | Admin | Verify the password and return current station state. |
| `POST` | `/api/queue` | Admin | Replace/reorder queue; JSON body is an array of library track IDs. |
| `POST` | `/api/queue/next` | Admin | Add a library track to the front; JSON body `{ "id": "track-id" }`. |
| `POST` | `/api/queue/reshuffle` | Admin | Shuffle upcoming tracks. |
| `POST` | `/api/skip` | Admin | Skip the current station song. |
| `POST` | `/api/station/stop` | Admin | Pause the shared station. |
| `POST` | `/api/station/start` | Admin | Resume the shared station. |
| `POST` | `/api/pending/:id/approve` | Admin | Accept a pending song and add it to the library/queue. |
| `DELETE` | `/api/pending/:id` | Admin | Decline and delete a pending upload. |
| `DELETE` | `/api/tracks/:id` | Admin | Remove a library track and its file. |
| `POST` | `/api/tracks/:id/preview` | Admin | Issue a short-lived private preview link. |
| `POST` | `/api/pending/:id/preview` | Admin | Issue a preview link for a pending request. |
| `POST` | `/api/community/next` | Public | Request a library song for community voting; JSON body `{ "id": "track-id" }`. |
| `POST` | `/api/community/reshuffle` | Public | Request a community vote to reshuffle. |
| `POST` | `/api/community/votes/:id` | Public | Vote on a community request; JSON body `{ "approve": true }` or `{ "approve": false }`. |

The server also returns preview audio from the temporary token URL returned by the preview endpoints. Preview URLs expire and are not intended as permanent download links.

## Troubleshooting

### The page does not open

Check that Docker is running and that the container is up:

```sh
docker compose ps
docker compose logs -f afterhours
```

Open the address and port shown by Compose. If another program already uses port 8080, stop it or change the host side of the Compose port mapping.

### Admin actions ask for a password or reject it

Confirm `RADIO_ADMIN_PASSWORD` is set in `.env` or the host environment, then restart the container. If the server reports a 365-day lockout, failed attempts are stored in `/data/admin-locks.json`; restarting the container does not clear them. Avoid deleting the entire data volume, because that also deletes the music.

### A song request does not appear or will not play

Check the upload size and request limits, then review Docker logs. A valid extension does not guarantee FFmpeg can decode the file. Use admin **Preview** before accepting a request. Accepted files enter the queue after the song currently playing.

### The queue changed after restart

That is expected: the queue and playback position are in memory and are rebuilt from the persistent library on startup. The library and pending song files should remain if `/data` is mounted on persistent storage.

### A radio app cannot connect

Try the direct `/stream.mp3` URL first. Confirm the server is reachable from the phone/network, HTTPS is configured for a public host, and the reverse proxy permits long-lived stream responses. Some players accept `/listen.m3u` instead.

## Project files and license

- `server.js` — HTTP server, station playback loop, stream, uploads, moderation, and queue logic.
- `public/` — browser UI, styles, and client-side interactions.
- `Dockerfile` — Node.js and FFmpeg image.
- `docker-compose.yml` — service, port mapping, environment variables, restart policy, and persistent volume.
- `README.md` — this guide.

Application code is distributed under the MIT License in `LICENSE`. That license applies to the code, not to music uploaded by the owner or community. Do not commit `.env`, uploaded songs, or private credentials to the repository.
