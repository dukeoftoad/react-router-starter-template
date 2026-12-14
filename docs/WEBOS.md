# Nebula on LG webOS

Nebula has a dedicated **TV interface** at `/tv/`. It is separate from the
Next.js desktop/mobile frontend and is written for older webOS browser engines,
including Chromium 53 on webOS TV 4.x. The TV client uses the existing Vercel
API for catalog, search, Telegram source discovery, PIN authentication and
range-based playback.

The recommended way to use Nebula on your LG TV is to install the webOS app
package (`.ipk`). The installed app launches the dedicated TV interface
directly, rather than opening the full desktop/mobile site.

## 1. Deploy the Nebula backend

Deploy the repository to Vercel and make sure the existing Telegram and
catalog environment variables are configured. The TV client uses the same
deployment origin for its API calls; no additional backend service is needed.

You can preview the TV interface from any modern browser at:

`https://YOUR-NEBULA-DOMAIN/tv/`

## 2. Build the installable webOS app

The packaging script creates an IPK whose launch screen forwards to the
dedicated `/tv/` interface on your deployment.

```bash
npm i -g @webos-tools/cli   # optional — only needed for ares-package
./scripts/package-webos.sh https://YOUR-NEBULA-DOMAIN
```

The script uses LG's `ares-package` when installed. **Without the SDK it
falls back to the built-in SDK-free packager** (`scripts/ipk-pack.sh`),
which needs only bash, tar, gzip, find and `ar` (binutils) — so the IPK
builds on stock Linux, Codespaces and GitHub Actions runners with no
webOS tooling at all.

The package is written to `webos/build/*.ipk`. Use your deployment's root
URL, without adding `/tv`; the script adds that path automatically.

**Codespaces / GitHub Actions:** open the repository's Actions tab, choose
**Package LG webOS app**, select **Run workflow**, and enter your public
Vercel deployment root URL. Download the resulting `nebula-webos-ipk` artifact
from the completed run. This avoids needing a local Node.js installation
just to build the IPK.

## 3. Install on the LG TV

1. Open the LG Content Store and install **Developer Mode**.
2. Sign in with an LG Developer account and enable Developer Mode.
3. From a machine on the same home network, register the TV with
   `ares-setup-device` (the TV's Developer Mode app shows its IP address
   and passphrase).
4. Install and launch Nebula:

```bash
ares-install --device <device-name> webos/build/*.ipk
ares-launch --device <device-name> com.nebula.tv
```

Developer Mode is intended for development and can expire; follow the TV's
Developer Mode app prompts to renew it. Public distribution through LG's
Seller Lounge requires LG review.

## 4. TV interface and remote controls

- Home and Search are designed for the Magic Remote and D-pad.
- Movie details show metadata and available Telegram files.
- The player has seek, play/pause, playback speed, audio/subtitle controls
  when the browser exposes those tracks, source switching and resume.
- Press the TV Back key to close a selector, return to movie details, or exit
  the player.
- The page is tuned for a 10-foot viewing distance and a 1280×720 baseline,
  and scales up for 1080p/4K displays.

## 4a. Your API keys on the TV (Settings)

The TV app ships the same bring-your-own-key entry the website offers. Open
**Settings** in the top bar and use the **Your API Keys (Optional)** card:

- **TMDB API key** — free key from themoviedb.org → Settings → API. Replaces
  the demo catalog with the real TMDB catalog.
- **Telegram API ID / API hash / session string** — from my.telegram.org and
  `npm run session` (run on a PC). Completing all three unlocks streaming
  from your own Telegram channels.
- **Telegram channels** — comma-separated list, e.g. `@movies, @series`.
- **Telegram search bot** — optional bot username used for search.
- **Save Keys** persists them on the TV only (`localStorage`); the server
  never stores them. **Clear Saved Keys** removes them. **Test Keys &
  Connection** probes the server and the upstream TMDB / Telegram /
  database connections and shows per-service results.

Pressing Enter (OK) inside any key field saves as well. Status pills under
the card title show what is currently saved, and a status line reports what
the backend sees (demo vs live catalog, which keys are active).

