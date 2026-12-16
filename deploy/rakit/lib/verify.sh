# rakit verify: every check runs even when one fails; exit 1 when any failed. Sourced after install.sh.
# RAKIT_EGRESS_VERIFY (ip:port) is inherited by the host verify scripts.

rakit_verify() (
  norm=$(mktemp)
  trap 'rm -f "$norm"' EXIT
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
  step "caddy routes" env RAKIT_DOMAIN="$(g RAKIT_DOMAIN)" RAKIT_APPS_DOMAIN="$(g RAKIT_APPS_DOMAIN)" \
    RAKIT_CADDY_CONTAINER=rakit-caddy-1 bash "$host/check-caddy-routes.sh"

  check_image() {
    local ci=$host/check-image.sh tc
    [ -f "$ci" ] || ci=$host/../image/check-image.sh
    tc=$(cat "$cur/TOOLCHAINS" 2>/dev/null) || { echo "FAIL no $cur/TOOLCHAINS"; return 1; }
    env DOCKER_HOST="unix://$sock" sh "$ci" bolt-sandbox:site "$tc"
  }
  step "sandbox image" check_image

  services() {
    local json bad=0 line svc state
    json=$(_rakit_compose ps --format json) || { echo "FAIL docker compose ps failed"; return 1; }
    json=$(printf '%s\n' "$json" | awk '{ gsub(/\},[ ]*\{/, "}\n{"); print }')
    [ -n "$json" ] || { echo "FAIL no services are running"; return 1; }
    while IFS= read -r line; do
      case $line in *'"State"'*) ;; *) continue ;; esac
      svc=$(printf '%s' "$line" | sed -n 's/.*"Service":"\([^"]*\)".*/\1/p')
      state=$(printf '%s' "$line" | sed -n 's/.*"State":"\([^"]*\)".*/\1/p')
      if [ "$state" = running ]; then echo "PASS $svc running"; else echo "FAIL $svc is $state"; bad=1; fi
    done <<<"$json"
    return "$bad"
  }
  step "services" services

  if [ "$fail" -eq 0 ]; then echo "rakit verify: all checks passed"; else echo "rakit verify: some checks failed" >&2; fi
  exit "$fail"
)
