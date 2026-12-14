#!/usr/bin/env bash
# ============================================================
# Build the self-contained Nebula webOS TV IPK for LG TVs.
#
# Bundles public/tv/* directly inside the IPK so TV UI updates
# install straight to the TV without needing a Vercel redeploy.
#
#   ./scripts/package-webos.sh https://your-nebula-host.example
#   ./scripts/package-webos.sh http://192.168.29.100:3000
#
# Uses LG's ares-package when installed; otherwise falls back to
# scripts/ipk-pack.sh, which needs no webOS SDK at all.
# ============================================================
set -euo pipefail

URL="${1:?Usage: package-webos.sh <https://your-nebula-host>}"
URL="${URL%/}"

case "$URL" in
  https://* | http://localhost* | http://127.* | http://192.168.* | http://10.* | http://172.*) ;;
  *) echo "Use your public HTTPS Nebula URL or a local LAN http:// URL." >&2; exit 1 ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/webos/build"
APP="$OUT/nebula-hosted-app"

APP_ID="$(sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/webos/hosted-app/appinfo.json" | head -1)"
APP_VER="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/webos/hosted-app/appinfo.json" | head -1)"
[ -n "$APP_ID" ] && [ -n "$APP_VER" ] || { echo "cannot read id/version from appinfo.json" >&2; exit 1; }

rm -rf "$OUT"; mkdir -p "$APP"
cp "$ROOT/webos/hosted-app/appinfo.json" "$APP/"
cp "$ROOT/public/tv/app.css" "$APP/app.css"
cp "$ROOT/public/tv/app.js" "$APP/app.js"
sed \
  -e "s|__NEBULA_URL__|$URL|g" \
  -e 's|href="/tv/app.css"|href="app.css"|g' \
  -e 's|src="/tv/app.js"|src="app.js"|g' \
  "$ROOT/public/tv/index.html" > "$APP/index.html"
cp "$ROOT/public/webos/icons/icon-80.png" "$APP/icon.png"
cp "$ROOT/public/webos/icons/large-icon-130.png" "$APP/largeIcon.png"

echo "Packaging self-contained Nebula TV IPK (default API: $URL)"
if command -v ares-package >/dev/null 2>&1; then
  (cd "$OUT" && ares-package "nebula-hosted-app")
else
  echo "ares-package not found — using the built-in SDK-free packager"
  # bash, not direct exec: the file mode is not preserved by GitHub API
  # commits or zip downloads, so relying on the exec bit breaks the fallback
  bash "$ROOT/scripts/ipk-pack.sh" "$APP" "$OUT/${APP_ID}_${APP_VER}_all.ipk" "$APP_ID" "$APP_VER"
fi
echo
echo "Done. IPK is in $OUT. Install with:"
echo "  ares-install --device <device> $(ls "$OUT"/*.ipk | head -1)"
echo "  ares-launch --device <device> com.nebula.tv"
