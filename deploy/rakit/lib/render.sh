# rakit render: turns the validated, normalized rakit.env into the files compose and Caddy read. Sourced, not executed.
# Needs lib/common.sh and lib/config.sh (rakit_get). Values are data: written with printf '%s' only, never eval'd.

RAKIT_VM_SOCKET=/run/bolt-vm-docker/docker.sock
RAKIT_CA_IN_CONTAINER=/etc/rakit/ca.pem
# The Caddy root certificate, exported by `rakit install` (after Caddy's first start) to $out/caddy-root.crt and mounted
# read-only into oauth2-proxy at this path. render never creates or touches that file.
RAKIT_CADDY_ROOT_CA=/etc/rakit/caddy-root.crt

# _kv <key> <value>: one env-file line.
_kv() { printf '%s=%s\n' "$1" "$2"; }

# _hostenv <file> <KEY>: value of KEY in a host env file (data, not sourced); empty when absent.
_hostenv() {
  local line
  line=$(grep -m1 "^$2=" "$1" 2>/dev/null) || true
  printf '%s' "${line#*=}"
}

# _feed_version <release-dir>: the .NET feed version of a package with FEEDS, empty without one; 1 when FEEDS names none.
_feed_version() {
  [ -e "$1/FEEDS" ] || return 0
  local v
  v=$(sed -n 's/^dotnet //p' "$1/FEEDS") && [[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]] || return 1
  printf '%s' "$v"
}

# rakit_render_egress <normalized> <egress-file>: the three egress keys (0644) the host firewalls read, as in S4a.
rakit_render_egress() (
  norm=${1:?rakit_render_egress <normalized> <file>}
  dest=${2:?rakit_render_egress <normalized> <file>}
  inet=$(rakit_get "$norm" RAKIT_EGRESS_INTERNET)
  tmp=$(mktemp "$dest.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  {
    _kv RAKIT_EGRESS_ALLOW "$(rakit_get "$norm" RAKIT_EGRESS_ALLOW)"
    _kv RAKIT_EGRESS_DNS "$(rakit_get "$norm" RAKIT_EGRESS_DNS)"
    _kv RAKIT_EGRESS_INTERNET "${inet:-on}"
  } >"$tmp"
  chmod 0644 "$tmp"
  mv "$tmp" "$dest"
)

