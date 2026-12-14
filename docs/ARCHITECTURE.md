# Architecture

## 1. System overview

```
                       ┌────────────────────────────────────────────┐
                       │            LG webOS TV (browser / app)     │
                       │  Next.js UI (RSC + client components)      │
                       │  SpatialNav engine  ·  <video> element     │
                       └───────────────┬────────────────────────────┘
                                       │ HTTPS, same origin
                                       │ (Range requests while playing)
                       ┌───────────────▼────────────────────────────┐
                       │            Next.js server (Node)           │
                       │                                            │
                       │  /api/catalog /api/search /api/movie       │
                       │      └──▶ TMDB v3 (cached 1h)              │
                       │                                            │
                       │  /api/sources  ──▶ Telegram discovery       │
                       │  /api/stream/{token}                       │
                       │      ├── demo: proxy remote test CDN       │
                       │      └── tg:   teleproto iterDownload      │
                       │  /api/pin /api/settings /api/health        │
                       └───────────────┬────────────────────────────┘
                                       │ MTProto (TCP)
                       ┌───────────────▼──────────────┐
                       │        Telegram DCs           │
                       └───────────────────────────────┘
```

One process serves everything — pages, metadata and streams — which keeps the
TV on a single origin (no CORS, no mixed content). The same artifact runs as:

- **Self-hosted** (Docker / bare Node) — recommended, required for reliable 4K
- **Vercel serverless** — same code, documented platform limits

## 2. Streaming design (the core)

**Goal:** stream a multi-GB Telegram file to a browser `<video>` element with
seeking, bounded memory, bounded request duration, and instant client abort.

### 2.1 The chunked-range strategy

The browser's video element issues `Range: bytes=X-` requests. Nebula answers
each one with **at most `STREAM_CHUNK_MB` (default 16 MB)** of data as a
`206 Partial Content` response carrying `Content-Range` + exact
`Content-Length`. When the player needs more, it issues the next range
request automatically (standard Chromium behavior — the webOS browser is
Chromium-based). Consequences:

- **Bounded memory:** at most one 512 KB MTProto part is buffered per stream
  (the pipe is `pull`-based, so backpressure is native).
- **Bounded duration:** each request serves ≤16 MB, so a Vercel Hobby
  function (300 s max per https://vercel.com/docs/plans/hobby; anonymous
  unclaimed deployments cap at 60 s) can deliver ~16 MB even at a modest
  60 KB/s; at real speeds (5-40 MB/s) a chunk takes well under a second of
  wall time.
- **Cheap seeking:** abandoning a response aborts the MTProto iterator via
  `request.signal`.

### 2.2 Request pipeline (`src/app/api/stream/[token]/route.ts`)

1. **Auth** — PIN cookie check (if `APP_PIN` set) + per-IP rate limit
2. **Token** — HMAC-SHA256-verified payload `{kind, channel, messageId|url, size, exp}` (7-day expiry, constant-time compare)
3. **Resolve** — demo → remote URL; tg → fresh `client.getMessages` (file references stay valid; message cached 45 s)
4. **Plan** — `planRange()` parses `Range` (open, bounded, suffix, multi → first only), clamps to file size and chunk cap, returns 200/206/416 + headers
5. **Align** — Telegram offsets must be 4096-aligned; the start is aligned down and the end extended so the served range still covers the request (browsers re-derive position from `Content-Range`)
6. **Pipe** — `client.iterDownload({offset, limit, requestSize, signal})` → `ReadableStream` with byte cap + abort propagation
7. **Respond** — `206`/`200`/`416` with `Accept-Ranges`, `Content-Type`, `Content-Range`, `Content-Length`

Demo sources take a simpler path: the browser's `Range` header is forwarded to
the upstream CDN and the response relayed verbatim (status, headers, body) —
which exercises the same client-side playback machinery.

### 2.3 Why not HLS/DASH?

Remuxing/transcoding to HLS on the fly would require ffmpeg (impossible on
Vercel, heavy at home) and breaks the "direct streaming" requirement. MP4
supports byte-range natively, which is exactly what the `<video>` element
wants. Transcoding is listed as future work for incompatible codecs.

## 3. Telegram layer

