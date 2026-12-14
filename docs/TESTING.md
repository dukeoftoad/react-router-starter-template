# Testing report

Generated during the autonomous build (2026-12-09). Categories follow the
project requirement: **tested** (evidence below), **partially tested** (logic
verified, live path not), **unverified** (needs real credentials/hardware).

## 1. Automated test suite — `npm run test:run`

**61 tests, 7 files, all passing** (vitest, Node environment):

| File | Covers | Status |
| --- | --- | --- |
| `tests/range.test.ts` (15) | Range planning: 200/206/416 selection, open/bounded/suffix/multi ranges, chunk capping, clamping, malformed headers, 4096 alignment | ✅ |
| `tests/tokens.test.ts` (7) | HMAC token round-trip, URL-safety, tamper rejection, wrong signature, expiry, APP_SECRET binding | ✅ |
| `tests/pipe.test.ts` (6) | Backpressure pipe: full pass-through, byte cap (incl. partial final chunk), abort → iterator cancel, error propagation, empty iterator | ✅ |
| `tests/normalize.test.ts` (11) | Release-filename parsing (dotted/bracketed/4K tags), quality/codec/year extraction, title scoring incl. stemming, year bonus | ✅ |
| `tests/geometry.test.ts` (10) | Spatial navigation: row movement, row-edge stops, row-over-column preference, grid navigation, nearest-element fallback | ✅ |
| `tests/catalog.test.ts` (9) | TMDB mappers (real payload shapes, null handling) + demo catalog integrity (unique ids, https URLs, local images, genre/search/detail) | ✅ |
| `tests/auth.test.ts` (4) | PIN check (correct/wrong/length), cookie derivation stability | ✅ |

## 2. Live smoke tests (running dev server, demo mode)

Executed with `curl` against `http://localhost:3000`; evidence in build logs:

| Check | Result |
| --- | --- |
| `GET /` home page renders hero + rows + posters | ✅ 200, all 10 demo images referenced |
| `GET /movie/900001`, `/search`, `/genre/16`, `/settings`, `/watch/…` | ✅ 200 with correct content |
| `GET /api/health` | ✅ correct mode/status JSON |
| `GET /api/search?q=bunny` / `GET /api/catalog/genre/16` | ✅ correct filtered results |
| `GET /api/sources?movieId=900001` | ✅ returns signed demo sources |
| `GET /api/stream/{token}` full | ✅ 200, 10,484,984 bytes, `video/mp4`, `accept-ranges` |
| `GET` + `Range: bytes=100-1123` | ✅ 206, `Content-Range: bytes 100-1123/10484984`, 1024 bytes |
| `GET` + `Range: bytes=5242880-` | ✅ 206, 5,242,104 bytes |
| `GET` + `Range: bytes=999999999-` | ✅ 416, `Content-Range: bytes */10484984` |
| `GET` + `Range: bytes=-500` | ✅ 206 suffix range |
| `HEAD /api/stream/{token}` | ✅ 200 with headers |
| **Byte integrity** | ✅ partial responses byte-identical to the full download (asserted with Python) |
| Bad token | ✅ 403 |
| `npm run typecheck` (tsc --noEmit) | ✅ clean |

## 3. Partially tested (unit-verified, live path needs credentials)

- **Telegram MTProto streaming** — `iterDownload({offset, limit, requestSize,
  signal})` API surface verified against teleproto 1.236.0 type definitions
  and runtime; request planning, alignment, capping and abort are unit-tested;
  the actual MTProto transfer requires `TELEGRAM_SESSION` (refused to run
  without credentials by design). First run with real credentials: watch
  `/api/sources` note fields and the TV error overlay.
- **Channel discovery** — `iterMessages` filter/params verified from the
  library's types; scoring/matching fully unit-tested; live channel search
  needs a configured account.
- **Vercel deployment** — deployed from this sandbox as a temporary
  (anonymous) production deployment and verified live (home page, health,
  movie API). The anonymous tier rejected `maxDuration > 60` (actual deploy
  error), so that build runs at 60 s; the repo keeps 300 s per the Hobby
  plan docs (vercel.com/docs/plans/hobby) for claimed deployments.
- **webOS hosted-app packaging** — `appinfo.json`/redirect shell follow LG's
  documented format; `ares-package` not executed here (no TV).

## 4. Unverified (requires physical TV / real credentials)

- D-pad focus feel and scroll behavior on actual LG hardware
- Back key (461) behavior inside the stock webOS browser (documented by LG;
  handled via history + explicit keycode)
- 4K HEVC decode on UHD models, HDR behavior
- Magic Remote on-screen keyboard invocation on the search field
- Sustained 4K throughput (Telegram DC ↔ server ↔ TV)

## 5. Research verification log

Claims checked against primary sources during this build:

- **Vercel Hobby**: 300 s max function duration per vercel.com/docs/plans/hobby
  (checked 2026-12-10); anonymous/unclaimed deployments are rejected above
  60 s (actual deploy error from this build). 100 GB/month fast transfer
  (+10 GB fast origin), ~360 GB-hrs provisioned memory, non-commercial —
  vercel.com/docs/plans/hobby, vercel.com/changelog (Jun 2025 Fluid update),
  re-checked 2026-12-09.
- **webOS**: engine per version (webOS 4.x→Chromium 53, 22→87, 24→108,
  25→120), Back=461, media keys, HEVC/AV support tables, hosted web apps,
  Dev Mode — webostv.developer.lge.com.
- **teleproto**: maintained GramJS fork, `iterDownload` with byte offset +
  AbortSignal — verified from npm 1.236.0 package + GitHub repo.
- **Reference repos**: `WebMovie` and `xmi-stream-bot` NOT FOUND on
  GitHub/GitLab (reported honestly, not invented); `WebOS-Chromium`
  (sarahahzub/WebOS-Chromium, BSD-3) and `starter-webos-tv-app`
  (brandon-irving, MIT) verified and their approaches folded into
  docs/WEBOS.md.

## 6. How to re-run everything

```bash
npm run test:run      # 61 unit/integration tests
npm run typecheck     # tsc --noEmit
npm run lint          # eslint
npm run build         # production build
# streaming smoke (demo mode):
npm run dev &
curl -s localhost:3000/api/sources?movieId=900001 | jq -r '.sources[0].token' \
  | xargs -I{} curl -s -D - -o /dev/null -H "Range: bytes=100-1123" localhost:3000/api/stream/{}
```
