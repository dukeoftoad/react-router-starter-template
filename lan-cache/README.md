# Nebula LAN Cache

A zero-dependency Node.js proxy that caches streamed films on a pendrive or
USB drive inside your home network, so replays, seeks and rewinds load at LAN
speed instead of re-downloading from Telegram — and fully cached films keep
playing when the internet drops.

```bash
ORIGIN="https://your-nebula.vercel.app" \
CACHE_DIR="/mnt/usb/nebula-cache" \
CACHE_MAX_GB=100 \
node server.js          # or: node server.js --origin https://… --cache-dir /mnt/usb
```

Then open the TV app → **Settings → LAN Cache (Pendrive)** →
`http://<this-machine-ip>:8080`.

- Endpoints: `/api/stream/{token}` (caching proxy), `/healthz` (JSON probe),
  `/` (human stats page).
- No secrets, no database, no npm install — one file, Node ≥ 18.
- Works on a Raspberry Pi / mini PC / laptop (pendrive attached) or an Android
  phone via Termux; a Jio ONT router's USB pendrive can serve as the cache
  drive (SMB-mounted on the proxy host) since the router itself cannot run
  software.

Full setup guide, Jio ONT specifics, Docker/Termux/systemd recipes and
troubleshooting: **[docs/LAN-CACHE.md](../docs/LAN-CACHE.md)**.

Why a TV-connected pendrive can't be used directly: webOS apps cannot access
USB storage (LG security policy) — the cache must run on a LAN device, which
is exactly what this proxy is.
