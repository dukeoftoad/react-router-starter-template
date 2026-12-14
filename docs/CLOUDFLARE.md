# Deploying Nebula to Cloudflare Workers

Nebula runs **natively on Cloudflare Workers** via the [OpenNext Cloudflare adapter](https://opennext.js.org/cloudflare):
one Worker serves the web app, the TV app and every `/api/*` route, holding all
API keys as Worker secrets. No Vercel, no separate backend, no keys on any client.

```
LG webOS TV / browser ──▶  https://<your-worker>.workers.dev  ──┬──▶ TMDB API
   (IPK Backend Server URL)                                     ├──▶ Telegram MTProto (teleproto over TCP)
                                                                └──▶ Neon Postgres (HTTP driver)
```

## 1. One-time setup

The Worker is created from this repo via Cloudflare's git integration
(Workers Builds): push to `main` and Cloudflare runs `npm run build` followed by
`npx wrangler deploy`, publishing `.open-next/worker.js` + `.open-next/assets`.

## 2. Required Worker variables / secrets

Set these once in the dashboard: **Workers & Pages → your worker → Settings →
Variables and Secrets**. The app reads them from `process.env` (populated by
OpenNext from your bindings).

| Variable | Type | Required | Notes |
| --- | --- | --- | --- |
| `TMDB_API_KEY` | secret | yes | TMDB v3 API key |
| `TELEGRAM_API_ID` | secret | yes | from my.telegram.org |
| `TELEGRAM_API_HASH` | secret | yes | from my.telegram.org |
| `TELEGRAM_SESSION` | secret | yes | **full StringSession** (`1BQANOTE...`), generated with `npm run session`. A short "session id" does not work |
| `TELEGRAM_SEARCH_BOT` | var | recommended | username of your movie-search bot (e.g. `TBFilesRobot`) |
| `TELEGRAM_CHANNELS` | var | optional | comma-separated channel usernames |
| `DATABASE_URL` | secret | optional | Neon connection string — enables continue-watching + stored channels. Must be a `neon.tech` URL (HTTP driver, Workers-safe) |
| `APP_PIN` | var | recommended | PIN gate for the UI (e.g. `456123`) |
| `APP_SECRET` | secret | recommended | `openssl rand -hex 32` — signs PIN cookies + stream tokens |
| `STREAM_CHUNK_BYTES` | var | optional | default 12582912 (12 MB) per streaming request |

Notes:
- `BACKEND_ORIGIN` and `GATEWAY_PIN` were only used by the old gateway-worker
  architecture and are **no longer needed** (harmless if left).
- The same `TELEGRAM_SESSION` must not be used by two running backends at once
  (Telegram revokes duplicated sessions). Run exactly one backend per session string.

## 3. Verify

```
https://<your-worker>.workers.dev/api/health
→ {"ok":true,"mode":"tmdb","tmdb":true,"telegram":true,...}
```

Then open the app, search a movie, pick a file, play. On the TV, the IPK's
Backend Server URL simply stays `https://<your-worker>.workers.dev`.

## 4. Plans and limits

- **Workers Paid (USD 5/mo) is strongly recommended.** Playback decrypts
  MTProto chunks on-CPU; the free plan's 10 ms CPU cap aborts video requests.
- Streaming is chunk-capped (`STREAM_CHUNK_BYTES`): each `<video>` range request
  downloads at most one chunk from Telegram, matching the resumable-pump design.
- Lower `STREAM_CHUNK_BYTES` (e.g. 4194304) if a device struggles with seeking.

## 5. Local development

```
npm install
npm run dev          # Next.js dev server (Node)
npm run build        # opennextjs-cloudflare build → .open-next/
npm run deploy       # wrangler deploy (needs wrangler login)
```

`npm run session` (on your machine) prints the StringSession to paste into
`TELEGRAM_SESSION`.
