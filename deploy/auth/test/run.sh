#!/usr/bin/env bash
# Integration test for the SSO example in deploy/auth: Caddy (Caddyfile.example) + oauth2-proxy + Dex (LDAP),
# with traefik/whoami standing in for the app so we can see exactly which headers reach it.
# Runs an isolated compose project (rakit-auth-test), publishes no host ports, and always tears it down.
# Exit 0 only when every assertion passes.
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
AUTH="$ROOT/deploy/auth"
PROJECT=rakit-auth-test
HOST=rakit.internal

for f in "$AUTH/docker-compose.auth.yaml" "$AUTH/Caddyfile.example" "$AUTH/dex.example.yaml" "$AUTH/test/docker-compose.test.yaml"; do
  [ -f "$f" ] || { echo "FAIL missing config file: ${f#"$ROOT"/}"; exit 1; }
done

TMP=$(mktemp -d)
export AUTH_TEST_ENV_FILE="$TMP/test.env" AUTH_TEST_DEX_CONFIG="$TMP/dex.yaml"
dc() {
  docker compose -p "$PROJECT" --project-directory "$ROOT" --env-file "$AUTH_TEST_ENV_FILE" \
    -f "$AUTH/docker-compose.auth.yaml" -f "$AUTH/test/docker-compose.test.yaml" --profile production "$@"
}
cleanup() {
  dc down -v --remove-orphans >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

rnd() { head -c 32 /dev/urandom | base64 | tr -d '\n' | tr -- '+/' '-_'; }
RUNTIME_SECRET="test-only-$(rnd)"
# Throwaway test values. The static admin hash is bcrypt of "admin-test-only-pw" (caddy hash-password);
# single quotes keep compose from interpolating the "$" signs.
cat >"$AUTH_TEST_ENV_FILE" <<EOF
RUNTIME_PREVIEW_DOMAIN=$HOST
RUNTIME_APPS_DOMAIN=apps.$HOST
APP_UPSTREAM=whoami:80
RUNTIME_UPSTREAM=runtime-stub:80
RUNTIME_PROXY_SECRET=$RUNTIME_SECRET
OAUTH2_PROXY_CLIENT_SECRET=test-only-$(rnd)
OAUTH2_PROXY_COOKIE_SECRET=$(rnd)
DEX_ADMIN_EMAIL=admin@corp.example
DEX_ADMIN_PASSWORD_HASH='\$2a\$14\$XvSVauysotcyg1ZvvSlLC.QfOWK7NWsM92sgrfr8Zw49q.IM3Voj6'
LDAP_HOST=openldap:389
LDAP_INSECURE_NO_SSL=true
LDAP_BIND_DN=cn=admin,dc=corp,dc=example
LDAP_BIND_PW=test-only-$(rnd)
EOF
# The example ships its LDAP block commented out; the test runs it uncommented.
sed -e '/BEGIN LDAP/,/END LDAP/{/LDAP ---/!s/^# \{0,1\}//;}' "$AUTH/dex.example.yaml" >"$AUTH_TEST_DEX_CONFIG"
chmod 644 "$AUTH_TEST_DEX_CONFIG"

dc down -v --remove-orphans >/dev/null 2>&1 # leftovers from an interrupted run
if ! dc up -d >"$TMP/up.log" 2>&1; then
  cat "$TMP/up.log"
  echo "FAIL stack did not start"
  exit 1
fi

# curl in the compose network; the cookie jar lives in the client container.
c() { dc exec -T client curl -sk --max-time 20 -b /tmp/jar -c /tmp/jar "$@"; }
status() { c -o /dev/null -w '%{http_code} %{redirect_url}' "$@"; }

ready=0
for _ in $(seq 1 60); do
  case "$(status "https://$HOST/" 2>/dev/null)" in 302*) ready=1 && break ;; esac
  sleep 2
done
if [ $ready = 0 ]; then
  dc logs --tail 15 caddy oauth2-proxy dex 2>&1
  echo "FAIL stack not ready"
  exit 1
fi

fail=0
check() { if [ "$2" = 0 ]; then echo "PASS $1"; else echo "FAIL $1${3:+ ($3)}"; fail=1; fi; }
FORGED=(-H 'x-auth-user: admin' -H 'X-Auth-Groups: it-admins' -H 'X-Auth-Email: admin@evil.example'
  -H 'X-Rakit-Internal: x' -H 'X-Runtime-Proxy-Secret: x')

# 1. No session: pages redirect to the login.
out=$(status "https://$HOST/")
[[ "$out" == "302 https://$HOST/oauth2/start"* ]]
check "1 GET / without session -> 302 /oauth2/start" $? "$out"

# 2. No session: APIs answer 401, never a redirect.
out=$(status "https://$HOST/api/me")
[ "$out" = "401 " ]
check "2 GET /api/me without session -> 401" $? "$out"

# Forged identity headers without a session must not reach the upstream either (checked in 4).
unauth=$(c -w '\n%{http_code}' "${FORGED[@]}" "https://$HOST/api/me")

# Login as sari: / -> /oauth2/start -> Dex (connector chooser) -> LDAP form -> POST -> callback -> /.
page=$(c -L -D /tmp/h-start "https://$HOST/")
link=$(grep -o 'href="/dex/auth/ldap[^"]*"' <<<"$page" | head -1 | sed -e 's/^href="//' -e 's/"$//' -e 's/&amp;/\&/g' -e 's/&#43;/+/g')
form=$(c -L -o /dev/null -w '%{url_effective}' "https://$HOST${link:-/dex/auth/ldap}")
body=$(c -L -D /tmp/h-login --data-urlencode login=sari --data-urlencode password=sari-test-only-pw "$form")
hdr() { grep -i "^$1:" <<<"$2" | head -1 | cut -d: -f2- | sed -e 's/^ *//' -e 's/\r$//'; }

# 3. Identity reaches the app.
user=$(hdr X-Auth-User "$body") email=$(hdr X-Auth-Email "$body") groups=$(hdr X-Auth-Groups "$body")
[ -n "$user" ] && [ "$email" = sari@corp.example ] && [[ ",$groups," == *,devs,* ]] && [[ "$groups" != *=* ]]
check "3 after login: X-Auth-User set, X-Auth-Email sari@corp.example, X-Auth-Groups has devs and no DN" $? \
  "user=$user email=$email groups=$groups"

# 4. Forged headers (any case) are stripped, with and without a session.
forged=$(c "${FORGED[@]}" "https://$HOST/")
runtime=$(c "${FORGED[@]}" "https://$HOST/runtime/sandboxes/x")
ok=0
[ "$(hdr X-Auth-Email "$forged")" = sari@corp.example ] || ok=1
[ "$(hdr X-Auth-User "$forged")" = "$user" ] || ok=1
grep -iE '^x-auth-[^:]*:.*(admin|it-admins|evil)' <<<"$forged$runtime" >/dev/null && ok=1
grep -iE '^x-rakit-' <<<"$forged$runtime" >/dev/null && ok=1
grep -i '^x-runtime-' <<<"$forged" >/dev/null && ok=1
[ "$(hdr X-Runtime-Proxy-Secret "$runtime")" = "$RUNTIME_SECRET" ] || ok=1
{ [ "$(tail -1 <<<"$unauth")" = 401 ] && ! grep -qi '^hostname:' <<<"$unauth"; } || ok=1
check "4 forged X-Auth-*/X-Rakit-*/X-Runtime-* never reach the upstream (session: sari only; no session: 401)" $ok

# 5. Internal API is not reachable through the proxy, even with a session.
out=$(status "https://$HOST/api/internal/authorize")
[ "${out%% *}" = 404 ]
check "5 GET /api/internal/authorize -> 404" $? "$out"

# 7. Session and CSRF cookies are __Host- (no Domain=, so a preview subdomain cannot plant them).
cookies=$(dc exec -T client cat /tmp/h-start /tmp/h-login | grep -i '^set-cookie:' | tr -d '\r')
ok=0
grep -q '__Host-rakit_session=' <<<"$cookies" && grep -q '__Host-rakit_session_csrf=' <<<"$cookies" || ok=1
while IFS= read -r line; do
  [[ "$line" =~ ^[Ss]et-[Cc]ookie:\ __Host- ]] && [[ "$line" == *"; Secure"* ]] && [[ "$line" == *"; HttpOnly"* ]] \
    && [[ "$line" == *"Path=/;"* ]] && ! grep -qi 'domain=' <<<"$line" || ok=1
done <<<"$cookies"
check "7 login cookies are __Host- prefixed, Secure, HttpOnly, Path=/, no Domain" $ok "$(cut -d';' -f1 <<<"$cookies" | cut -d= -f1 | tr '\n' ' ')"

# 8. WebSocket upgrades on /runtime/* pass forward_auth with a session; without one they get 401.
# A 101 leaves the socket open, so curl stops at --max-time; the status code is still written out.
ws() { dc exec -T client curl -sk --http1.1 --max-time 3 -o /dev/null -w '%{http_code}' -H 'Connection: Upgrade' \
  -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  "$@" "https://$HOST/runtime/echo"; }
with=$(ws -b /tmp/jar) without=$(ws)
[ "$with" = 101 ] && [ "$without" = 401 ]
check "8 WebSocket upgrade on /runtime/*: session -> 101, no session -> 401" $? "with=$with without=$without"

# 6. Sign-out ends the session.
c -o /dev/null "https://$HOST/oauth2/sign_out"
out=$(status "https://$HOST/")
[[ "$out" == "302 https://$HOST/oauth2/start"* ]]
check "6 GET /oauth2/sign_out then GET / -> 302 /oauth2/start" $? "$out"

if [ $fail != 0 ]; then
  echo "--- debug: last page after login ---"
  head -c 2000 <<<"$body"
  echo
  dc logs --tail 20 oauth2-proxy dex 2>&1
fi
exit $fail
