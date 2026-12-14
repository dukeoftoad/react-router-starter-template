# LAN Cache — pendrive-backed streaming cache for your home network

Nebula normally streams every byte from Telegram (or a demo CDN) each time you
watch something. The **LAN cache proxy** (`lan-cache/server.js`) is a small
helper that sits on a machine inside your home network and keeps a block cache
of the films you watch on a pendrive or hard drive. Playback then works like
this:

```
                         first watch (cache cold)
LG webOS TV ──LAN──▶ LAN cache proxy ──internet──▶ Nebula server ──MTProto──▶ Telegram
     ▲                    │
     │   writes blocks    ▼
     └────────────── pendrive / USB drive (CACHE_DIR)

                         every later watch (cache warm)
LG webOS TV ────────▶ LAN cache proxy ────▶ pendrive  (no internet needed)
                       50–110 MB/s over LAN
```

What you gain:

- **Instant seek, rewind and rewatch** — blocks already on the drive are served
  at LAN speed instead of Telegram's per-connection throughput.
- **Less Telegram traffic** — every cached byte is fetched from Telegram once,
  not once per viewing session. This matters because Telegram throttles
  long-running downloads and your deployment's transfer quota.
- **Offline rewatch** — films that are fully cached keep playing even when the
  broadband is down (the app's JSON APIs still need the server, which can be
  the LAN-cache host itself running Nebula in Docker).
- **Multiple TVs/devices share one cache** — anything watched on any device
  fills the same drive.

## Reality check first (why the workaround looks like this)

