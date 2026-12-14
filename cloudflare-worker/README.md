# Nebula Cloudflare Workers gateway

A tiny Cloudflare Worker that sits in front of your Nebula backend and holds
your TMDB / Telegram API keys **server-side**, so no client ever has to type,
store, or transmit them:

```
LG TV app / browser ──▶ nebula-gateway.workers.dev (keys live here) ──▶ your Nebula backend ──▶ TMDB / Telegram
```

## Why

Without the gateway, users bring their own keys in the app's Settings screen
(website `/settings` or the TV Settings card). Keys are stored per device and
sent to the backend with every request — private by design, but:

- typing a 40-character Telegram session string with a TV remote is painful;
- the keys live in each device's `localStorage` / URL (`cfg=`) instead of one
  place you control.

With the gateway you configure the keys **once** as Worker secrets. The TV
Settings card can stay empty — the TV, the web app, and any other client just
point at the gateway URL.

## Prerequisites

- Node.js 18+
- A Cloudflare account (the free plan is enough)
- A reachable Nebula backend (Vercel, Docker, home server — anything with an
  `https://` or `http://` URL)

## One-time setup (5 minutes)

```bash
cd cloudflare-worker
npx wrangler login            # opens the Cloudflare OAuth page
npx wrangler deploy           # creates the worker; prints the *.workers.dev URL
```

Then set each secret (interactive prompts; values are encrypted at rest and
never shown again):

```bash
npx wrangler secret put BACKEND_ORIGIN       # https://your-nebula.vercel.app
npx wrangler secret put TMDB_API_KEY         # themoviedb.org → Settings → API (free)
npx wrangler secret put TELEGRAM_API_ID      # my.telegram.org → API development tools
npx wrangler secret put TELEGRAM_API_HASH    # my.telegram.org → API development tools
npx wrangler secret put TELEGRAM_SESSION     # output of `npm run session` (run in the repo on a PC)
npx wrangler secret put TELEGRAM_CHANNELS    # optional: @channel1,@channel2 — your account must be able to read them
npx wrangler secret put TELEGRAM_SEARCH_BOT  # optional: movie-search bot username
```

`BACKEND_ORIGIN` is required; everything else is optional. Deploy again after
adding secrets (`npx wrangler deploy`) — or set secrets first and deploy once.

## Verify

```bash
curl https://nebula-gateway.<your-subdomain>.workers.dev/__gateway/status
```

```json
{
  "ok": true,
  "gateway": "nebula",
  "backend": "https://your-nebula.vercel.app",
  "keys": { "tmdb": true, "telegram": true, "channels": 2, "searchBot": false },
  "pin": false
}
```

Then open `https://nebula-gateway.<your-subdomain>.workers.dev/` in a browser —
you should see the Nebula app itself, running on the real TMDB catalog with
zero keys typed anywhere.

## Point your clients at the gateway

| Client | Where | Value |
| --- | --- | --- |
| LG TV app (IPK) | Settings → **Backend Server URL** | `https://nebula-gateway.<subdomain>.workers.dev` |
| TV hosted at `/tv/` | Settings → **Backend Server URL** | same |
| Web app / desktop | just open the gateway URL | same |

The TV Settings → API keys card can stay empty: the Worker injects the keys
into every request (header `x-nebula-config`), including `<video>` stream
requests, which the plain backend could only serve via cookies.

## How it works

- Every method and path is streamed through untouched — `Range`/`206` video
  seeking, `/api/tracks` audio metadata, PIN auth, websockets-free JSON — so
  playback behaves exactly as if the client talked to the backend directly.
- Any `x-nebula-config` header sent by a caller is **stripped** first; keys
  can only originate from the Worker secrets.
- CORS is handled at the Worker (echoes the request origin, allows the
  `Range` and config headers), so the hosted web app works even when the
  backend itself would not send CORS headers.
- Responses carry `x-nebula-gateway: keys` (or `passthrough` when no secrets
  are set) so you can confirm injection is active.

### Optional: GATEWAY_PIN

By default anyone who learns your workers.dev URL can use your backend
through the gateway. To lock it down:

```bash
npx wrangler secret put GATEWAY_PIN      # e.g. openssl rand -hex 16
```

Programmatic clients must then send the header `x-nebula-pin` (or a `?pin=`
query parameter) on every request; requests without it get `401`.

Notes:

- The current TV app has no PIN field, so with a PIN set, use the gateway for
  the web app / programmatic clients and leave the TV pointed at the backend
  directly (or enter keys in the TV Settings card as before).
- The optional LAN cache (`lan-cache/`) forwards only `Range`/`Accept`
  headers and therefore cannot pass the PIN — with a LAN cache in front,
  leave `GATEWAY_PIN` unset and point the cache's `ORIGIN` at the gateway URL
  so cached streams still get the injected keys.

## Local development

```bash
cd cloudflare-worker
cp .dev.vars.example .dev.vars   # fill in locally (git-ignored)
npx wrangler dev                 # http://localhost:8787
```

## Free-plan notes

- Workers free tier: 100,000 requests/day, 10 ms CPU per request. The gateway
  is a pure streaming proxy (no media processing), so CPU is a non-issue;
  request count is the only realistic ceiling for a household.
- Video bytes flow through Cloudflare. On the free plan this is allowed
  (Cloudflare does not bill bandwidth for Workers), but for heavy 4K use the
  direct backend URL — or the LAN cache for replays — remains the most
  efficient path.

## Files

- `src/worker.js` — the gateway (routing, PIN gate, CORS, key injection, streaming proxy)
- `src/config.js` — wire-format helpers, mirrored from `src/lib/userconfig.ts` (unit-tested)
- `wrangler.toml` — Worker config (no secrets live here)
- `tests/gatewayConfig.test.ts` — vitest suite verifying the payload the Worker sends decodes exactly like the web clients'
