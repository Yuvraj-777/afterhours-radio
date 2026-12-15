# Free Render setup with Backblaze B2

Render Free uses an ephemeral filesystem, so this branch stores the song files, catalogs, and admin lockout records in a private Backblaze B2 bucket through its S3-compatible API.

Render Free may sleep after idle time or restart. B2 keeps uploaded files, but the radio process is not guaranteed to stay online 24/7. Backblaze currently includes 10 GB of storage free; downloads are free up to 3x the average monthly stored data. Review [Backblaze pricing](https://www.backblaze.com/cloud-storage/pricing) and [Render Free limits](https://render.com/docs/free).

## 1. Create the B2 bucket and a restricted key

1. Create a bucket in Backblaze B2. Keep it **Private**, leave encryption enabled, and keep **Object Lock disabled** so the app can delete songs.
2. Open **B2 Cloud Storage → Application Keys → Add a New Application Key**.
3. Create a standard key restricted to this bucket, with **Read and Write** access. Do not use the Master Application Key.
4. Save the key ID and application key securely. The application key is shown only once.
5. From the bucket details, copy the S3 endpoint and region. For EU Central, the endpoint is typically `s3.eu-central-003.backblazeb2.com` and the region is `eu-central-003`; use the exact values shown for your bucket.
6. Add a CORS rule to the private bucket so the browser can upload directly. Allow your exact Render website origin (for example, `https://afterhours-radio.onrender.com`) for the S3-compatible API. The rule needs the `s3_put` operation, `*` allowed headers, and a 3600-second max age. Keep the origin restricted to your Render site. CORS permits the browser request; it does not make the bucket public. See [Backblaze CORS rules](https://www.backblaze.com/docs/cloud-storage-cross-origin-resource-sharing-rules).

## 2. Deploy the Blueprint

1. In Render, choose **New → Blueprint** and connect `Yuvraj-777/afterhours-radio`.
2. Select the `render` branch so Render reads its `render.yaml`.
3. Enter these values when prompted:
   - `RADIO_ADMIN_PASSWORD` — a long, unique admin password.
   - `STORAGE_BUCKET` — the B2 bucket name.
   - `STORAGE_ENDPOINT` — the S3 endpoint hostname or full HTTPS URL.
   - `STORAGE_REGION` — the region code from the endpoint, such as `eu-central-003`.
   - `STORAGE_ACCESS_KEY_ID` — the restricted key ID.
   - `STORAGE_SECRET_ACCESS_KEY` — the restricted application key.
4. Apply the Blueprint and wait for the Docker build and `/health` check to finish.
5. Open the `onrender.com` URL, upload a song request, then sign in as admin to preview and approve it.

Keep the credentials out of GitHub, chat, and website code. If a key has been exposed, delete it in Backblaze and create a replacement.

## What persists

- B2 stores approved songs, pending uploads, catalogs, and admin lockout records.
- The browser uploads each file directly to a short-lived, single-object B2 URL. Song bytes do not pass through Render; the application key remains on the server.
- Audio is fetched from B2 to temporary local storage when played or previewed.
- Queue, current song, playback position, listeners, and community votes reset if Render restarts or sleeps.
- When the service starts again, it automatically shuffles the available library and starts radio playback. Website listeners who already pressed Play will attempt to reconnect after a temporary stream interruption.
- The station may take time to wake. Render Free cannot guarantee a continuously available stream.

The server listens on Render's `PORT`, binds to `0.0.0.0`, and uses `CF-Connecting-IP` for listener and lockout keys behind Render's proxy. The endpoints are `/health`, `/stream.mp3`, and `/listen.m3u`.
