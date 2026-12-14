#!/usr/bin/env bash
# Checks the Caddy ↔ runtime wiring from the host. Exit non-zero on any failure.
set -uo pipefail
fail=0
pass() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fail=1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(code https://rakit.microo.dev/runtime/health)" = 401 ] && pass "runtime API behind login" || bad "runtime API not behind login"
[ "$(code -H 'X-Auth-User: robby' 'http://127.0.0.1:7070/runtime/sandboxes/x/fs?path=a')" = 403 ] \
  && pass "direct calls without the proxy secret are refused" || bad "direct call without secret was not refused"

out=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://evil-check.rakit.microo.dev/ 2>/dev/null)
case "$out" in 000|404) pass "no preview served for unknown host ($out)" ;; *) bad "unknown host answered $out" ;; esac

out=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://nope-check.apps.microo.dev/ 2>/dev/null)
case "$out" in 000|404) pass "no app served for unknown apps host ($out)" ;; *) bad "unknown apps host answered $out" ;; esac
[ "$(docker exec boltdiy-caddy-1 wget -qO- -S http://runtime:7070/runtime/tls-ask?domain=nope-check.apps.microo.dev 2>&1 | grep -c '404')" -ge 1 ] \
  && pass "no certificate for unknown apps host" || bad "tls-ask allowed an unknown apps host"

[ "$(docker exec boltdiy-caddy-1 wget -qO- http://runtime:7070/runtime/health 2>/dev/null)" = ok ] \
  && pass "caddy reaches runtime over the compose network" || bad "caddy cannot reach runtime"

# basic_auth answers 401; SSO (deploy/auth) redirects pages to the oauth2-proxy login.
out=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://rakit.microo.dev/)
case "$out" in 401*|"302 https://rakit.microo.dev/oauth2/start"*) pass "app behind login ($out)" ;; *) bad "app login changed ($out)" ;; esac
exit $fail
