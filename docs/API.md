# API reference

Base URL: your deployment origin. All endpoints are same-origin JSON unless
noted. When `APP_PIN` is set, every route (except `POST /api/pin`) requires
the `nb_auth` cookie. Rate limits: 120 req/min per IP (API), 240 req/min
(stream) — configurable via `RATE_LIMIT_API` / `RATE_LIMIT_STREAM`.

---

## GET /api/health

Status snapshot.

```json
{
  "ok": true,
  "app": "Nebula",
  "mode": "demo",            // "demo" | "tmdb"
  "tmdb": false,             // TMDB_API_KEY present?
  "telegram": false,         // MTProto credentials present?
  "channels": [],            // configured channel refs
  "streamChunkBytes": 16777216
}
```

## GET /api/catalog

Home page payload: rows, hero items and genre list.

```json
{
  "rows": [{ "key": "trending", "title": "Trending This Week", "items": [Movie…] }],
  "hero": [Movie…],
  "genres": [{ "id": 16, "name": "Animation" }],
  "demo": true
}
```

## GET /api/catalog/genre/{id}?page=1

TMDB discover-by-genre (demo mode filters the built-in catalog).

```json
{ "items": [Movie…], "page": 1, "totalPages": 4 }
```

## GET /api/search?q=dune&page=1

Movie search (debounce on the client).

```json
{ "items": [Movie…], "page": 1, "totalPages": 1 }
```

## GET /api/movie/{id}

Full details incl. genres, runtime, tagline, similar movies. `404` when unknown.

```json
{
  "id": 900001, "title": "Big Buck Bunny", "overview": "…",
  "poster": "/demo/poster-bbb.png", "backdrop": "/demo/backdrop-bbb.png",
  "year": 2008, "rating": 7.6, "genreIds": [16, 35, 12],
  "tagline": "A giant rabbit with a heart bigger than himself",
  "runtime": 10, "genres": [{ "id": 16, "name": "Animation" }],
  "releaseDate": "2008-01-01", "similar": [Movie…]
}
```

## GET /api/sources?movieId=900001&title=Big%20Buck%20Bunny&year=2008

Resolves a movie to playable sources. Demo films return built-in test
streams; real mode searches configured Telegram channels and, when set,
sends the movie title plus year to the configured movie-search bot.

```json
{
  "sources": [
    {
      "token": "eyJ…sig",          // opaque; pass to /api/stream/{token}
      "label": "Big Buck Bunny",
      "quality": "1080p",          // "4K UHD" | "1440p" | "1080p" | "720p" | "SD"
      "codec": "H.264",            // or null
      "sizeBytes": 10485760,
      "channel": "my_movies",      // telegram channel (null for demo)
      "kind": "tg",                // "tg" | "demo" | "bot-result" (bot-result token is resolved by POST /api/telegram/select)
      "fileName": "Big.Buck.Bunny.2008.1080p.mp4",
      "note": "archive.org mirror — may be slow"  // optional
    }
  ],
  "note": "…"                     // present when nothing found / not configured
}
```

## GET | HEAD /api/stream/{token}  ★

The streaming endpoint. `token` comes from `/api/sources` (HMAC-signed,
7-day expiry).

Behavior (verified in this build):

| Request | Response |
| --- | --- |
| no `Range`, small file | `200` full body |
| no `Range`, big file | `206` first `STREAM_CHUNK_MB` bytes |
| `Range: bytes=100-1123` | `206` with `Content-Range: bytes 100-1123/10484984` |
| `Range: bytes=X-` | `206` capped at `STREAM_CHUNK_MB` (browsers auto-continue) |
| `Range: bytes=-500` | `206` last 500 bytes |
| `Range: bytes=<beyond EOF>-` | `416` with `Content-Range: bytes */size` |
| multi-range | first range only |
| invalid/garbage token | `403` |
| message deleted / not a video | `404` |

Headers on success: `Accept-Ranges: bytes`, `Content-Type` (from the Telegram
document mime), `Content-Length`, `Content-Range` (for 206).

Notes:

- Telegram path: the served range start is aligned down to 4096 and the end
  extended, so the response always covers the requested bytes.
- Client disconnects abort the upstream MTProto download immediately
  (`request.signal`).