Delivery to the backend mirrors the website: the `x-nebula-config` header on
XHR calls, the `nb_ucfg` cookie when hosted on http(s), and — inside the
installed IPK, where cookies cannot be set — a `cfg` parameter appended to
`/api/stream` and `/api/tracks` URLs only (see docs/API.md, "User-supplied
API keys").

To avoid typing keys on the TV entirely, point the **Backend Server URL**
card at a Cloudflare Workers gateway that holds the keys server-side
(see `cloudflare-worker/README.md`). When the gateway supplies the keys,
this card can be left empty.

The web app can also be previewed in the TV browser at `/tv/`, but the
installed IPK is the intended daily-use entry point.

## Compatibility notes

LG documents Chromium 53 for webOS TV 4.x. Next.js 16's supported browser
baseline is Chrome 111+, so the normal desktop/mobile frontend is not the
right runtime for this TV. The dedicated TV page avoids the Next.js client
runtime and uses an ES5-compatible JavaScript client, conservative CSS and
XMLHttpRequest calls to the existing server APIs.

Official platform references:
- [LG webOS web engine and API compatibility](https://webostv.developer.lge.com/develop/specifications/web-api-and-web-engine)
- [Build your first webOS TV app](https://webostv.developer.lge.com/develop/getting-started/build-your-first-web-app)
- [LG developer workflow and device testing](https://webostv.developer.lge.com/develop/getting-started/developer-workflow)

## Interrupted playback and Telegram recovery

Nebula treats a Telegram byte stream that ends before the requested HTTP range
is complete as a failed transfer, not as a successfully completed video. The
player also checks that playback reached the reported end of the media before
showing the Finished state. On interruption it preserves the current position
and offers **Retry playback** or **Choose another source**.

The Telegram client verifies cached connection state before reuse, reconnects
stale clients, and enables teleproto's automatic reconnect and media download
retries on Vercel as well as self-hosted deployments. The TV source picker
offers a retry for interrupted Telegram searches and bot file selections. A
server request that exceeds the TV client's 55-second request timeout is
reported as recoverable instead of leaving the remote stuck on a spinner.

## Switching embedded audio tracks

Nebula's player has an **Audio** control when the current video exposes more
than one embedded audio track. Choose a track such as English, Telugu, or
Hindi while the movie is playing; Nebula switches the track in the same file,
keeps the playback position, and does not request another Telegram source.

The player uses the standard `HTMLVideoElement.audioTracks` interface and
enables only the selected track. LG's webOS developer community confirms this
interface on webOS TV 3.0 and later:
https://forum.webostv.developer.lge.com/t/video-multi-audio/24156

**Compatibility notes:**
- The selector appears only when the TV browser reports at least two audio
  tracks. If it is absent, the browser may not expose the file's track list.
- Track switching depends on the media container, codecs, and audio-track
  metadata. A file containing multiple tracks is not enough if the TV cannot
  decode its audio formats.
- Test with the actual LG TV and a known multi-audio file. Emulator behavior
  is not a substitute for device testing.

## Video codecs on webOS (important for 4K)

From LG's official AV specifications (webostv.developer.lge.com):

| Codec / container | Support |
| --- | --- |
| MP4 + H.264 + AAC | ✅ all models/versions — **the safe default** (FHD up to L4.2/40 Mbps; 4K@30 on UHD models) |
| HEVC (H.265) | ✅ webOS 4+ models; **4K@60 on UHD models** (Main/Main10) |
| VP9 / AV1 | newer UHD models (8K: AV1/HEVC) |
| MKV container | ❌ not supported in the browser `<video>` element |
| WebM | unverified — prefer MP4 |
| HDR | not verified in browser playback — assume SDR |

Practical guidance:

- **4K playback**: use MP4 with H.264 (4K@30) or HEVC (4K@60, UHD models).
  The player shows a clear error overlay when a codec/container is not
  supported.
- Telegram 4K uploads are often HEVC in **MKV** — those will not play
  in-browser. Pick an MP4 source when available (the source picker shows
  the codec).
- Use the built-in **Jellyfish Bitrate Test** (Demo Mode) to sanity-check
  your TV's decode + network throughput before streaming real 4K.

## Fullscreen behavior

LG's official guidance is CSS-based fullscreen (fixed-position video at
100% viewport). Nebula does exactly that for the player route, plus a
best-effort `requestFullscreen()` (with webkit fallback) when playback
starts on engines that support it (webOS 22+).

## Alternative runtime: WebOS-Chromium

The community [WebOS-Chromium](https://github.com/sarahahzub/WebOS-Chromium)
project ports a modern desktop Chromium (Chromium 151, GPU rendering,
NDL hardware video up to 1080p60) to webOS 4.4+ TVs as a Dev-Mode IPK /
Homebrew Channel app. It's a heavier alternative if your TV's built-in
browser is too old for something you need — not required for Nebula.

## Troubleshooting on the TV

| Symptom | Fix |
| --- | --- |
| Remote Back does nothing on a page | Back maps to browser history; from the home entry there's nothing to go back to (by design) |
| On-screen keyboard doesn't appear | Click the search field with the Magic Remote pointer; focus + click triggers it |
| Video plays but no audio | AAC in MP4 is the safe combo; DTS/TrueHD tracks often unsupported in-browser |
| 4K stutter | See "Watching 4K" in the README — network throughput or codec level |
| App icon gone after TV reboot | Dev Mode session expired — re-enable in the Developer Mode app |