- **Library: [teleproto](https://github.com/sanyok12345/teleproto)** (MIT) — a
  TypeScript-native, actively maintained fork of GramJS. Verified in this
  build: `TelegramClient`, `StringSession`, `getEntity`, `iterMessages`,
  `getMessages`, and crucially `iterDownload({offset, limit, requestSize, signal})`
  with byte-offset streaming and `AbortSignal` support.
  (GramJS `telegram@2.26.22` had no npm release since Feb 2025 — see research
  notes in `docs/TESTING.md`.)
- **Client caching:** one client per process on `globalThis`; warm
  invocations reuse the MTProto connection, cold starts reconnect from the
  `StringSession`.
- **Discovery** (`/api/sources`): for each configured channel,
  `iterMessages({search: title, filter: InputMessagesFilterVideo, limit: 60})`
  → parse filenames (`The.Matrix.1999.2160p.UHD.BluRay.x265...`) →
  score by title-token overlap + year match + resolution → top 12, each
  carrying a signed stream token. Non-matching files are dropped (threshold 0.6).
- **Authorization model:** Nebula only reads entities the logged-in account
  can already read. It never joins channels, never downloads through bot APIs
  (which cap at 20 MB), and cannot access content the operator isn't entitled to.

## 4. TMDB layer

- v3 REST with `api_key`, 1-hour `fetch` cache, 8 s timeout, typed mappers
  (pure functions, unit-tested with fixture payloads)
- Endpoints used: trending/movie/week, movie/{popular, top_rated, upcoming},
  movie/{id} (+similar), search/movie, discover/movie, genre/movie/list
- Images served straight from `image.tmdb.org` to the TV (no proxying, no
  `next/image` optimizer — keeps the server lean)

## 5. TV frontend

- **SpatialNav** (`src/components/tv/SpatialNav.tsx` + pure geometry in
  `src/lib/tv/geometry.ts`): every focusable is a real `<button
  data-focus-id>`; arrow keys pick the geometrically-best target (primary-axis
  distance + lateral penalty, overlap bonus for same-row cards). Pointer
  hover focuses (Magic Remote). Back (461/10009/Escape) → `history.back()`.
- **Routing = history entries**: the player lives at `/watch/[id]`, so the
  remote's Back naturally exits playback; overlays close first.
- **webOS quirks handled:** no reliance on CSS Grid (flexbox everywhere), no
  `:focus-visible` (explicit focus styles), system font stack (no webfont
  download), `playsInline`, CSS-based fullscreen with `requestFullscreen`
  best-effort.
- **Resume:** positions in `localStorage` every 5 s; home renders a
  Continue-Watching row client-side.

## 6. Deployment topologies

| | Self-host (Docker) | Vercel Hobby |
| --- | --- | --- |
| MTProto connection | persistent, warm | per-invocation, globalThis cache |
| Max response duration | unlimited | 300 s per function (Hobby plan, per vercel.com/docs/plans/hobby); anonymous unclaimed deploys cap at 60 s |
| Bandwidth | your LAN/VPS | 100 GB/month (4K-unfriendly) |
| Runtime settings (channels) | writable via UI | writable via UI when DATABASE_URL set (Neon/Supabase); else env-only |
| Verdict | **best for 4K / daily TV use** | fine for UI + demo + light streaming |

## 7. Key decisions & research (verified during this build)

- **teleproto over GramJS** — GramJS has had no npm release since 2025-02;
  teleproto is its actively-maintained fork (1.236.0, 2026-12-03) with the
  streaming API we need.
- **Vercel Hobby limits** (per https://vercel.com/docs/plans/hobby, checked
  Dec 2026): max function duration **300 s**; 100 GB/month fast data
  transfer (+10 GB fast origin transfer); ~360 GB-hrs provisioned memory;
  non-commercial use. Empirical note: *anonymous/unclaimed* deployments are
  rejected above 60 s maxDuration (actual deploy error) — claim the project
  first, then 300 s applies.
- **webOS facts** (checked against webostv.developer.lge.com): browser engine
  per webOS version (4.x→C53 … 25→C120), Back keycode 461, Magic Remote
  pointer = mouse, HEVC support on webOS 4+/UHD models, hosted web apps = thin
  redirect shell packaged with ares CLI, Dev Mode required for sideloading.
- **Reference repos** — `WebMovie` and `xmi-stream-bot` could not be located
  (likely renamed/private); `WebOS-Chromium` (native Chromium port for webOS,
  useful as an alternative runtime) and `starter-webos-tv-app` (community webOS
  app template with webOSTV.js and Dev-Mode workflow) were verified and
  informed the webOS packaging approach.
