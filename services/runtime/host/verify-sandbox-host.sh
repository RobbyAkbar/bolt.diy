#!/usr/bin/env bash
# Proves the sandbox daemon is isolated: internet works, host / private networks / cloud metadata do not.
set -uo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 2; }
[ -r /etc/bolt-sandbox.env ] || { echo "FAIL /etc/bolt-sandbox.env missing (run setup-sandbox-host.sh)"; exit 1; }
# shellcheck disable=SC1091
. /etc/bolt-sandbox.env

fail=0
run() { sudo -u bolt-sandbox env XDG_RUNTIME_DIR="/run/user/$(id -u bolt-sandbox)" \
  docker -H "unix://$RUNTIME_DOCKER_SOCKET" run --rm curlimages/curl:8.11.1 "$@"; }
pass() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fail=1; }

code=$(run -sS -m 15 -o /dev/null -w '%{http_code}' https://registry.npmjs.org/ 2>/dev/null)
[ "$code" = 200 ] && pass "internet reachable" || bad "internet not reachable (got '$code')"

host_ip=$(hostname -I | cut -d' ' -f1)
for target in "http://169.254.169.254/" "http://$host_ip:5173/" "http://10.0.2.2:5173/" "http://172.17.0.1:5173/"; do
  if run -sS -m 5 -o /dev/null "$target" 2>/dev/null; then bad "reached $target"; else pass "blocked $target"; fi
done

if sudo -u bolt-sandbox docker -H unix:///var/run/docker.sock ps >/dev/null 2>&1; then
  bad "bolt-sandbox can use the main Docker daemon"
else
  pass "main Docker daemon not accessible to bolt-sandbox"
fi

exit $fail