- Vercel: `maxDuration: 300` (Hobby plan maximum, per
  vercel.com/docs/plans/hobby; anonymous unclaimed deployments cap at 60 s).

## GET /api/tracks?token={streamToken}

Audio-track metadata for a stream token, parsed server-side from the container
header (first 256 KB, plus the last 256 KB when an MP4 `moov` atom lives at
the end). Lets every client — including browsers without the WebKit
`audioTracks` API — show the audio languages a file contains. Results are
cached in memory for 10 minutes per source.

```json
{
  "container": "mp4",
  "audioTracks": [
    { "index": 0, "language": "hin", "codec": "mp4a" },
    { "index": 1, "language": "eng", "codec": "ac-3" }
  ]
}
```

- `container`: `mp4`, `mkv` or `unknown`.
- MKV entries additionally carry `languageIetf` (BCP-47), `name` and a
  `codec` of the form `A_AC3` / `A_AAC`; MP4 entries carry the raw ISO-639-2
  language and the `stsd` codec 4CC (`mp4a`, `ac-3`, `ec-3`…).
- Switching tracks remains a client capability: webOS/Safari (WebKit) expose
  `video.audioTracks` and the players use it; browsers without the API decode
  the first track and display this metadata read-only.
- Errors: `403` invalid token, `404` source unavailable, `502` upstream.

## POST /api/pin

```json
{ "pin": "1234" }
```

`200` sets the `nb_auth` cookie (90 days, HttpOnly) · `401` wrong PIN ·
`429` after 10 attempts/min.

## GET /api/settings · POST /api/settings

`GET` → `{ app, mode, telegramConfigured, channels, canPersist }`

`POST { "action": "add" | "remove", "channel": "my_movies" }`
→ updates the runtime channel list. `501` on read-only hosts (Vercel) — use
`TELEGRAM_CHANNELS` there. Channel names must match `^[\w.\-]{3,64}$` or be
numeric ids.

## User-supplied API keys (BYO credentials)

Any visitor can bring their own TMDB / Telegram credentials from the website
settings page (`/settings`) or the TV app settings screen. Keys are stored
per device (browser `localStorage`, mirrored into the `nb_ucfg` cookie) and
delivered to the server per request — never persisted server-side:

1. `x-nebula-config: <base64url JSON>` header (used by the web client and
   the TV app's XHR calls).
2. `nb_ucfg` cookie — same payload, so server-rendered pages and `<video>`
   stream requests receive the keys too.
3. `?cfg=<base64url JSON>` query parameter — accepted only by
   `GET /api/stream/{token}` and `GET /api/tracks`, for clients that can
   neither send headers nor carry cookies (the bundled webOS IPK runs from
   `file://`). Precedence: header, then query, then cookie fallback, then
   deployment environment.

The JSON payload is
`{ tmdbApiKey, telegramApiId, telegramApiHash, telegramSession, telegramChannels[], telegramSearchBot }`
encoded base64url without padding, capped at 6000 characters and fully
validated (unknown fields ignored, malformed values dropped) before use.

## MediaSource / Movie shapes

```ts
interface Movie {
  id: number; title: string; overview: string;
  poster: string | null; backdrop: string | null;
  year: number | null; rating: number | null; genreIds: number[];
}
```


## Telegram movie-search bot

Configure an existing bot username in Settings (or set `TELEGRAM_SEARCH_BOT`). Nebula uses the user's `TELEGRAM_SESSION` MTProto session: it sends the catalog movie title to that bot, reads incoming replies and callback-button labels, then exposes selectable file results.

Selecting a callback result calls `POST /api/telegram/select` with the short-lived signed selection token. The server invokes the Telegram callback using the stored button data, waits for a video/document message in the bot chat, and returns a normal signed stream source. The client then uses the existing `/api/stream/{token}` byte-range endpoint.

The search bot does not need to be owned by the Nebula operator. The signed-in Telegram account must be able to open and interact with the bot. Bot-specific custom commands, web-app buttons, URL-only results, and human verification flows are not automatically bypassed; those may need a bot-specific adapter. MKV files can be streamed as bytes, but LG webOS browser codec/container support varies and MKV playback may require remuxing outside Nebula.
