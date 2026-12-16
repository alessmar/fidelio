#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# End-to-end smoke test of a built fidelio image:  tests/smoke.sh <image> [port]
# Needs docker and curl. Uses a throwaway container with no volume, so it touches no real data.
set -euo pipefail

IMAGE=${1:?usage: tests/smoke.sh <image> [port]}
PORT=${2:-18089}
NAME=fidelio-smoke-$$
URL=http://127.0.0.1:$PORT
fails=0

cleanup() {
    local rc=$?
    if [ "$rc" -ne 0 ] || [ "$fails" -ne 0 ]; then # whatever went wrong, show what the server said
        echo "--- container state: $(docker inspect -f '{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$NAME" 2>&1)"
        echo "--- container log (last 40 lines):"
        docker logs "$NAME" 2>&1 | tail -40
    fi
    docker rm -f "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

ok()  { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1"; fails=$((fails + 1)); }
expect() { # expect "description" "actual" "expected"
    if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (got '$2', wanted '$3')"; fi
}
code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@"; }
card() { printf '{"name":"%s","code":"%s","format":"%s"}' "$1" "$2" "$3"; }

echo "image: $IMAGE ($(docker image inspect "$IMAGE" --format '{{.Size}}' | awk '{printf "%.1f MB", $1 / 1e6}'))"
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8080" "$IMAGE" >/dev/null

echo "start"
for _ in $(seq 1 40); do curl -fsS -o /dev/null "$URL/" 2>/dev/null && break || sleep 0.5; done
expect "app is served" "$(code "$URL/")" 200
expect "manifest and service worker are served (installable, offline)" "$(code "$URL/manifest.json"):$(code "$URL/sw.js")" 200:200
wasm=$(curl -s "$URL/sw.js" | grep -o 'assets/zxing_reader[^"]*\.wasm' | head -1)
expect "the scanner's decoder is bundled" "$([ -n "$wasm" ] && code "$URL/$wasm")" 200
expect "the health check passes" "$(docker exec "$NAME" fidelio --health && echo healthy)" healthy
expect "runs as an unprivileged user" "$(docker inspect -f '{{.Config.User}}' "$IMAGE")" 65534:65534

echo "cards"
expect "the list starts empty" "$(curl -s "$URL/api/cards")" "[]"
expect "a card is saved" "$(code -X POST -d "$(card Esselunga 0490012556785 ean13)" "$URL/api/cards")" 200
expect "it is listed" "$(curl -s "$URL/api/cards" | grep -c '"code":"0490012556785"')" 1
expect "a duplicate number is refused" "$(code -X POST -d "$(card Other 0490012556785 ean13)" "$URL/api/cards")" 422
expect "an unknown barcode type is refused" "$(code -X POST -d "$(card X 1 bogus)" "$URL/api/cards")" 400
expect "a card is updated" "$(code -X PUT -d "$(card 'Esselunga 2' 0490012556785 ean13)" "$URL/api/cards/1")" 200
expect "a card is deleted" "$(code -X DELETE "$URL/api/cards/1")" 200

echo "concurrency (300 requests, 50 at a time)"
results=$(seq 300 | xargs -P 50 -I{} curl -s -o /dev/null -m 10 -w '%{http_code}\n' "$URL/api/cards" | sort | uniq -c | awk '{print $2 "x" $1}' | paste -sd' ')
expect "every request answered" "$results" "200x300"
expect "the server is still running" "$(docker inspect -f '{{.State.Running}}' "$NAME")" true

echo "shutdown"
start=$(date +%s)
docker stop "$NAME" >/dev/null
took=$(($(date +%s) - start))
[ "$took" -le 5 ] && ok "docker stop took ${took}s" || bad "docker stop took ${took}s (SIGTERM ignored?)"

if [ "$fails" -ne 0 ]; then
    echo "$fails check(s) failed"
    exit 1
fi
echo "all checks passed"