# rakit_render <normalized> <out-dir> <release-dir>
#   out-dir (0700) gets compose.env app.env runtime.env auth.env caddy.env (0600), Caddyfile (0644) and, with dex, dex.yaml (0644).
#   Every file is written to a temp dir inside out-dir first and moved into place only when all of them succeeded.
#   Exit 1 with `run rakit install first` when /etc/bolt-sandbox.env or /etc/bolt-deploy.env is missing
#   (RAKIT_HOST_ENV_DIR moves them, RAKIT_VM_DOCKER_GID overrides the bolt-vm-docker gid, RAKIT_VERSION the release version).
rakit_render() (
  norm=${1:?rakit_render <normalized> <out-dir> <release-dir>}
  out=${2:?rakit_render <normalized> <out-dir> <release-dir>}
  rel=${3:?rakit_render <normalized> <out-dir> <release-dir>}
  hostdir=${RAKIT_HOST_ENV_DIR:-/etc}
  fail() { printf 'rakit: %s\n' "$*" >&2; exit 1; }
  g() { rakit_get "$norm" "$1" || true; }

  # kata writes no bolt-sandbox.env (its daemon is the VM socket); only runc reads it.
  [ -r "$hostdir/bolt-deploy.env" ] && { [ "$(g RAKIT_ISOLATION)" = kata ] || [ -r "$hostdir/bolt-sandbox.env" ]; } || fail "run rakit install first ($hostdir/bolt-sandbox.env or bolt-deploy.env is missing)"

  # The package VERSION file wins; the RAKIT_VERSION environment variable is only a fallback (for tests).
  version=
  [ ! -r "$rel/VERSION" ] || version=$(head -n 1 "$rel/VERSION")
  [ -n "$version" ] || version=${RAKIT_VERSION:-}
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "release version unknown (no valid $rel/VERSION)"

  domain=$(g RAKIT_DOMAIN)
  apps=$(g RAKIT_APPS_DOMAIN)
  tls=$(g RAKIT_TLS)
  idp=$(g RAKIT_IDP)
  iso=$(g RAKIT_ISOLATION)
  ca=$(g RAKIT_CA_FILE)
  inet=$(g RAKIT_EGRESS_INTERNET)
  inet=${inet:-on}
  ldap=$(g RAKIT_LDAP_HOST)
  feed=$(_feed_version "$rel") || fail "$rel/FEEDS has no valid 'dotnet <version>' line"

  # Sandbox daemon: the VM daemon with kata, else the rootless bolt-sandbox one. Deploy daemon: always bolt-deploy.
  if [ "$iso" = kata ]; then
    sock=$RAKIT_VM_SOCKET
    gid=${RAKIT_VM_DOCKER_GID:-$(getent group bolt-vm-docker 2>/dev/null | cut -d: -f3)}
  else
    sock=$(_hostenv "$hostdir/bolt-sandbox.env" RUNTIME_DOCKER_SOCKET_HOST)
    gid=$(_hostenv "$hostdir/bolt-sandbox.env" RUNTIME_DOCKER_GID)
  fi
  dsock=$(_hostenv "$hostdir/bolt-deploy.env" RUNTIME_DOCKER_SOCKET_HOST)
  dgid=$(_hostenv "$hostdir/bolt-deploy.env" RUNTIME_DOCKER_GID)
  [[ $sock =~ ^/[A-Za-z0-9_./-]+$ && $dsock =~ ^/[A-Za-z0-9_./-]+$ ]] || fail "run rakit install first (no docker socket recorded)"
  [[ $gid =~ ^[0-9]+$ && $dgid =~ ^[0-9]+$ ]] || fail "run rakit install first (no docker group recorded)"

  # Caddy mounts the directory holding the certificate and key; the Caddyfile names them inside /etc/rakit/tls.
  tlsdir=/etc/rakit/tls
  cert=
  key=
  if [ "$tls" = provided ]; then
    c=$(g RAKIT_TLS_CERT)
    k=$(g RAKIT_TLS_KEY)
    tlsdir=$(dirname "$c")
    [ "$tlsdir" = "$(dirname "$k")" ] || fail "RAKIT_TLS_CERT and RAKIT_TLS_KEY must be in the same directory"
    cert=/etc/rakit/tls/$(basename "$c")
    key=/etc/rakit/tls/$(basename "$k")
  fi

  # errexit is off while a caller runs us inside if/||/&&, so every step checks itself: a failed render must never
  # replace good files.
  [ -r "$rel/templates/Caddyfile" ] || fail "$rel/templates/Caddyfile not found"
  mkdir -p "$out" || fail "cannot create $out"
  chmod 0700 "$out" || fail "cannot chmod $out"
  stage=$(mktemp -d "$out/.render.XXXXXX") || fail "cannot create a temp dir in $out"
  trap 'rm -rf "$stage"' EXIT

  profiles=production
  [ "$idp" != dex ] || profiles=production,dex

  # oauth2-proxy trusts Caddy's root CA only when it talks to Dex through Caddy's own internal certificate.
  cafiles=
  rootcrt=/dev/null
  if [ "$idp" = dex ] && [ "$tls" = internal ]; then
    cafiles=$RAKIT_CADDY_ROOT_CA
    rootcrt=$out/caddy-root.crt
  fi
  if [ -n "$ca" ]; then
    cafiles=${cafiles:+$cafiles,}$RAKIT_CA_IN_CONTAINER
  fi

  {
    _kv RAKIT_VERSION "$version"
    _kv RAKIT_DOMAIN "$domain"
    _kv RUNTIME_APPS_DOMAIN "$apps"
    _kv RUNTIME_OCI_RUNTIME "$([ "$iso" = kata ] && echo kata || true)"
    _kv RUNTIME_DOCKER_SOCKET_HOST "$sock"
    _kv RUNTIME_DOCKER_GID "$gid"
    _kv RUNTIME_DEPLOY_DOCKER_SOCKET_HOST "$dsock"
    _kv RUNTIME_DEPLOY_DOCKER_GID "$dgid"
    _kv RAKIT_TLS_DIR "$tlsdir"
    # The checked 0644 copy install makes (and backup keeps), never the admin's original path.
    if [ -n "$ca" ]; then _kv RAKIT_CA_FILE "$RAKIT_ETC/ca.pem"; else _kv RAKIT_CA_FILE /dev/null; fi
    _kv RAKIT_CADDY_ROOT_CRT "$rootcrt"
    _kv COMPOSE_PROFILES "$profiles"
  } >"$stage/compose.env" || fail "cannot write compose.env"

  {
    _kv AUTH_USER_HEADER X-Auth-User
    _kv AUTH_PROVIDER oidc
    _kv AUTH_LOGOUT_URL '/oauth2/sign_out?rd=%2F'
    _kv ADMIN_USERS "$(g RAKIT_ADMIN_EMAIL)"
    _kv SECRETS_ENCRYPTION_KEY "$(g SECRETS_ENCRYPTION_KEY)"
    _kv VITE_PUBLIC_APP_URL "https://$domain"
    _kv ALLOWED_HOSTS "$domain,app-prod"
    _kv RAKIT_RUNTIME_MODE remote-only
    _kv RAKIT_INTERNAL_SECRET "$(g RAKIT_INTERNAL_SECRET)"
    _kv RAKIT_EGRESS_ALLOW "$(g RAKIT_EGRESS_ALLOW)"
    _kv RAKIT_EGRESS_DNS "$(g RAKIT_EGRESS_DNS)"
    _kv RAKIT_EGRESS_INTERNET "$inet"
    [ -z "$ca" ] || _kv NODE_EXTRA_CA_CERTS "$RAKIT_CA_IN_CONTAINER"
  } >"$stage/app.env" || fail "cannot write app.env"

  {
    _kv RUNTIME_PROXY_SECRET "$(g RUNTIME_PROXY_SECRET)"
    _kv RAKIT_INTERNAL_SECRET "$(g RAKIT_INTERNAL_SECRET)"
    _kv RUNTIME_PREVIEW_DOMAIN "$domain"
    _kv RUNTIME_APPS_DOMAIN "$apps"
    _kv RUNTIME_OCI_RUNTIME "$([ "$iso" = kata ] && echo kata || true)"
    _kv RUNTIME_IMAGE bolt-sandbox:site
    _kv RUNTIME_CPUS "$(g RAKIT_SANDBOX_CPUS)"
    _kv RUNTIME_MEMORY_MB "$(g RAKIT_SANDBOX_MEMORY_MB)"
    _kv RUNTIME_PIDS "$(g RAKIT_SANDBOX_PIDS)"
    _kv RUNTIME_MAX_PER_USER "$(g RAKIT_SANDBOX_MAX_PER_USER)"
    _kv RUNTIME_MAX_GLOBAL "$(g RAKIT_SANDBOX_MAX_GLOBAL)"
    _kv RAKIT_NPM_REGISTRY "$(g RAKIT_NPM_REGISTRY)"
    _kv RAKIT_PIP_INDEX_URL "$(g RAKIT_PIP_INDEX_URL)"
    _kv RAKIT_NUGET_SOURCE "$(g RAKIT_NUGET_SOURCE)"
    # Offline only: with internet or a proxy the feed would block every other package and skip the dependency check.
    if [ -n "$feed" ] && [ "$inet" = off ]; then
      _kv RAKIT_OFFLINE_NUGET 1
      _kv RAKIT_DOTNET_FEED_IMAGE "rakit-feed-dotnet:$feed"
    fi
    _kv RAKIT_EGRESS_ALLOW "$(g RAKIT_EGRESS_ALLOW)"
    _kv RAKIT_EGRESS_DNS "$(g RAKIT_EGRESS_DNS)"
    _kv RAKIT_EGRESS_INTERNET "$inet"
  } >"$stage/runtime.env" || fail "cannot write runtime.env"

  # Caddy needs only the shared proxy secret, not the rest of runtime.env.
  _kv RUNTIME_PROXY_SECRET "$(g RUNTIME_PROXY_SECRET)" >"$stage/caddy.env" || fail "cannot write caddy.env"

  {
    _kv OAUTH2_PROXY_HTTP_ADDRESS 0.0.0.0:4180
    _kv OAUTH2_PROXY_PROVIDER oidc
    if [ "$idp" = dex ]; then
      _kv OAUTH2_PROXY_OIDC_ISSUER_URL "https://$domain/dex"
      _kv OAUTH2_PROXY_CLIENT_ID rakit
      _kv OAUTH2_PROXY_CLIENT_SECRET "$(g RAKIT_OAUTH2_CLIENT_SECRET)"
      _kv OAUTH2_PROXY_SCOPE 'openid profile email groups'
      _kv OAUTH2_PROXY_OIDC_GROUPS_CLAIM groups
    else
      _kv OAUTH2_PROXY_OIDC_ISSUER_URL "$(g RAKIT_OIDC_ISSUER)"
      _kv OAUTH2_PROXY_CLIENT_ID "$(g RAKIT_OIDC_CLIENT_ID)"
      _kv OAUTH2_PROXY_CLIENT_SECRET "$(g RAKIT_OIDC_CLIENT_SECRET)"
      _kv OAUTH2_PROXY_SCOPE "$(g RAKIT_OIDC_SCOPE)"
      _kv OAUTH2_PROXY_OIDC_GROUPS_CLAIM "$(g RAKIT_OIDC_GROUPS_CLAIM)"
    fi
    _kv OAUTH2_PROXY_COOKIE_SECRET "$(g RAKIT_OAUTH2_COOKIE_SECRET)"
    _kv OAUTH2_PROXY_REDIRECT_URL "https://$domain/oauth2/callback"
    _kv OAUTH2_PROXY_EMAIL_DOMAINS '*'
    _kv OAUTH2_PROXY_UPSTREAMS static://202
    _kv OAUTH2_PROXY_SET_XAUTHREQUEST true
    _kv OAUTH2_PROXY_REVERSE_PROXY true
    _kv OAUTH2_PROXY_SKIP_PROVIDER_BUTTON true
    _kv OAUTH2_PROXY_APPROVAL_PROMPT auto
    _kv OAUTH2_PROXY_COOKIE_NAME __Host-rakit_session
    _kv OAUTH2_PROXY_COOKIE_SECURE true
    _kv OAUTH2_PROXY_COOKIE_HTTPONLY true
    _kv OAUTH2_PROXY_COOKIE_SAMESITE lax
    # One CSRF cookie per sign-in, so two tabs can sign in at once; the limit keeps the Cookie header small.
    _kv OAUTH2_PROXY_COOKIE_CSRF_PER_REQUEST true
    _kv OAUTH2_PROXY_COOKIE_CSRF_PER_REQUEST_LIMIT 20
    # CA files alone replace oauth2-proxy's system trust store (a public IdP or ACME certificate would then fail).
    if [ -n "$cafiles" ]; then
      _kv OAUTH2_PROXY_PROVIDER_CA_FILES "$cafiles"
      _kv OAUTH2_PROXY_USE_SYSTEM_TRUST_STORE true
    fi
  } >"$stage/auth.env" || fail "cannot write auth.env"

  # Dex gets only what its template reads (DEX_*, LDAP_*, the static client's secret), oauth2-proxy none of the DEX/LDAP secrets.
  if [ "$idp" = dex ]; then
    {
      _kv OAUTH2_PROXY_CLIENT_SECRET "$(g RAKIT_OAUTH2_CLIENT_SECRET)"
      _kv DEX_ADMIN_EMAIL "$(g RAKIT_ADMIN_EMAIL)"
      _kv DEX_ADMIN_PASSWORD_HASH "$(g RAKIT_DEX_ADMIN_PASSWORD_HASH)"
      if [ -n "$ldap" ]; then
        _kv LDAP_HOST "$ldap"
        _kv LDAP_BIND_DN "$(g RAKIT_LDAP_BIND_DN)"
        _kv LDAP_BIND_PW "$(g RAKIT_LDAP_BIND_PW)"
        _kv LDAP_USER_BASE_DN "$(g RAKIT_LDAP_USER_BASE_DN)"
        _kv LDAP_GROUP_BASE_DN "$(g RAKIT_LDAP_GROUP_BASE_DN)"
      fi
    } >"$stage/dex.env" || fail "cannot write dex.env"
  fi

  # Caddyfile: a marker line (`# @NAME@`) is replaced by the text in -v, or dropped when it is empty.
  ask='{
	on_demand_tls {
		# Certificates only for previews and deployed apps the runtime knows about.
		ask http://{$RUNTIME_UPSTREAM:runtime:7070}/runtime/tls-ask
	}
}'
  case $tls in
    acme)
      app_tls= wild_tls='tls {
		on_demand
	}' global=$ask ;;
    internal)
      app_tls='tls internal' wild_tls='tls internal {
		on_demand
	}' global=$ask ;;
    *)
      app_tls="tls $cert $key" wild_tls=$app_tls global= ;;
  esac
  # ENVIRON, not -v: BSD awk rejects a newline in -v and -v processes backslashes.
  GLOBAL=$global APP=$app_tls WILD=$wild_tls awk '
    function put(s) { if (s != "") print s }
    /^[ \t]*# @GLOBAL@[ \t]*$/ { put(ENVIRON["GLOBAL"]); next }
    /^[ \t]*# @TLS_APP@[ \t]*$/ { put((ENVIRON["APP"] == "") ? "" : "\t" ENVIRON["APP"]); next }
    /^[ \t]*# @TLS_WILDCARD@[ \t]*$/ { put((ENVIRON["WILD"] == "") ? "" : "\t" ENVIRON["WILD"]); next }
    { print }' "$rel/templates/Caddyfile" >"$stage/Caddyfile" || fail "cannot render the Caddyfile"

  if [ "$idp" = dex ]; then
    tpl=$rel/templates/dex.yaml
    [ -r "$tpl" ] || tpl=$rel/../auth/dex.example.yaml
    [ -r "$tpl" ] || fail "dex template not found"
    OPEN=$([ -n "$ldap" ] && echo 1 || echo 0) awk '
      /--- END LDAP ---/ { inb = 0 }
      inb && ENVIRON["OPEN"] == 1 { sub(/^# ?/, "") }
      /--- BEGIN LDAP ---/ { inb = 1 }
      { print }' "$tpl" >"$stage/dex.yaml" || fail "cannot render dex.yaml"
  fi

  secret_files="compose.env app.env runtime.env auth.env caddy.env"
  [ "$idp" != dex ] || secret_files="$secret_files dex.env"
  for f in $secret_files; do chmod 0600 "$stage/$f" || fail "cannot chmod $f"; done
  chmod 0644 "$stage/Caddyfile" || fail "cannot chmod Caddyfile"
  [ "$idp" != dex ] || chmod 0644 "$stage/dex.yaml" || fail "cannot chmod dex.yaml"
  for f in $secret_files Caddyfile; do [ -s "$stage/$f" ] || fail "$f came out empty"; done

  # Nothing moves until every file above exists. Files of an earlier render this one does not produce (dex files
  # after a switch to oidc) are removed; caddy-root.crt is not ours and stays.
  for f in "$stage"/*; do mv -f "$f" "$out/$(basename "$f")" || fail "cannot move $(basename "$f") into place"; done
  if [ "$idp" != dex ]; then rm -f "$out/dex.yaml" "$out/dex.env" || fail "cannot remove stale dex files"; fi
)
