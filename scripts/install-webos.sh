#!/usr/bin/env bash
# ============================================================
# Build and directly install the Nebula IPK to an LG webOS TV
# connected on the same WiFi network by IP address.
#
# Usage:
#   ./scripts/install-webos.sh <https://your-nebula-host> <tv-ip> [passphrase] [device-name]
#
# Example:
#   ./scripts/install-webos.sh https://nebula.example.com 192.168.1.45 ABCD12
# ============================================================
set -euo pipefail

URL="${1:?Usage: install-webos.sh <https://your-nebula-host> <tv-ip> [passphrase] [device-name]}"
TV_IP="${2:?Usage: install-webos.sh <https://your-nebula-host> <tv-ip> [passphrase] [device-name]}"
PASSPHRASE="${3:-}"
DEVICE_NAME="${4:-lgtv}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

for cmd in ares-package ares-setup-device ares-install ares-launch; do
  command -v "$cmd" >/dev/null || {
    echo "$cmd not found. Install: npm i -g @webos-tools/cli" >&2
    exit 1
  }
done

echo "1/4 Packaging IPK for $URL ..."
"$ROOT/scripts/package-webos.sh" "$URL"

IPK_PATH="$(ls -t "$ROOT"/webos/build/*.ipk | head -1)"
if [ -z "$IPK_PATH" ]; then
  echo "No .ipk file produced in $ROOT/webos/build" >&2
  exit 1
fi

echo "2/4 Registering LG TV '$DEVICE_NAME' at $TV_IP (port 9922) ..."
INFO_JSON="{\"host\":\"$TV_IP\",\"port\":9922,\"username\":\"prisoner\"}"
if ares-setup-device -list | grep -q "^$DEVICE_NAME "; then
  ares-setup-device --modify "$DEVICE_NAME" --info "$INFO_JSON"
else
  ares-setup-device --add "$DEVICE_NAME" --info "$INFO_JSON"
fi

if [ -n "$PASSPHRASE" ]; then
  echo "    Fetching Developer Mode SSH key with passphrase ..."
  ares-novacom --device "$DEVICE_NAME" --getkey --passphrase "$PASSPHRASE" || true
fi

echo "3/4 Installing $IPK_PATH to $DEVICE_NAME ..."
ares-install --device "$DEVICE_NAME" "$IPK_PATH"

echo "4/4 Launching com.nebula.tv on $DEVICE_NAME ..."
ares-launch --device "$DEVICE_NAME" com.nebula.tv

echo "Done! Nebula TV is installed and running on $DEVICE_NAME ($TV_IP)."
