# Afterhours Personal Radio

A self-hosted internet radio station with a website player, shared shuffled playlist, community song requests, and a 192 kbps MP3 stream for compatible radio apps.

## Features

- Listeners hear the same live song.
- Uploads go to a public request list for admin review.
- Admins can preview a private 30-second low-bitrate sample, approve or decline requests, edit the queue, skip, pause, and resume the station.
- Listeners can request a song next or request a reshuffle through community voting.
- Search the library and listen from a phone or computer.

## Run with Docker

Install Docker Desktop or Docker Engine with Docker Compose. From this folder, run:

```sh
docker compose up --build -d
```

Open <http://localhost:8080>. The browser may require you to tap **Play** before it starts audio.

Useful commands:

```sh
docker compose logs -f afterhours # view logs
docker compose restart afterhours # restart the app
docker compose down               # stop the app, keep songs
```

`docker compose down -v` also deletes the song volume. Use it only if you want to erase station data.

## Configure admin access

Create a `.env` file in this folder before starting Docker Compose:

```dotenv
RADIO_ADMIN_PASSWORD=replace-with-a-long-random-password
```

Keep `.env` private; it is excluded from Git. If the password is empty, admin controls are open to anyone who can reach the server. After login, the password is kept in that browser tab until logout or the tab closes.

Three incorrect passwords lock admin access from that network address for 365 days. This can be abused to lock out the admin, so consider changing the policy before exposing the app publicly.

## Listen

- Website: `http://localhost:8080/`
- Audio stream: `http://localhost:8080/stream.mp3` (192 kbps MP3)
- Radio-app playlist: `http://localhost:8080/listen.m3u`

For a public site, use HTTPS and replace `localhost:8080` with your domain. The stream is internet radio; it does not transmit FM frequencies.

## Uploads and queue

- Upload MP3, M4A, AAC, WAV, FLAC, OGG, OPUS, AIFF, or WMA files.
- Enter an uploader name of 3–8 letters or numbers.
- Requests are public to view but do not play until an admin approves them.
- Approved songs enter the library and are added to the end of the queue.
- Admin previews play only in the admin's browser and do not affect the live station.
- Play-next puts a song at the front of the queue; Queue adds it to the end. The station finishes the current song first.
- Skip advances the shared station. The website Play button only controls playback in that browser.
- The station converts audio to MP3 at 192 kbps and 44.1 kHz while playing.

Community votes use active source IP addresses, not verified user accounts. One listener can approve their own request; two listeners both need to approve; with three or more, a strict majority is required. Votes expire after five minutes.

## Storage

Docker Compose stores data in a named volume mounted at `/data`:

- `/data/music/` — approved songs
- `/data/pending/` — songs awaiting review
- `/data/catalog.json` and `/data/pending.json` — song details
- `/data/admin-locks.json` — password lockouts

Songs survive container restarts and rebuilds as long as the volume remains. Back up `/data` separately. The current song and queue reset when the server restarts.

## Public hosting

- Use a Linux host that runs Docker and has persistent disk storage.
- Keep the persistent disk mounted at `/data`.
- Set a strong `RADIO_ADMIN_PASSWORD` in the host's secret settings.
- Put an HTTPS reverse proxy in front of port 8080. Do not expose plain HTTP port 8080 directly to the internet.
- Allow long-lived HTTP responses so the `/stream.mp3` connection stays open.
- Audio bandwidth grows with listener count: each listener receives about 86 MB per hour at 192 kbps.
- The private B2 bucket and server never expose original FLAC files through public download routes. The public station is a 192 kbps MP3 stream; admin previews are one-use, 30-second 96 kbps MP3 samples.
- Anyone who can listen to an internet radio stream can record the audio they hear. A public station cannot prevent copying of its broadcast, but it does not provide the original FLAC files.

For home-network access, set `RADIO_BIND_ADDRESS=0.0.0.0` in `.env` and restart Compose. Do not use this setting to expose the app directly to the public internet.

## Limits and security

- Public uploads are limited to 250 MiB per file, 5 uploads per source IP per UTC day, and 140 combined community uploads and play-next requests per UTC day.
- Each source IP can make up to 10 community play-next requests per UTC day. Admin uploads bypass the public upload quotas; votes and reshuffle requests do not count toward the 140-action cap.
- Public pages show the library, queue, pending requests, and listener count.
- Admin changes require the password. Uploads and community votes are public.
- IP-based limits can be shared or bypassed by changing networks or using a VPN.
- Only upload or broadcast music you own or have permission to stream. The code license does not grant rights to music files.

## Health check and API

- `GET /health` — returns `ok` when the server responds.
- `GET /api/state` — returns public station and queue information.
- `POST /api/upload` — submits an audio request.
- Admin and community controls are handled by the website through `/api/...` routes.

## License

The application code is under the MIT License. Uploaded music is not covered by this license. See [LICENSE](LICENSE).
