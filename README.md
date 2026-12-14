# Nebula — a Netflix-style personal streamer for LG webOS TVs

Nebula gives you a premium, remote-friendly streaming interface on your TV: a
TMDB-powered movie catalog, genre browsing and search, and direct HTTP
range-streaming of video files from Telegram channels or an existing movie-search bot — no
full-file downloads, instant seeking, 4K-capable.

```
TMDB (metadata)  ──┐
                   ├──▶  Next.js app (this repo)  ──▶  LG webOS TV browser / web app
Telegram (channels + search bot) ──┘         │
                             └── MTProto (teleproto) byte-range downloads
```

## Features

- **Netflix-style UI** — auto-rotating hero, carousels, continue-watching, details pages, search, genre browsing
- **TV-first navigation** — custom D-pad spatial navigation engine, Magic Remote pointer + on-screen keyboard, Back key handling (webOS keycode 461)
- **Streaming engine** — HTTP `206 Partial Content`, `416` range errors, suffix ranges, chunk-capped responses, client-disconnect aborts, byte-exact integrity
- **Audio track picker** — per-file audio languages parsed server-side (`/api/tracks?token=…`, MP4 + MKV containers) and surfaced in both players; full switching on webOS/Safari via the `audioTracks` API, informative read-only list elsewhere
- **Telegram media discovery** — searches configured channels and can message a configured movie-search bot from your signed-in user account, interpret inline result buttons, request the selected file, and stream the returned document
- **Player** — fullscreen, seek bar, ±10s, resume playback, source/quality hot-switching, buffering + codec-error states
- **Demo Mode** — full product experience with built-in open movies and test streams, zero credentials required
- **LAN cache** — optional pendrive-backed streaming cache on your home network (Raspberry Pi / PC / Jio ONT USB drive): instant replays, seeks and rewinds over LAN, less Telegram traffic, offline rewatch of cached films (`lan-cache/`, [docs/LAN-CACHE.md](docs/LAN-CACHE.md))
- **Security** — optional PIN gate, HMAC-signed stream tokens, per-IP rate limiting

## Quick start

### 0. Deploy to Cloudflare Workers (recommended)

The full app runs natively on Cloudflare Workers — see [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md).
Push to `main` and Workers Builds deploys it; API keys live as Worker secrets, never on the client.

### 1. Run locally (Demo Mode — no credentials)

```bash
npm install
npm run dev
# open http://localhost:3000 — browse, pick a film, play it
```

### 2. Self-hosted with Docker (recommended for 4K)

```bash
cp .env.example .env.local   # fill in your values (see below)
docker compose up -d --build
# open http://<server-ip>:3000 on your TV's browser
```

### 3. Vercel (Hobby)

```bash
vercel                      # import repo, set env vars, deploy
```

Read [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the trade-offs (Vercel
Hobby: 300 s function cap (60 s before you claim the deployment); 100 GB/month transfer — limits 4K use) and
the recommended 4K setup.

## Enabling the real catalog

| Variable | Where to get it |
| --- | --- |
| `TMDB_API_KEY` | [themoviedb.org/settings/api](https://www.themoviedb.org/settings/api) (free) |
| `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` | [my.telegram.org](https://my.telegram.org) → API development tools |
| `TELEGRAM_SESSION` | `npm run session` (interactive generator) |
| `TELEGRAM_SEARCH_BOT` | Optional existing search-bot username (or configure it in Settings) |
| `TELEGRAM_CHANNELS` | Comma-separated channel usernames/ids **your account can read** |
| `APP_SECRET` | `openssl rand -hex 32` |
| `APP_PIN` | Optional 4-8 digit PIN that locks the app |

See [.env.example](.env.example) for every option with explanations.

> **Session safety:** `TELEGRAM_SESSION` grants full access to your Telegram
> account. Keep it secret; never commit it.

## Put it on your LG TV

The simplest path: open the app's URL in the **LG webOS browser** and bookmark
it. For a home-screen icon, package the hosted web-app shell:

```bash
./scripts/package-webos.sh https://your-nebula-host
ares-install --device tv nebula-hosted-app_1.0.0_all.ipk
```

Full instructions (Developer Mode, key handling, codec notes): [docs/WEBOS.md](docs/WEBOS.md).

## Watching 4K

Nebula streams the original file — a 2160p MP4 (H.264/HEVC) plays at 4K on
UHD webOS models. Practical requirements:

1. **Codec**: MP4/H.264 plays everywhere; HEVC in MP4 works on UHD models
   (webOS 4+). MKV is not playable in the browser.
2. **Bandwidth**: 4K needs 15-50 MB/s sustained — Telegram DCs deliver this
   easily, but serverless free tiers do not. **Self-host on your LAN** (or a
   nearby VPS) for reliable 4K.
3. **File size**: Telegram standard accounts cap files at 2 GB (Premium: 4 GB).

## Project structure

```
src/
  app/                    # Next.js App Router (pages + API routes)
    api/stream/[token]/   # ★ the streaming endpoint (Range/206/416)
    api/sources/          # Telegram channel discovery
    api/{catalog,search,movie,settings,pin,health}/
  components/
    tv/                   # spatial nav, rows, hero, cards, details, search
    player/               # fullscreen player + controls
  lib/
    stream/               # range planning, HMAC tokens, backpressure pipe
    telegram/             # teleproto client, discovery, source resolution
    tmdb/                 # TMDB client + mappers
    demo/                 # demo-mode catalog (open movies)
    tv/                   # pure spatial-navigation geometry
tests/                    # vitest suites (95 tests)
webos/                    # hosted web-app shell for IPK packaging
docs/                     # architecture, API, deployment, webOS, security, testing
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — system design, streaming design, decisions and research findings
- [API reference](docs/API.md) — every endpoint with examples
- [Deployment guide](docs/DEPLOYMENT.md) — Docker, Vercel, home server, TLS
- [LG webOS setup](docs/WEBOS.md) — browser vs native packaging, remote keys, codecs
- [LAN cache setup](docs/LAN-CACHE.md) — pendrive-backed caching: Jio ONT USB, Raspberry Pi, Docker, Termux
- [Security & limitations](docs/SECURITY.md)
- [Testing report](docs/TESTING.md) — what is verified, partially tested, unverified

## Legal

Nebula is a personal media front-end. It only reads channels your Telegram
account already has access to and never joins or bypasses anything. **You are
responsible for ensuring you are authorized to stream the content you serve**
and for complying with the laws and terms of service that apply to you.

## Verification status (summary)

- ✅ 95 automated unit/integration tests (range planning, tokens, pipe, matching, TMDB mappers, TV geometry, PIN, auth)
- ✅ Live smoke-tested in this build: demo catalog, search, sources, streaming (200/206/416/HEAD/suffix, byte-exact integrity), watch page
- ⚠️ Requires real credentials to verify: Telegram MTProto streaming, channel discovery
- ⚠️ Requires physical TV to verify: D-pad feel, 4K decode, Back key behavior in the browser

Details: [docs/TESTING.md](docs/TESTING.md).
