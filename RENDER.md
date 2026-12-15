# Free Render setup

This branch configures the app for Render Free and Cloudflare R2. Render's local filesystem is temporary, so the app stores uploaded audio and its catalogs in a private R2 bucket.

Render Free can sleep when idle and can restart. R2 keeps songs, but does not keep the radio process running 24/7. R2's free allowance currently includes 10 GB-month of storage and free internet egress; usage above the allowance may cost money. See [Render Free limits](https://render.com/docs/free) and [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

## 1. Create a private R2 bucket

1. In Cloudflare, open **R2 Object Storage** and create a bucket, for example `afterhours-songs`.
2. Leave public access disabled. The radio server accesses files using its credentials; listeners receive audio through the radio stream.
3. In R2 API Tokens, create a token with **Object Read & Write** permission limited to this bucket.
4. Save the **Account ID**, **Access Key ID**, and **Secret Access Key**. The secret is shown once. Do not put these values in GitHub or website code.

## 2. Deploy the Blueprint

1. Push the `render` branch to GitHub.
2. In Render, choose **New → Blueprint** and connect `Yuvraj-777/afterhours-radio`.
3. Select the `render` branch so Render reads its `render.yaml`.
4. Enter these secrets when prompted:
   - `RADIO_ADMIN_PASSWORD` — choose a long, unique password.
   - `R2_BUCKET` — the bucket name, such as `afterhours-songs`.
   - `R2_ACCOUNT_ID` — the Cloudflare Account ID.
   - `R2_ACCESS_KEY_ID` — the R2 token's access key.
   - `R2_SECRET_ACCESS_KEY` — the R2 token's secret key.
5. Apply the Blueprint and wait for the Docker build and `/health` check to finish.
6. Open the service's `onrender.com` URL, upload requests, then sign in as admin to preview and approve them.

The Blueprint selects Render's Free compute plan. It does not create a Render disk. `DATA_DIR` is temporary cache space; R2 stores the persistent catalog, pending files, approved songs, and admin lockouts.

## What to expect

- Uploads, approvals, deletions, and lockout records are saved to R2.
- Audio files are fetched from R2 to temporary local storage when the station plays or previews them.
- The queue, current song, playback position, listener connections, and community votes reset when Render restarts or sleeps.
- A sleeping service takes time to wake on the next visit. Free hosting cannot guarantee a continuously available radio stream.
- Keep R2 under its free storage and request allowances. Monitor usage in Cloudflare.

The app listens on Render's `PORT` and binds to `0.0.0.0`. It uses `CF-Connecting-IP` for listener and lockout keys behind Render's proxy. The endpoints are `/health`, `/stream.mp3`, and `/listen.m3u`.