| Idea | Verdict |
| --- | --- |
| App saves video to a pendrive plugged into the **TV** | ❌ Not possible. LG's official developer position: *“For security reasons, apps cannot access USB.”* Browser/web apps on webOS cannot read or write USB storage, and there is no file-system API for them. A TV pendrive is only usable by the TV's built-in Media Player. |
| Using the **TV's browser cache** to keep video | ❌ webOS browsers cap localStorage at a few MB, IndexedDB is evictable and small, and `Cache-Control: no-store` video responses are never written to disk anyway. |
| Running the cache **on the Jio ONT router itself** | ❌ The ONT runs closed firmware — it shares a pendrive over the network (SMB via JioHome/JioPhotos; FTP was removed from most current builds) but cannot run custom software. |
| **Jio ONT pendrive as the cache DRIVE** | ✅ Works — mount the ONT's USB share on the machine that runs the proxy and point `CACHE_DIR` at the mount. The router contributes the storage; the proxy host contributes the compute. |
| **Pendrive attached to the proxy host** (Pi/PC/laptop) | ✅ Recommended — simplest and fastest (USB 3.0 or SATA beats a router's 100 Mbit USB 2.0 port). |

So: the TV pendrive can't be a cache, but the router's pendrive can be the
storage, and any cheap always-on device can be the brain.

## What you need

- One always-on machine on the same LAN as the TV: a Raspberry Pi, a mini PC,
  an old laptop, a desktop that is usually on, or an Android phone (Termux).
  It needs Node.js ≥ 18 and about 150 MB of RAM.
- A pendrive/SSD/HDD for the cache — attached to that machine **or** shared by
  the Jio ONT's USB port.
- Your Nebula server URL (Vercel deployment, ZCode site, or the Docker host).

The proxy is a single zero-dependency Node file (`lan-cache/server.js`) — no
npm install, no database, no secrets. Cache blocks are plain video data; the
drive can be read/moved by any PC.

## Setup A — Raspberry Pi / PC / laptop with a pendrive (recommended)

1. Attach the pendrive to the machine and find its mount point
   (`lsblk` on Linux, a drive letter on Windows, `/Volumes/…` on macOS).
2. Copy `lan-cache/` from the repo onto the machine (or `git clone` the repo).
3. Start it:

   ```bash
   ORIGIN="https://your-nebula.vercel.app" \
   CACHE_DIR="/mnt/usb/nebula-cache" \
   CACHE_MAX_GB=100 \
   node server.js
   ```

   Flags work too: `node server.js --origin https://… --cache-dir /mnt/usb --max-gb 100`.
4. Check it is alive: open `http://<machine-ip>:8080/` — a stats page shows the
   cache contents, and `/healthz` returns JSON.
5. Keep it running after reboot (Linux systemd):

   ```ini
   # /etc/systemd/system/nebula-lan-cache.service
   [Unit]
   Description=Nebula LAN cache
   After=network-online.target

   [Service]
   ExecStart=/usr/bin/node /opt/nebula/lan-cache/server.js
   Environment=ORIGIN=https://your-nebula.vercel.app
   Environment=CACHE_DIR=/mnt/usb/nebula-cache
   Environment=CACHE_MAX_GB=100
   Restart=always
   User=pi

   [Install]
   WantedBy=multi-user.target
   ```

   `sudo systemctl enable --now nebula-lan-cache`.
6. On the TV: open **Nebula → Settings → LAN Cache (Pendrive)** and enter
   `http://<machine-ip>:8080`. The status pill switches to *Connected —
   caching*. On phones/desktops the same field exists in the web app's
   Settings page (stored per device).

### Give the proxy a fixed IP

Reserve the proxy host's DHCP lease in the Jio ONT's admin UI
(`http://192.168.1.1` → LAN/DHCP → static binding), or set a static IP. The TV
setting stores one URL; a changing IP would silently disable the cache.

## Setup B — use the Jio ONT's USB pendrive as the cache drive

The ONT cannot run the proxy, so pair it with Setup A's machine and just move
the storage onto the router:

1. Plug the pendrive into the ONT's USB port.
2. Enable USB sharing: JioHome app (or the ONT admin pages) → USB/Storage →
   enable SMB/file sharing. Note the ONT's IP (usually `192.168.1.1`).
3. Mount the share on the proxy host **with write access**:

   ```bash
   # Linux (install cifs-utils first). Guest access is common on Jio ONTs;
   # some builds require jio/jio — check the JioHome app for credentials.
   sudo mkdir -p /mnt/ont-usb
   sudo mount -t cifs //192.168.1.1/usb1 /mnt/ont-usb -o guest,uid=$(id -u),vers=2.0,iocharset=utf8
   ```

   Windows: Map network drive `\\192.168.1.1\usb1` → assign a letter, then run
   the proxy with `--cache-dir Z:\nebula-cache` (or set `CACHE_DIR`).
4. Point the proxy at the mount: `CACHE_DIR=/mnt/ont-usb/nebula-cache node server.js`.
5. Make the mount persistent (Linux `/etc/fstab`, add `,nofail` so boot never
   hangs when the router is off).

Expect roughly **8–12 MB/s** through a router's USB 2.0 + SMB path — enough
for 1080p and comfortable 4K once the film is cached (first play still pulls
from Telegram). A directly-attached USB 3.0 drive (Setup A) does 40–110 MB/s
and is the better 4K-first-choice.

## Setup C — Docker (alongside the Nebula container)

From the repo root, the compose file ships an optional profile so the cache
service only starts when asked for:

```bash
CACHE_DIR=./cache ORIGIN=https://your-nebula.vercel.app docker compose --profile cache up -d lan-cache
```

Mount whatever folder you want behind `-v`; in `docker-compose.yml` the
`lan-cache` service defaults to `./cache:/cache`.

## Setup D — Android phone as the cache host (Termux)

An old phone lying in a drawer works fine:

```bash
pkg install nodejs
git clone https://github.com/dukeoftoad/nebula   # or copy lan-cache/ over
cd nebula/lan-cache
ORIGIN=https://your-nebula.vercel.app CACHE_DIR=/storage/XXXX-XXXX/nebula-cache node server.js
```

(Enable Termux storage permission first: `termux-setup-storage`.) Keep the
phone on WiFi and plugged in; disable battery optimisation for Termux.

## How it behaves

- **Cache key = file identity, not token.** Nebula re-mints signed stream
  tokens on every play (they carry a fresh 7-day expiry). The proxy decodes the
  token payload (it is signed, not encrypted) and keys blocks on
  `tg:channel:message` or the demo URL hash — so yesterday's cache serves
  today's token.
- **Range-correct.** Requests with `Range` get `206` + `Content-Range`;
  out-of-bounds gets `416` + `bytes */total`; suffix ranges (`bytes=-N`) work;
  no-`Range` requests get the full `200` body. Same contract the app already
  relies on, byte-exact (covered by `tests/lancache.test.ts`).
- **MKV spliced seeks are understood.** The TV client's MKV seek URLs
  (`?hdrEnd=N&fromByte=M`) describe a *virtual* file (header + jump). The proxy
  maps virtual bytes back to real file offsets, so a seek lands on blocks that
  are usually cached already.
- **Probe requests pass through** (`?probe=1` JSON is tiny; it always goes to
  the origin and is never cached).
- **Aborts are safe.** If the TV stops playback mid-block, origin fetches are
  aborted and partially written blocks stay valid prefixes — a later request
  continues from where they end (no zero holes, verified by tests).
- **Eviction.** When the store exceeds `CACHE_MAX_GB` (default 100), the
  least-recently-used films are deleted whole until it fits.
- **Fallback.** The app probes `/healthz` (3 s timeout). If the proxy is
  unreachable, playback silently streams from the Nebula server as before —
  the setting never blocks watching.

## Verify it works

1. Stats page `http://<proxy-ip>:8080/` — after watching a film, it lists the
   title with cached MB and a progress percentage.
2. Rewatch speed: start the same film again; the seek bar should fill
   noticeably faster, and `bytesServed` on the stats page climbs without
   `bytesFetched` moving much.
3. Offline test: unplug the WAN from the router (or turn off mobile data path)
   and play a fully cached film — playback continues.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Settings pill says *Configured — not reachable* | Wrong IP/port, proxy not running, or the host firewall blocks 8080 (`sudo ufw allow 8080/tcp`). `curl http://<ip>:8080/healthz` from another LAN device to confirm. |
| Cache misses on every request (`cacheDir` empty) | `CACHE_DIR` points somewhere unwritable (check the drive is mounted, not just listed in `/etc/fstab`), or the ONT SMB share is read-only — re-mount with `uid=` of the proxy user. |
| Rewatch not faster | The proxy may be falling back (look for the *direct fallback* pill), or `ORIGIN` points at a different server than the TV app does — they must be the same deployment for tokens to resolve. |
| 4K stutter with the ONT-hosted drive | The router's USB 2.0/SMB path tops out around 10 MB/s — move the drive to the proxy host (USB 3.0). |
| Proxy host sleeps | Disable sleep/suspend for the host (a cache that is off is just a fallback). |

## Notes on privacy and limits

- The proxy stores **no credentials** — it forwards whatever token the app
  sends it and never verifies/holds the HMAC secret.
- Cached blocks are unencrypted video on the drive. Anyone with the pendrive
  can watch the films in it; treat the drive accordingly.
- One cache entry per film, deduplicated across devices; concurrent viewers of
  the same film share one origin fetch per block span.
- Requests are proxied only to the configured `ORIGIN`'s `/api/stream/` path —
  the proxy is not an open relay.
