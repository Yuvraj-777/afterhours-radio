# Deploy Afterhours on Render

This setup uses a Docker web service and a persistent disk for uploaded songs. It requires a paid Render service; Render Free has no persistent disks and may sleep.

## Before you deploy

- Push the `render` branch to GitHub.
- Create a strong, unique admin password. Do not reuse the password from local development.
- Check that the service plan and 10 GB disk fit your budget and music collection. The entry paid compute plan is currently about $7/month; a 10 GB disk is about $2.50/month. Bandwidth or other usage can add costs. Check [Render pricing](https://render.com/pricing) before creating the service.

## Deploy

1. Sign in to [Render](https://dashboard.render.com/) and choose **New → Blueprint**.
2. Connect the GitHub repository `Yuvraj-777/afterhours-radio`.
3. Select the `render` branch. Render reads `render.yaml` from that branch.
4. Review the service region, compute plan, and 10 GB disk mounted at `/data`.
5. Enter your admin password when prompted for `RADIO_ADMIN_PASSWORD`. Keep it private.
6. Apply the Blueprint and wait for the Docker build and health check to finish.
7. Open the service's `onrender.com` URL. Upload songs through the website, then log in as admin to preview and approve them.

## What persists

Songs, pending requests, catalog files, and admin lockouts are stored on the disk mounted at `/data`. The queue and current playback state are held in memory, so they reset when the service restarts. Keep the disk when changing or deleting services, and make a separate backup of its contents.

## Limits

- The service runs in Singapore and listens on Render's `PORT` (default 10000). The app already binds to `0.0.0.0` and uses the supplied port.
- Render terminates HTTPS and routes traffic to the service. The configured `CF-Connecting-IP` header is used for listener voting and admin lockout keys.
- A 10 GB disk may need to be increased for a large music collection. Render disks can be increased but not reduced.
- The service needs long-lived HTTP connections for `/stream.mp3`. Bandwidth usage grows with listener count.
- The free plan is not suitable for this station's persistent uploads or continuous availability.

## After deployment

Check the Render service logs if the build or health check fails. The health endpoint is `/health`; the radio stream is `/stream.mp3`; the playlist is `/listen.m3u`.
