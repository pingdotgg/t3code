#!/bin/bash
# Run in a job on Ultra's CI runner (.github/workflows/ultra.yml): shows its egress rule holding from inside, one line per
# address, and fails if any that should be shut answers. Shut: the old fork's live server and its own ephemeral listeners,
# this machine's other ports (its loopback, LAN and tailnet addresses), the tailnet, private ranges and Docker's bridge.
# Open: its own test server on an ephemeral port, DNS, and the internet (GitHub's API).
set -u
fail=0
try() { timeout 4 bash -c "exec 3<> /dev/tcp/$1/$2" 2> /dev/null; }
shut() { if try "$2" "$3"; then echo "OPEN (should be shut): $1"; fail=1; else echo "shut: $1"; fi; }
open() { if "${@:2}" > /dev/null 2>&1; then echo "open: $1"; else echo "SHUT (should be open): $1"; fail=1; fi; }
python3 -I -c 'import http.server, sys; s = http.server.HTTPServer(("127.0.0.1", 0), http.server.BaseHTTPRequestHandler); print(s.server_port, flush=True); s.serve_forever()' > "${RUNNER_TEMP:-/tmp}/own-port" &
own=$!
for _ in $(seq 50); do [ -s "${RUNNER_TEMP:-/tmp}/own-port" ] && break; sleep 0.1; done
port=$(cat "${RUNNER_TEMP:-/tmp}/own-port")
open "its own test server, 127.0.0.1:$port" try 127.0.0.1 "$port"
kill "$own"
shut "the old fork's live server, 127.0.0.1:7480" 127.0.0.1 7480
for p in $(ss -ltnHe 2> /dev/null | awk '/ uid:1007 / {n = split($4, a, ":"); print a[n]}' | sort -un); do
  shut "a listener of the old fork's live server, 127.0.0.1:$p" 127.0.0.1 "$p"
done
for p in $(ss -ltnH 2> /dev/null | awk '$4 ~ /^(127\.0\.0\.1|0\.0\.0\.0|\*):/ {n = split($4, a, ":"); print a[n]}' | sort -un | head -8); do
  shut "this machine's port $p on loopback" 127.0.0.1 "$p"
done
lan=$(ip -4 -o addr show scope global 2> /dev/null | awk '$2 !~ /^(tailscale|docker|br-|veth|virbr)/ {sub("/.*", "", $4); print $4; exit}')
ts=$(ip -4 -o addr show dev tailscale0 2> /dev/null | awk '{sub("/.*", "", $4); print $4; exit}')
[ -z "$lan" ] || shut "this machine's LAN address, port 22" "$lan" 22
[ -z "$ts" ] || shut "this machine's tailnet address, port 22" "$ts" 22
shut "a tailnet address, 100.100.100.100:53" 100.100.100.100 53
shut "a LAN address, 192.168.1.1:80" 192.168.1.1 80
shut "a private address, 10.0.0.1:80" 10.0.0.1 80
shut "Docker's bridge, 172.17.0.1:80" 172.17.0.1 80
open "DNS, github.com" getent hosts github.com
open "the internet, https://api.github.com" curl -fsS -m 10 -o /dev/null https://api.github.com/zen
exit $fail
