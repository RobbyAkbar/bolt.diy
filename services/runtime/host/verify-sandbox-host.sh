#!/usr/bin/env bash
# Proves a rootless daemon (default bolt-sandbox; or bolt-deploy) is isolated: internet works, host / private networks / cloud metadata do not.
set -uo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 2; }
U=${1:-bolt-sandbox}
[ -r "/etc/$U.env" ] || { echo "FAIL /etc/$U.env missing (run setup-sandbox-host.sh $U)"; exit 1; }
# shellcheck disable=SC1090
. "/etc/$U.env"

fail=0
run() { sudo -u "$U" env XDG_RUNTIME_DIR="/run/user/$(id -u "$U")" \
  docker -H "unix://$RUNTIME_DOCKER_SOCKET" run --rm curlimages/curl:8.11.1 "$@"; }
pass() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fail=1; }

code=$(run -sS -m 15 -o /dev/null -w '%{http_code}' https://registry.npmjs.org/ 2>/dev/null)
[ "$code" = 200 ] && pass "internet reachable" || bad "internet not reachable (got '$code')"

# Targets that really listen (sshd on 0.0.0.0:22), so a PASS means the firewall blocked it, not that nothing was there.
# curl exit 7 = connection refused/rejected, 28 = connect timeout; anything else means a TCP connection was made.
blocked() {
  run -sS --connect-timeout 5 -o /dev/null "$1" >/dev/null 2>&1
  case $? in 7|28) pass "blocked $1" ;; *) bad "reached $1" ;; esac
}
host_ip=$(hostname -I | cut -d' ' -f1)
ts_ip=$(ip -4 -o addr show tailscale0 2>/dev/null | awk '{print $4}' | cut -d/ -f1)
blocked "http://169.254.169.254/"
# Azure wireserver: a public address, so the private-range rules alone do not cover it.
blocked "http://168.63.129.16/"
for ip in "$host_ip" 10.0.2.2 172.17.0.1 ${ts_ip:+"$ts_ip"}; do blocked "http://$ip:22/"; done

if sudo -u "$U" docker -H unix:///var/run/docker.sock ps >/dev/null 2>&1; then
  bad "$U can use the main Docker daemon"
else
  pass "main Docker daemon not accessible to $U"
fi

exit $fail
