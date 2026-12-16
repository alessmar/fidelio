#!/usr/bin/env bash
# API self-check: starts the server on a throwaway database and asserts status codes.
set -u
cd "$(dirname "$0")"
tmp=$(mktemp -d)
DB_PATH=$tmp/t.db WEB_ROOT=$tmp LISTEN=localhost:18081 target/release/fidelio >/dev/null 2>&1 &
pid=$!
trap 'kill $pid; wait $pid; rm -rf "$tmp"' EXIT
sleep 1
B=http://localhost:18081/api/cards
fail=0
check() { # expected-status method path [body]
  got=$(curl -s --max-time 3 -o /dev/null -w '%{http_code}' -X "$2" ${4:+-d "$4"} "$B$3")
  [ "$got" = "$1" ] && echo "ok   $2 $3" || { echo "FAIL $2 $3: want $1 got $got"; fail=1; }
}
check 200 GET ''
check 200 POST '' '{"name":"Shop","code":"123","format":"code128"}'
check 400 POST '' '{"name":"","code":"1","format":"qrcode"}'
check 400 POST '' '{"name":"x","code":"1","format":"bogus"}'
check 400 POST '' 'not json'
check 200 PUT /1 '{"name":"Shop 2","code":"123","format":"qrcode"}'
check 422 POST '' '{"name":"Other","code":" 123 ","format":"code128"}'
check 200 POST '' '{"name":"Other","code":"456","format":"code128"}'
check 422 PUT /2 '{"name":"Other","code":"123","format":"code128"}'
check 200 DELETE /2
check 404 PUT /99 '{"name":"x","code":"1","format":"qrcode"}'
check 404 GET /abc
check 200 DELETE /1
check 404 DELETE /1
[ "$(curl -s $B)" = "[]" ] && echo "ok   list empty" || { echo "FAIL list not empty"; fail=1; }
health() { LISTEN=localhost:18081 target/release/fidelio --health 2>/dev/null; }
health && echo "ok   health" || { echo "FAIL health: a running server is reported unhealthy"; fail=1; }
kill -STOP $pid # a stuck server: the port still accepts connections, but nothing answers
health && { echo "FAIL health: a stuck server is reported healthy"; fail=1; } || echo "ok   health reports a stuck server"
kill -CONT $pid
exit $fail
