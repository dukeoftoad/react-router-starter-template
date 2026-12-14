# Security & limitations report

## Threat model

A personal app deployed on a home LAN or small VPS, operated by the owner,
watched on a TV. Adversaries: opportunistic scanners (public deployments),
guest devices on the LAN, credential theft from the host.

## Implemented protections

| Protection | Detail |
| --- | --- |
| **PIN gate** | Optional 4-8 digit `APP_PIN` locks every page and API route (HttpOnly, SameSite=Lax cookie, 90-day expiry). PIN comparison and cookie value use `crypto.timingSafeEqual` / HMAC-SHA256 with `APP_SECRET`. Brute-force: 10 attempts/min/IP. |
| **Signed stream tokens** | `/api/stream` only accepts HMAC-SHA256-signed tokens minted by `/api/sources` (7-day expiry, constant-time compare). This prevents using the endpoint as an open proxy to arbitrary Telegram messages — only files the server itself matched can be fetched. |
| **Authorization scope** | Nebula reads only channels the logged-in Telegram account can already read. It never joins channels, never uses bot APIs, never bypasses access controls. |
| **Rate limiting** | Sliding-window per-IP limits (API 120/min, stream 240/min, PIN 10/min) — in-memory, per instance. |
| **Credential hygiene** | All secrets are environment variables; `.env*` files are git-ignored and excluded from the Docker build context. No secret ever reaches the browser. |
| **Same-origin design** | TV talks to one origin; no CORS headers opened, no third-party scripts, no analytics. |
| **Transport** | Vercel: HTTPS by default. Self-host: plain HTTP is fine on an isolated LAN; use a TLS reverse proxy (Caddy) whenever the app leaves the LAN. The TV browser will refuse mixed content, which protects the stream path too. |
| **Error handling** | Route errors are logged server-side; clients receive generic messages. Stream aborts (client disconnects) free MTProto resources immediately. |

## Residual risks (know them)

1. **`TELEGRAM_SESSION` is account-equivalent.** Anyone who reads it controls
   the Telegram account (reads, writes, 2FA-less logins are not possible, but
   full account usage is). Store it exactly like a password: secrets manager,
   permission-restricted `.env`, never in git, never in screenshots.
2. **No HTTPS on LAN by default.** A hostile device on the same LAN could
   sniff traffic or hit the API. Mitigate with a PIN + TLS if that matters
   for you.
3. **Rate limiting is per-process.** With multiple instances behind a load
   balancer, limits multiply. Acceptable for the intended deployment size;
   swap in Redis if you scale.
4. **Token validity is 7 days.** A leaked stream URL plays for a week (or
   until the underlying message disappears). Rotate `APP_SECRET` to revoke
   everything at once.
5. **The demo-mode remote proxy** fetches only hardcoded HTTPS URLs from
   `src/lib/demo/catalog.ts` — not user-controllable (no SSRF surface).
6. **No DRM.** Files are streamed as-is; anyone with the URL + valid cookie
   can download the raw bytes. That's inherent to direct streaming.

## Legal / compliance

- Nebula is a personal media front-end for content **the operator is
  authorized to access** (e.g. self-uploaded files, licensed material).
- The operator is responsible for complying with copyright law and Telegram's
  Terms of Service for their account.
- Vercel's Hobby plan additionally restricts to **non-commercial use**.

## Limitations (honest list)

| Area | Limitation |
| --- | --- |
| Codecs | No transcoding/remux. MKV and exotic audio (DTS/TrueHD) generally won't play in the webOS browser; MP4/H.264/AAC is the safe path, HEVC for 4K on UHD models. |
| File size | Telegram caps files at 2 GB (4 GB with Premium). Larger media must be split. |
| Subtitles | External .srt sidecar files are not wired up yet (roadmap: Telegram document lookup + `<track>`). |
| Serverless streaming | Works, but 100 GB/month (Vercel Hobby) makes heavy 4K use impractical; self-host instead. |
| Multi-user | Single shared catalog; no per-user profiles. Resume positions are per-TV (localStorage). |
| Discovery quality | Depends on file naming in your channels; heavily obfuscated names score below the 0.6 threshold and are skipped. |
| Old webOS | webOS 4.x/5.x browsers (Chromium 53/68) are expected to render the UI but are untested on hardware; webOS 22+ is the primary target. |
| Session refresh | `TELEGRAM_SESSION` can expire/be revoked by Telegram; re-run `npm run session` and update the env if auth errors appear. |
