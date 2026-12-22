#!/usr/bin/env bash
# Checks the Caddy ↔ runtime wiring from the host. Exit non-zero on any failure.
set -uo pipefail
if [ -z "${RAKIT_DOMAIN:-}" ] || [ -z "${RAKIT_APPS_DOMAIN:-}" ] || [ -z "${RAKIT_CADDY_CONTAINER:-}" ]; then
  echo "usage: RAKIT_DOMAIN=… RAKIT_APPS_DOMAIN=… RAKIT_CADDY_CONTAINER=… check-caddy-routes.sh" >&2
  exit 2
fi
fail=0
pass() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fail=1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(code https://${RAKIT_DOMAIN}/runtime/health)" = 401 ] && pass "runtime API behind login" || bad "runtime API not behind login"
[ "$(code -H 'X-Auth-User: robby' 'http://127.0.0.1:7070/runtime/sandboxes/x/fs?path=a')" = 403 ] \
  && pass "direct calls without the proxy secret are refused" || bad "direct call without secret was not refused"

# The app-to-runtime channel must never be reachable from outside: Caddy answers 404 (not the login's 401) for it.
[ "$(code -X POST https://${RAKIT_DOMAIN}/runtime/internal/sandboxes/0123456789abcdef/git)" = 404 ] \
  && pass "internal runtime channel is closed to the outside" || bad "internal runtime channel is reachable from outside"

# Unknown hosts have no certificate (on-demand TLS asks the runtime, which refuses them), so a direct request ends in a
# TLS failure (000) that proves nothing. Connect with the main domain's certificate and ask for the unknown name in
# Host: Caddy routes by Host, so a real status proves the request reached Caddy and what it served there.
unknown() { # <host> <label> <pass text>
  local out
  out=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -H "Host: $1" "https://${RAKIT_DOMAIN}/" 2>/dev/null)
  case "$out" in
    404) pass "$3 ($out)" ;;
    000|'') bad "$2: no answer from Caddy (${out:-none})" ;;
    *) bad "$2 answered $out" ;;
  esac
}
unknown "evil-check.${RAKIT_DOMAIN}" "unknown host" "no preview served for unknown host"
unknown "nope-check.${RAKIT_APPS_DOMAIN}" "unknown apps host" "no app served for unknown apps host"
[ "$(docker exec ${RAKIT_CADDY_CONTAINER} wget -qO- -S http://runtime:7070/runtime/tls-ask?domain=nope-check.${RAKIT_APPS_DOMAIN} 2>&1 | grep -c '404')" -ge 1 ] \
  && pass "no certificate for unknown apps host" || bad "tls-ask allowed an unknown apps host"

[ "$(docker exec ${RAKIT_CADDY_CONTAINER} wget -qO- http://runtime:7070/runtime/health 2>/dev/null)" = ok ] \
  && pass "caddy reaches runtime over the compose network" || bad "caddy cannot reach runtime"

# basic_auth answers 401; SSO (deploy/auth) redirects pages to the oauth2-proxy login.
out=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://${RAKIT_DOMAIN}/)
case "$out" in 401*|"302 https://${RAKIT_DOMAIN}/oauth2/start"*) pass "app behind login ($out)" ;; *) bad "app login changed ($out)" ;; esac
exit $fail
