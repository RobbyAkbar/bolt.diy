#!/usr/bin/env bash
# Proves a rootless daemon (default bolt-sandbox; or bolt-deploy) is isolated: host / private networks / cloud metadata
# are blocked, and internet follows /etc/rakit/egress.env (on: reachable; off: not; proxy:<url>: only through it).
# EGRESS_RULES and VERIFY_USER_ENV are for tests only (sudo drops them).
set -uo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 2; }
U=${1:-bolt-sandbox}
USER_ENV=${VERIFY_USER_ENV:-/etc/$U.env}
[ -r "$USER_ENV" ] || { echo "FAIL $USER_ENV missing (run setup-sandbox-host.sh $U)"; exit 1; }
# shellcheck disable=SC1090
. "$USER_ENV"
# The egress configuration exactly as the firewall reads it (one reader); invalid means the firewall rejects all.
check=$("${EGRESS_RULES:-/usr/local/sbin/egress-rules}" check 2>&1) || { echo "FAIL egress configuration invalid: $check"; exit 1; }
internet=$(printf '%s\n' "$check" | sed -n 's/^internet //p')
case $internet in proxy\ *) mode=proxy proxy_url=${internet##* } ;; *) mode=$internet ;; esac

fail=0
# The probe image ships in sandbox.tar and deploy.tar (build-package.sh reads this line).
PROBE_IMAGE=curlimages/curl:8.11.1
dock() { sudo -u "$U" env XDG_RUNTIME_DIR="/run/user/$(id -u "$U")" docker -H "unix://$RUNTIME_DOCKER_SOCKET" "$@"; }
run() { dock run --rm "$PROBE_IMAGE" "$@"; }
pass() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fail=1; }

# Without the probe image every network probe below would fail to start (offline: no pull), which proves nothing.
if dock image inspect "$PROBE_IMAGE" >/dev/null 2>&1; then probes=1; else
  probes=0
  bad "probe image $PROBE_IMAGE missing on $U (rakit install loads it from images/); network checks skipped"
fi

# curl exit 7 = connection refused/rejected, 28 = timeout: blocked. Any other failure (docker 125-127, DNS 6, ...)
# proves nothing, so it is an error, never a pass.
npm_code() { code=$(run -sS -m 15 -o /dev/null -w '%{http_code}' "$@" https://registry.npmjs.org/ 2>/dev/null); rc=$?; }
npm_blocked() {
  npm_code
  case $rc in
    7|28) pass "$1" ;;
    0) bad "internet reachable ($1 expected; got '$code')" ;;
    *) bad "could not test that $1 (curl/docker exit $rc, got '$code')" ;;
  esac
}
if [ "$probes" = 1 ]; then
  case $mode in
    off) npm_blocked "internet not reachable (egress is off)" ;;
    proxy)
      npm_code -x "$proxy_url"
      [ "$code" = 200 ] && pass "internet reachable through the proxy" || bad "proxy $proxy_url not usable (got '$code', exit $rc)"
      npm_blocked "internet blocked without the proxy"
      ;;
    *)
      npm_code
      [ "$code" = 200 ] && pass "internet reachable" || bad "internet not reachable (got '$code', exit $rc)"
      ;;
  esac
fi

# Targets that really listen (sshd on 0.0.0.0:22), so a PASS means the firewall blocked it, not that nothing was there.
blocked() {
  [ "$probes" = 1 ] || return 0
  run -sS --connect-timeout 5 -o /dev/null "$1" >/dev/null 2>&1
  rc=$?
  case $rc in
    7|28) pass "blocked $1" ;;
    125|126|127) bad "could not run the probe container for $1 (docker exit $rc)" ;;
    *) bad "reached $1" ;;
  esac
}
host_ip=$(hostname -I | cut -d' ' -f1)
ts_ip=$(ip -4 -o addr show tailscale0 2>/dev/null | awk '{print $4}' | cut -d/ -f1)
blocked "http://169.254.169.254/"
# Azure wireserver: a public address, so the private-range rules alone do not cover it.
blocked "http://168.63.129.16/"
for ip in "$host_ip" 10.0.2.2 172.17.0.1 ${ts_ip:+"$ts_ip"}; do blocked "http://$ip:22/"; done

# Optional: an allowlisted ip:port that really listens must connect. Only curl 0/1/52/56 mean a TCP connection was
# made; 7/28 mean blocked, anything else (docker failure, ...) proves nothing.
if [ "$probes" = 1 ] && [ -n "${RAKIT_EGRESS_VERIFY:-}" ]; then
  run -sS -m 10 --connect-timeout 5 -o /dev/null "http://$RAKIT_EGRESS_VERIFY/" >/dev/null 2>&1
  rc=$?
  case $rc in
    0|1|52|56) pass "allowlisted $RAKIT_EGRESS_VERIFY reachable" ;;
    7|28) bad "allowlisted $RAKIT_EGRESS_VERIFY not reachable (curl exit $rc)" ;;
    *) bad "could not test allowlisted $RAKIT_EGRESS_VERIFY (curl/docker exit $rc)" ;;
  esac
fi

if sudo -u "$U" docker -H unix:///var/run/docker.sock ps >/dev/null 2>&1; then
  bad "$U can use the main Docker daemon"
else
  pass "main Docker daemon not accessible to $U"
fi

exit $fail
