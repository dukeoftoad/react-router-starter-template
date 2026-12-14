#!/usr/bin/env bash
# ============================================================
# Minimal webOS IPK packager — no LG SDK required.
#
# Replicates the output of `ares-package` (webOS-Package-Format-Version 2):
# an ar archive holding debian-binary + control.tar.gz + data.tar.gz, with
# the app installed under /usr/palm/applications/<appid>/ and a package
# descriptor under /usr/palm/packages/<appid>/packageinfo.json.
#
#   ./scripts/ipk-pack.sh <app-dir> <output.ipk> <appid> <version>
#
# Only needs bash, tar, gzip, find, du and ar (all present on stock Linux,
# Codespaces and GitHub Actions runners).
# ============================================================
set -euo pipefail

APP_DIR="${1:?Usage: ipk-pack.sh <app-dir> <output.ipk> <appid> <version>}"
OUT_IPK_IN="${2:?Usage: ipk-pack.sh <app-dir> <output.ipk> <appid> <version>}"
APP_ID="${3:?Usage: ipk-pack.sh <app-dir> <output.ipk> <appid> <version>}"
APP_VER="${4:?Usage: ipk-pack.sh <app-dir> <output.ipk> <appid> <version>}"

command -v ar >/dev/null || { echo "ar not found (install binutils)" >&2; exit 1; }
[ -f "$APP_DIR/appinfo.json" ] || { echo "no appinfo.json in $APP_DIR" >&2; exit 1; }

mkdir -p "$(dirname "$OUT_IPK_IN")"
OUT_IPK="$(cd "$(dirname "$OUT_IPK_IN")" && pwd)/$(basename "$OUT_IPK_IN")"
rm -f "$OUT_IPK"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

DATA="$WORK/data"
mkdir -p "$DATA/usr/palm/applications" "$DATA/usr/palm/packages"

# 1. Application payload
cp -r "$APP_DIR" "$DATA/usr/palm/applications/$APP_ID"
find "$DATA/usr/palm/applications/$APP_ID" -type d -exec chmod 755 {} +
find "$DATA/usr/palm/applications/$APP_ID" -type f -exec chmod 644 {} +

# 2. Package descriptor (same shape ares-package writes)
mkdir -p "$DATA/usr/palm/packages/$APP_ID"
printf '{\n  "id": "%s",\n  "version": "%s",\n  "app": "%s"\n}\n' \
  "$APP_ID" "$APP_VER" "$APP_ID" \
  > "$DATA/usr/palm/packages/$APP_ID/packageinfo.json"

# 3. Installed-Size: apparent bytes of the whole payload tree
INSTALLED_SIZE="$(du -sb "$DATA" | awk '{print $1}')"

# 4. Control file (mirrors ares-package field-for-field)
mkdir -p "$WORK/control-base/DEBIAN"
cat > "$WORK/control-base/DEBIAN/control" <<EOF
Package: $APP_ID
Version: $APP_VER
Section: misc
Priority: optional
Architecture: all
Installed-Size: $INSTALLED_SIZE
Maintainer: N/A <nobody@example.com>
Description: This is a webOS application.
webOS-Package-Format-Version: 2
webOS-Packager-Version: x.y.x
EOF

# 5. Member archives — deterministic order: parents before children,
#    entry paths stored without the ./ prefix (same as ares-package).
#    --no-recursion keeps every find() entry as-is (dirs stay plain dir
#    entries) instead of expanding each directory subtree repeatedly.
mkdir "$WORK/pkg"
(cd "$DATA" && find . -mindepth 1 | sed 's|^\./||' | LC_ALL=C sort | tar czf "$WORK/pkg/data.tar.gz" --no-recursion --owner=0 --group=0 --numeric-owner -T -)
(cd "$WORK/control-base" && find . -mindepth 1 | sed 's|^\./||' | LC_ALL=C sort | tar czf "$WORK/pkg/control.tar.gz" --no-recursion --owner=0 --group=0 --numeric-owner -T -)
printf '2.0\n' > "$WORK/pkg/debian-binary"

# 6. Assemble the ar archive
(cd "$WORK/pkg" && ar r "$OUT_IPK" debian-binary control.tar.gz data.tar.gz)

# 7. Self-check: every payload file present inside the archive
#    (read the listing once — repeated ar|tar pipelines are racy under pipefail)
LISTING="$(ar p "$OUT_IPK" data.tar.gz | tar tz)" || exit 1
MISSING=0
while IFS= read -r f; do
  rel="${f#"$DATA"/}"
  grep -Fxq "$rel" <<<"$LISTING" || { echo "missing in data.tar.gz: $rel" >&2; MISSING=1; }
done < <(find "$DATA" -type f)
[ "$MISSING" -eq 0 ] || exit 1

echo "Packed $OUT_IPK ($(du -h "$OUT_IPK" | awk '{print $1}') on disk, Installed-Size: $INSTALLED_SIZE)"
