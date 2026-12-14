# Deployment guide for APP

Nebula runs as a single Next.js app. Choose the topology that matches how you
watch:

| You want… | Deploy with |
| --- | --- |
| 4K, daily TV use, zero egress cost | **Option A — Docker on your LAN/home server/VPS** |
| Zero maintenance, remote access, light streaming | Option B — Vercel |
| Development | Option C — local dev |

---

## Option A — Self-hosted with Docker (recommended for 4K)

Runs on any x86/ARM box with Docker: home server, NAS, Raspberry Pi 5,
Oracle Cloud free tier, Hetzner, etc.

```bash
git clone <your-repo> nebula && cd nebula
cp .env.example .env.local
nano .env.local          # see the table below
docker compose up -d --build
```

The container listens on **:3000**; runtime settings persist in `./data`
(mounted volume) so channels added in the UI survive restarts.

### TLS (required when exposing beyond your LAN)

The TV's browser will block mixed content if the page is HTTPS but the stream
is HTTP, and video streams should be encrypted on the public internet. Put
Caddy in front (automatic Let's Encrypt):

```bash
printf 'tv.example.com {\n  reverse_proxy 127.0.0.1:3000\n}\n' > Caddyfile
caddy run
```

Point `tv.example.com` at your server, open the URL on the TV, bookmark it.

### Why self-hosting wins for 4K

- No per-function duration cap — a slow client just streams longer
- No 100 GB/month egress quota (one 4K movie can be 15-50 GB)
- Persistent MTProto connection → instant channel search
- LAN bandwidth to the TV is typically 100-1000 MB/s

### Environment variables

| Variable | Required | Notes |
| --- | --- | --- |
| `TMDB_API_KEY` | for real catalog | free from themoviedb.org |
| `TELEGRAM_API_ID/HASH` | for streaming | my.telegram.org |
| `TELEGRAM_SESSION` | for streaming | `npm run session` (run on your machine) |
| `TELEGRAM_CHANNELS` | for streaming | comma-separated; your account must be a member |
| `APP_SECRET` | **yes** | `openssl rand -hex 32` — signs stream tokens |
| `APP_PIN` | recommended | 4-8 digits, gates the whole app |
| `STREAM_CHUNK_MB` | no (16) | bytes per range response, 1-128 |
| `STREAM_PART_KB` | no (512) | MTProto part size |
| `DATA_DIR` | no (/app/data) | writable settings dir |
| `RATE_LIMIT_API` / `RATE_LIMIT_STREAM` | no (120/240) | per-IP req/min |

## Option B — Vercel (Hobby)

```bash
npm i -g vercel
vercel            # link, set env vars in the dashboard or `vercel env add`
vercel --prod
```

Verified platform limits (December 2026, official docs):

- Function duration: **300 s max** on the Hobby plan (per
  https://vercel.com/docs/plans/hobby) — our 16 MB chunk cap fits
  comfortably. Note: anonymous/unclaimed deployments are rejected above
  60 s (actual deploy error) — claim the project to unlock 300 s
- Memory: ~360 GB-hrs provisioned memory per month (per
  vercel.com/docs/plans/hobby)
- **100 GB/month** fast data transfer — roughly 2-6 1080p movies or ~1 heavy
  4K remux per month; the plan is also **non-commercial use only**
- Read-only filesystem → set `DATABASE_URL` (Neon/Supabase) to make channels
  and resume progress writable via the Settings page; without it, channels
  come from `TELEGRAM_CHANNELS` env only

Practical Vercel recipe: cap `STREAM_CHUNK_MB=8`, prefer 1080p sources, and
set `maxDuration` already configured in the stream route (300). If you need real
4K, run Option A and keep Vercel for the catalog UI.

## Option C — Local development

```bash
npm install
npm run dev          # http://localhost:3000 (Demo Mode with no env)
npm run session      # interactive Telegram StringSession generator
npm run typecheck && npm run lint && npm run test:run
npm run build && npm start   # production check
```

`npm run session` walkthrough:

1. Get `TELEGRAM_API_ID`/`TELEGRAM_API_HASH` from my.telegram.org
2. Run the script, enter phone → login code → (2FA password)
3. Copy the printed `TELEGRAM_SESSION` into `.env.local`
   **Treat it like a password — it fully controls your Telegram account.**

## First-run checklist

1. `GET /api/health` → `"tmdb": true, "telegram": true`, channels listed
2. Search a movie you know is in your channel → open details →
   **Sources & Quality** → your file listed with quality/size
3. Play it; seek immediately (verifies range streaming), then watch 30 s
4. Settings page: verify channels; add/remove works (self-host)
5. On the TV: bookmark the URL in the webOS browser (see docs/WEBOS.md)

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| "Telegram is not configured" banner | Missing API_ID/HASH/SESSION env |
| Sources list empty | Channel has no video matching the title; check the note field; relax naming (Nebula matches release names) |
| Playback error overlay on TV | File codec/container unsupported by the browser — use MP4/H.264 (or HEVC on UHD models). MKV will not play in the browser. |
| Frequent buffering on 4K | Raise `STREAM_CHUNK_MB` (self-host), or host closer to the TV; Telegram DC speed varies by region |
| 403 on stream URL | Token expired (>7 days) or `APP_SECRET` changed — reopen the sources list |
| Vercel function cut at 300 s | Should not happen (chunks are 16 MB); if it does, lower `STREAM_CHUNK_MB` |


### Telegram movie-search bot

Optional: set `TELEGRAM_SEARCH_BOT` to the username of an existing movie-search bot, without the leading `@`. The same value can be configured in the app's Settings page when the deployment has writable storage or Postgres configured. The bot is contacted using the MTProto account in `TELEGRAM_SESSION`; no Bot API token is needed. The account must be able to open the bot and use its search workflow.
