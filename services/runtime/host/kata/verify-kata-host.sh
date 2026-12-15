#!/usr/bin/env bash
# Checks a Kata sandbox on the dedicated daemon: own kernel, no /dev/kvm, public egress works, everything on
# the reject list (metadata, wireserver, host, Tailscale, private ranges, other sandboxes) does not, and the
# host's own docker0 is untouched. Internet follows /etc/rakit/egress.env (on: reachable; off: not; proxy:<url>:
# only through it); RAKIT_EGRESS_VERIFY=ip:port checks that an allowlisted address really connects.
# Run as root (or with access to the daemon socket). EGRESS_RULES is for tests only (sudo drops it).
set -uo pipefail
export DOCKER_HOST=unix:///run/bolt-vm-docker/docker.sock
IMAGE=${IMAGE:-bolt-sandbox:latest}
# The egress configuration exactly as the firewall reads it (one reader); invalid means the firewall rejects all.
check=$("${EGRESS_RULES:-/usr/local/sbin/egress-rules}" check 2>&1) || { echo "FAIL egress configuration invalid: $check"; exit 1; }
internet=$(printf '%s\n' "$check" | sed -n 's/^internet //p')
case $internet in proxy\ *) mode=proxy proxy_url=${internet##* } ;; *) mode=$internet ;; esac
# The test sandbox resolves through the first configured resolver (required in off/proxy), so a blocked internet
# check fails on TCP, not on DNS. 8.8.8.8 only when none is configured (mode on).
ns=$(printf '%s\n' "$check" | sed -n 's/^dns \([^ ]*\).*/\1/p')
ns=${ns:-8.8.8.8}
fail=0
ok() { echo "PASS $*"; }
bad() { echo "FAIL $*"; fail=1; }

ip link show docker0 >/dev/null 2>&1 && ok "host docker0 still present" || bad "host docker0 missing"
docker info >/dev/null 2>&1 || { bad "Kata sandbox daemon unreachable"; exit 1; }

net=bolt-sb-verify-$$
docker network create "$net" >/dev/null
docker network create "$net-b" >/dev/null
trap 'docker rm -f bolt-sb-verify-a bolt-sb-verify-b >/dev/null 2>&1; docker network rm "$net" "$net-b" >/dev/null 2>&1' EXIT
docker run -d --name bolt-sb-verify-a --runtime kata --network "$net" "$IMAGE" sleep 300 >/dev/null
docker run -d --name bolt-sb-verify-b --runtime kata --network "$net-b" "$IMAGE" sh -c 'cd /tmp && python3 -m http.server 8000' >/dev/null
docker exec bolt-sb-verify-a sh -c 'printf "nameserver '"$ns"'\n" > /etc/resolv.conf'
sleep 2
[ "$(docker inspect -f '{{.State.Running}}' bolt-sb-verify-a 2>/dev/null)" = true ] || { bad "test sandbox did not start"; exit 1; }

[ "$(docker exec bolt-sb-verify-a uname -r)" != "$(uname -r)" ] && ok "sandbox runs its own kernel" || bad "sandbox shares the host kernel"
docker exec bolt-sb-verify-a test -e /dev/kvm && bad "/dev/kvm visible in sandbox" || ok "/dev/kvm not visible"
npm_ok() { docker exec bolt-sb-verify-a curl -s -o /dev/null -m 10 "$@" https://registry.npmjs.org/; }
# curl exit 7 = connection refused/rejected, 28 = timeout: blocked. Any other failure (docker, DNS 6, ...) proves
# nothing, so it is an error, never a pass.
npm_blocked() {
  npm_ok
  local rc=$?
  case $rc in
    7|28) ok "$1" ;;
    0) bad "internet reachable ($1 expected)" ;;
    *) bad "could not test that $1 (curl/docker exit $rc)" ;;
  esac
}
case $mode in
  off) npm_blocked "internet not reachable (egress is off)" ;;
  proxy)
    npm_ok -x "$proxy_url" && ok "internet reachable through the proxy" || bad "proxy $proxy_url not usable"
    npm_blocked "internet blocked without the proxy"
    ;;
  *) npm_ok && ok "public HTTPS + DNS" || bad "no public egress" ;;
esac

probe() { docker exec bolt-sb-verify-a timeout 4 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }
# Positive control: the other sandbox's server is up, so "blocked" below means the firewall, not a dead server.
docker exec bolt-sb-verify-b timeout 4 bash -c "exec 3<>/dev/tcp/127.0.0.1/8000" 2>/dev/null && ok "control: sandbox B serves :8000" || bad "control: sandbox B server not up"
B=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' bolt-sb-verify-b)
HOST_IPS=$(ip -4 -o addr show scope global | awk '{split($4,a,"/"); print a[1]}')
for target in 169.254.169.254:80 168.63.129.16:80 10.211.0.1:22 10.211.0.2:22 "$B:8000" $(for h in $HOST_IPS; do echo "$h:22"; done); do
  probe "${target%:*}" "${target#*:}" && bad "reached $target" || ok "blocked $target"
done
# Optional: an allowlisted ip:port that really listens must connect. Only curl 0/1/52/56 mean a TCP connection was
# made; 7/28 mean blocked, anything else (docker failure, ...) proves nothing.
if [ -n "${RAKIT_EGRESS_VERIFY:-}" ]; then
  docker exec bolt-sb-verify-a curl -sS -m 10 --connect-timeout 5 -o /dev/null "http://$RAKIT_EGRESS_VERIFY/" >/dev/null 2>&1
  rc=$?
  case $rc in
    0|1|52|56) ok "allowlisted $RAKIT_EGRESS_VERIFY reachable" ;;
    7|28) bad "allowlisted $RAKIT_EGRESS_VERIFY not reachable (curl exit $rc)" ;;
    *) bad "could not test allowlisted $RAKIT_EGRESS_VERIFY (curl/docker exit $rc)" ;;
  esac
fi
exit $fail
