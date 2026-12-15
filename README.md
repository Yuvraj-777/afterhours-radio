# Afterhours Personal Radio

Afterhours turns a music collection into one shared internet radio station. It has a browser player and an MP3 stream that compatible internet radio apps can open. The server shuffles the station library, and listeners hear the same live song at the same time.

## How the queue works

- Anyone can submit one or many audio files after entering an uploader name (3–8 letters or numbers). The name appears beside each song in the public **Community requests** list and stays with the song if approved. Requests do not enter the library or queue until an admin approves them. Approved songs are saved on the station server and added to the end of the current queue. Songs stay across restarts and rebuilds until an admin deletes them or the persistent volume is removed.
- After admin sign-in, use **Preview** on a request or library song to listen privately in that browser before deciding what to do. A short-lived preview link streams the original audio; it does not affect the shared station.
- Search the station library by song title, then add a result to the front or end of the queue.
- The **Up next** panel is filled from the shuffled station library, so it shows the real upcoming songs instead of appearing empty. **Play next** puts a song at the front of that list. **＋ Queue** adds it to the end. You can add as many songs as you like, subject to available server storage.
- The song already playing finishes first. The station then plays queued songs in order, then resumes random selection from the library.
- Drag queued songs to reorder them. **Skip** advances the shared station for every listener. Clearing the queue returns to shuffle after the current song.
- Anyone can request a song for next or request a reshuffle through the **Community queue**. Requests wait in the list until at least one listener is connected; then voting opens. With one listener, their yes vote passes the request immediately. With two listeners, both must approve; with three or more, a strict majority is enough. The requester’s vote counts as yes if they are listening when voting opens. Each participating IP votes once and must still be listening. Requests expire after five minutes. Admins can still make queue and shuffle changes directly.
- **Pause station** pauses the shared station for everyone, retaining the current song position; **Resume station** continues from there. The green website player button only plays or pauses audio in this browser.
- Audio is encoded to MP3 as the station plays it. The source files remain in the server's persistent `/data` volume.

## Run locally

Install Docker Desktop (Windows/macOS) or Docker Engine with Docker Compose (Linux), open a terminal in this folder, and run:

```sh
docker compose up --build -d
```

Open [http://localhost:8080](http://localhost:8080). Submit a few audio files, sign in as admin, approve them in Community requests, then press the green play button. The radio stream is at `http://localhost:8080/stream.mp3`; a radio-app playlist is at `http://localhost:8080/listen.m3u`.

The Compose setup keeps uploads in a named Docker volume called `radio-data`, so restarting the container does not erase your library. To stop it, run `docker compose down`. Do not remove the volume if you want to keep your music.

## Make it public

You need a Docker host with a persistent disk, a public domain, and HTTPS. The host needs its `/data` volume mounted in the container. `RADIO_ADMIN_PASSWORD` is read by the server and never included in the website files or API responses. Public song submissions do not require a password. Approving or declining requests and all other station controls require the admin password; after successful sign-in it stays in that browser tab's session storage until the tab closes. Three incorrect password attempts lock admin access for that source address for 365 days. Lock records are stored in `/data/admin-locks.json` and survive restarts. This long lockout also creates an availability risk: anyone who can reach the site can intentionally lock out admin access from their network address. Keep the `.env` file private and out of source control.

The local `.env` file is set up for this workspace. For another host, set `RADIO_ADMIN_PASSWORD` in the host's secret/environment settings. In PowerShell:

```powershell
$env:RADIO_ADMIN_PASSWORD = "use-a-unique-long-random-secret"
docker compose up --build -d
```

This protects moderation, library edits, queue edits, station-wide skip, stop, and resume; listening, library viewing, and pending-request viewing remain public. Public uploads are limited to 250 MiB per file and 20 requests per source address per hour by default; configure with `MAX_REQUEST_UPLOAD_BYTES` and `MAX_REQUESTS_PER_HOUR`. Community votes are limited to one vote per distinct active IP, but changing networks or using VPNs can evade IP based limits; IP addresses cannot prove that each vote comes from a different person. The password supplied for this local setup is guessable, so change it to a unique random secret before making the station public. Docker publishes port `8080` on localhost by default. Do not change that to a public interface on an internet facing host; route public traffic through HTTPS.

Put an HTTPS reverse proxy such as Caddy in front of port `8080`. Point your domain to the host, configure the proxy to forward requests to the Afterhours container, and preserve the `Host` header and `X-Forwarded-Proto: https`. If Caddy runs directly on the host, the relevant site block is:

```caddy
radio.example.com {
    reverse_proxy localhost:8080
}
```

If Caddy runs in another container on the same Docker network, use the Afterhours service name as its upstream (`reverse_proxy afterhours:8080`). When the app is behind a trusted reverse proxy, set `TRUST_PROXY=1` so failed-password limits use the listener's forwarded client IP. Only enable this when direct public access to port `8080` is blocked.

To let other devices on your home network connect directly, set `RADIO_BIND_ADDRESS=0.0.0.0` in `.env` and restart Compose. Keep the default `127.0.0.1` on a host where a reverse proxy runs locally; the proxy can still reach the app through `localhost:8080`.

Configure the hosting platform's persistent disk at `/data`, set `RADIO_ADMIN_PASSWORD` in its secret/environment settings, and expose the proxy on ports 80 and 443. Once deployed, share `https://radio.example.com/` for the website and `https://radio.example.com/stream.mp3` (or `/listen.m3u`) for radio apps. Do not put the admin password in a public URL.

The container listens on port `8080`. It needs FFmpeg, included in the provided Docker image. Total library and pending request storage is limited by the persistent disk. Keep the disk attached when redeploying, or uploaded songs will be lost.

## Audio formats

MP3, M4A, AAC, WAV, FLAC, OGG, OPUS, AIFF, and WMA are accepted when FFmpeg can decode them. The outgoing station stream is MP3 at 192 kbps, 44.1 kHz. Audio playback uses bandwidth for every listener; the host must allow long-lived HTTP responses for `/stream.mp3`.

## Endpoints

- `/` — website player and station controls
- `/stream.mp3` — continuous shared MP3 radio stream
- `/listen.m3u` — playlist file for compatible radio players
- `/api/state` — current song, library, upcoming queue and public pending requests
- `POST /api/upload` — submit an audio file for review
- `POST /api/pending/:id/approve` / `DELETE /api/pending/:id` — admin approval or decline
- `/health` — health check

This project is a self-hostable starting point; it does not create a hosting account, domain, or publicly deployed server for you.
