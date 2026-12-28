# rakit verify: every check runs even when one fails; exit 1 when any failed. Sourced after install.sh.
# RAKIT_EGRESS_VERIFY (ip:port) is inherited by the host verify scripts.

rakit_verify() (
  norm=$(mktemp) || die "mktemp failed"
  cadir=$(mktemp -d) || { rm -f "$norm"; die "mktemp failed"; }
  trap 'rm -rf "$norm" "$cadir"' EXIT
  _rakit_norm "$norm"
  g() { rakit_get "$norm" "$1" || true; }
  cur=$RAKIT_ROOT/current
  host=$(_rakit_host_dir "$cur")
  hostenv=${RAKIT_HOST_ENV_DIR:-/etc}
  iso=$(g RAKIT_ISOLATION)
  fail=0

  step() { # <name> <command...>
    local name=$1 rc=0
    shift
    printf '== %s\n' "$name"
    "$@" || rc=$?
    [ "$rc" -eq 0 ] || { printf 'FAIL %s (exit %s)\n' "$name" "$rc"; fail=1; }
  }

  if [ "$iso" = kata ]; then
    sock=$RAKIT_VM_SOCKET
    step "sandbox daemon (kata)" env IMAGE=bolt-sandbox:site bash "$host/kata/verify-kata-host.sh"
  else
    sock=$(_hostenv "$hostenv/bolt-sandbox.env" RUNTIME_DOCKER_SOCKET_HOST)
    step "sandbox daemon" bash "$host/verify-sandbox-host.sh" bolt-sandbox
  fi
  step "deploy daemon" bash "$host/verify-sandbox-host.sh" bolt-deploy

  # The host's curl does not trust Caddy's internal root or a company CA: hand it a bundle (curl reads CURL_CA_BUNDLE).
  # Runs under `||` (errexit off): every step checks itself.
  caddy_routes() {
    local bundle= sys= f
    case $(g RAKIT_TLS) in
      internal)
        bundle=$cadir/ca.crt
        (_inst_fetch_root "$bundle" 1) || { echo "FAIL cannot read Caddy's root certificate (is RakIT running?)"; return 1; }
        ;;
      provided)
        if [ -n "$(g RAKIT_CA_FILE)" ]; then
          bundle=$cadir/ca.crt
          for f in ${RAKIT_SYSTEM_CA:-/etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt}; do
            if [ -r "$f" ]; then sys=$f; break; fi
          done
          { if [ -n "$sys" ]; then cat "$sys"; fi && cat "$RAKIT_ETC/ca.pem"; } >"$bundle" ||
            { echo "FAIL cannot build a CA bundle from $RAKIT_ETC/ca.pem (run rakit install)"; return 1; }
        fi
        ;;
    esac
    if [ -n "$bundle" ]; then set -- CURL_CA_BUNDLE="$bundle"; else set --; fi
    env "$@" RAKIT_DOMAIN="$(g RAKIT_DOMAIN)" RAKIT_APPS_DOMAIN="$(g RAKIT_APPS_DOMAIN)" \
      RAKIT_CADDY_CONTAINER=rakit-caddy-1 bash "$host/check-caddy-routes.sh"
  }
  step "caddy routes" caddy_routes

  check_image() {
    local ci=$host/check-image.sh tc feed
    [ -f "$ci" ] || ci=$host/../image/check-image.sh
    tc=$(cat "$cur/TOOLCHAINS" 2>/dev/null) || { echo "FAIL no $cur/TOOLCHAINS"; return 1; }
    feed=$(_feed_version "$cur") || { echo "FAIL $cur/FEEDS has no valid 'dotnet <version>' line"; return 1; }
    env DOCKER_HOST="unix://$sock" sh "$ci" bolt-sandbox:site "$tc" ${feed:+"$feed"}
  }
  step "sandbox image" check_image

  # Deploy builds copy their packages from this image, so it must be in the deploy daemon.
  feed_image() {
    local v dsock
    v=$(_feed_version "$cur") || { echo "FAIL $cur/FEEDS has no valid 'dotnet <version>' line"; return 1; }
    dsock=$(_hostenv "$hostenv/bolt-deploy.env" RUNTIME_DOCKER_SOCKET_HOST)
    env DOCKER_HOST="unix://$dsock" docker image inspect "rakit-feed-dotnet:$v" >/dev/null 2>&1 ||
      { echo "FAIL feed dotnet $v (cannot find image rakit-feed-dotnet:$v, or cannot reach the deploy daemon)"; return 1; }
    echo "PASS feed dotnet $v"
  }
  [ ! -e "$cur/FEEDS" ] || step "package feed" feed_image

  # Expected services come from the host's own compose (`config --services` honours COMPOSE_PROFILES from compose.env, so
  # dex is expected only with RAKIT_IDP=dex). `ps -a` also lists exited containers; a service with no container is missing.
  services() {
    local want json line svc state health bad=0 seen=
    want=$(_rakit_compose config --services) && [ -n "$want" ] || { echo "FAIL cannot list the compose services"; return 1; }
    json=$(_rakit_compose ps -a --format json) || { echo "FAIL docker compose ps failed"; return 1; }
    json=$(printf '%s\n' "$json" | awk '{ gsub(/\},[ ]*\{/, "}\n{"); print }')
    while IFS= read -r line; do
      case $line in *'"State"'*) ;; *) continue ;; esac
      svc=$(printf '%s' "$line" | sed -n 's/.*"Service":"\([^"]*\)".*/\1/p')
      state=$(printf '%s' "$line" | sed -n 's/.*"State":"\([^"]*\)".*/\1/p')
      health=$(printf '%s' "$line" | sed -n 's/.*"Health":"\([^"]*\)".*/\1/p')
      seen="$seen $svc "
      if [ "$state" != running ]; then echo "FAIL $svc is $state"; bad=1
      elif [ -n "$health" ] && [ "$health" != healthy ]; then echo "FAIL $svc is $health"; bad=1
      else echo "PASS $svc running"; fi
    done <<<"$json"
    for svc in $want; do
      case $seen in *" $svc "*) ;; *) echo "FAIL $svc has no container"; bad=1 ;; esac
    done
    return "$bad"
  }
  step "services" services

  if [ "$fail" -eq 0 ]; then echo "rakit verify: all checks passed"; else echo "rakit verify: some checks failed" >&2; fi
  exit "$fail"
)
