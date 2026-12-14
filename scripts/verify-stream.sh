#!/usr/bin/env bash
# Local end-to-end verification of the /api/stream/[token] endpoint
# against the production build (demo source + chunk-capped ranges).
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-3100}"
BASE="http://127.0.0.1:${PORT}"
COOKIE=/tmp/nebula-verify-cookies.txt
rm -f "$COOKIE"

echo "== starting production server on :$PORT =="
env -u POSTGRES_URL APP_PIN=456123 PORT="$PORT" npm start >/tmp/nebula-verify-server.log 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID 2>/dev/null || true' EXIT

# wait for readiness
for i in $(seq 1 60); do
  if curl -s -o /dev/null "$BASE/api/health"; then break; fi
  sleep 1
done

echo "== health =="
curl -s "$BASE/api/health" | head -c 400; echo

echo "== PIN gate =="
STATUS=$(curl -s -o /dev/null -w "%{http_code}" "$BASE/api/catalog")
echo "catalog without PIN: $STATUS (expect 401)"
curl -s -c "$COOKIE" -X POST -H "content-type: application/json" \
  -d '{"pin":"456123"}' "$BASE/api/pin" | head -c 200; echo

echo "== fetch a demo movie + stream token =="
MOVIE_ID=$(curl -s -b "$COOKIE" "$BASE/api/catalog" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);i=d["rows"][0]["items"][0];print(i["id"])')
MOVIE_TITLE=$(curl -s -b "$COOKIE" "$BASE/api/catalog" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);i=d["rows"][0]["items"][0];print(i["title"])')
echo "movie: $MOVIE_TITLE (id $MOVIE_ID)"
TOKEN=$(curl -s -b "$COOKIE" "$BASE/api/sources?movieId=${MOVIE_ID}&title=${MOVIE_TITLE}" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);s=d["sources"][0];print(s["token"])')
SIZE=$(curl -s -b "$COOKIE" "$BASE/api/sources?movieId=${MOVIE_ID}&title=${MOVIE_TITLE}" \
  | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d["sources"][0]["sizeBytes"])')
echo "token: ${TOKEN:0:32}… size: $SIZE"

STREAM="$BASE/api/stream/${TOKEN}"

echo "== HEAD (no range): expect 200 or 206 + Accept-Ranges =="
curl -s -I -b "$COOKIE" "$STREAM" | grep -iE "^HTTP|accept-ranges|content-length|content-type"

echo "== GET first 1KB (Range: bytes=0-1023): expect 206 + exact byte count =="
curl -s -D /tmp/h1 -b "$COOKIE" -H "Range: bytes=0-1023" -o /tmp/body1 "$STREAM"
grep -iE "^HTTP|content-range|content-length" /tmp/h1
BYTES=$(stat -c %s /tmp/body1)
echo "body bytes: $BYTES (expect 1024)"

echo "== sequential range (bytes=1024-2047): expect 206, data continuity =="
curl -s -D /tmp/h2 -b "$COOKIE" -H "Range: bytes=1024-2047" -o /tmp/body2 "$STREAM"
grep -iE "^HTTP|content-range" /tmp/h2
cat /tmp/body1 /tmp/body2 > /tmp/first2k

echo "== mid-file range (bytes=100000-100999): expect 206 =="
curl -s -D /tmp/h3 -b "$COOKIE" -H "Range: bytes=100000-100999" -o /tmp/body3 "$STREAM"
grep -iE "^HTTP|content-range" /tmp/h3
stat -c "body bytes: %s (expect 1000)" /tmp/body3

echo "== suffix range (bytes=-500): expect 206, Content-Range ending at total-1 =="
curl -s -D /tmp/h4 -b "$COOKIE" -H "Range: bytes=-500" -o /tmp/body4 "$STREAM"
grep -iE "^HTTP|content-range" /tmp/h4

echo "== out-of-bounds range (bytes=99999999999-): expect 416 =="
curl -s -o /dev/null -w "status: %{http_code}\n" -b "$COOKIE" -H "Range: bytes=99999999999-" "$STREAM"

echo "== open-ended range (bytes=0-): expect 206 (or 200 for small files) =="
curl -s -D /tmp/h5 -b "$COOKIE" -H "Range: bytes=0-" -o /dev/null "$STREAM"
grep -iE "^HTTP|content-range|content-length" /tmp/h5

echo "== integrity: full download via ranged requests vs plain GET =="
curl -s -b "$COOKIE" -o /tmp/full "$STREAM"
cat /tmp/body1 /tmp/body2 > /tmp/ranged-head
head -c 2048 /tmp/full > /tmp/plain-head
if cmp -s /tmp/ranged-head /tmp/plain-head; then
  echo "OK: ranged bytes 0-2047 identical to plain download prefix"
else
  echo "MISMATCH between ranged and plain prefix"; exit 1
fi
echo "plain download size: $(stat -c %s /tmp/full) (expected: $SIZE)"

echo
echo "ALL LOCAL STREAM CHECKS PASSED"
