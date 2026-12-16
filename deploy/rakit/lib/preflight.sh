# rakit preflight: one `PASS <check>` or `FAIL <check>: <reason>` line per check; exit 1 when any failed.
# Sourced after common.sh and config.sh. Test overrides: RAKIT_UNAME_R, RAKIT_OS_RELEASE, RAKIT_CGROUP_DIR, RAKIT_DEV_KVM.

_pf_fail=0
_pf_ok() { printf 'PASS %s\n' "$1"; }
_pf_bad() { printf 'FAIL %s: %s\n' "$1" "$2"; _pf_fail=1; }
_pf_warn() { printf 'WARN %s: %s\n' "$1" "$2"; }

# _pf_ge <have> <major.minor>: true when have (a leading v and a suffix such as -generic are ignored) is >= want.
_pf_ge() {
  local h=${1#v} w=$2 hm hn
  case $h in *.*) ;; *) h=$h.0 ;; esac
  hm=${h%%.*}
  hn=${h#*.}
  hn=${hn%%[!0-9]*}
  [[ $hm =~ ^[0-9]+$ && $hn =~ ^[0-9]+$ ]] || return 1
  [ "$hm" -gt "${w%%.*}" ] || { [ "$hm" -eq "${w%%.*}" ] && [ "$hn" -ge "${w#*.}" ]; }
}

# _pf_osval <file> <KEY>: a value from os-release, read as data.
_pf_osval() {
  local l
  l=$(grep -m1 "^$2=" "$1" 2>/dev/null) || true
  l=${l#*=}
  l=${l#[\"\']}
  printf '%s' "${l%[\"\']}"
}

# _pf_san_has <cert> <name>...: true when every name is a DNS entry of the certificate.
_pf_san_has() {
  local cert=$1 san n
  shift
  san=$(openssl x509 -noout -text -in "$cert" 2>/dev/null | grep -A1 'Subject Alternative Name' | tr -d ' ' | tr ',' '\n') || return 1
  for n in "$@"; do printf '%s\n' "$san" | grep -Fxq "DNS:$n" || return 1; done
}

rakit_preflight() (
  cfg=$RAKIT_ETC/rakit.env
  norm=$(mktemp)
  trap 'rm -f "$norm"' EXIT
  _pf_fail=0

  [ -r "$cfg" ] || { _pf_bad config "no $cfg (run rakit init first)"; exit 1; }
  if ! err=$(rakit_config "$cfg" 2>&1 >"$norm"); then
    _pf_bad config "$(printf '%s' "$err" | head -n 1)"
    exit 1
  fi
  _pf_ok config
  g() { rakit_get "$norm" "$1" || true; }
  domain=$(g RAKIT_DOMAIN)
  apps=$(g RAKIT_APPS_DOMAIN)
  iso=$(g RAKIT_ISOLATION)
  tls=$(g RAKIT_TLS)

  osr=${RAKIT_OS_RELEASE:-/etc/os-release}
  osid=$(_pf_osval "$osr" ID)
  osver=$(_pf_osval "$osr" VERSION_ID)
  case "$osid $osver" in
    "ubuntu 22.04" | "ubuntu 24.04" | "debian 12") _pf_ok os ;;
    *) _pf_bad os "'${osid:-unknown} ${osver}' is not Ubuntu 22.04/24.04 or Debian 12" ;;
  esac

  kern=${RAKIT_UNAME_R:-$(uname -r)}
  if _pf_ge "$kern" 5.15; then _pf_ok kernel; else _pf_bad kernel "$kern is older than 5.15"; fi

  if [ -e "${RAKIT_CGROUP_DIR:-/sys/fs/cgroup}/cgroup.controllers" ]; then
    _pf_ok "cgroup v2"
  else
    _pf_bad "cgroup v2" "not mounted (no cgroup.controllers)"
  fi

  dv=$(docker version --format '{{.Server.Version}}' 2>/dev/null) || dv=
  cv=$(docker compose version --short 2>/dev/null) || cv=
  if [ -z "$dv" ]; then
    _pf_bad docker "the Docker daemon does not answer"
  elif ! _pf_ge "$dv" 24.0; then
    _pf_bad docker "Docker $dv is older than 24"
  elif [ -z "$cv" ]; then
    _pf_bad docker "the docker compose v2 plugin is missing"
  elif ! _pf_ge "$cv" 2.30; then
    _pf_bad docker "Docker Compose $cv is older than 2.30"
  else
    _pf_ok docker
  fi

  if command -v dockerd-rootless-setuptool.sh >/dev/null 2>&1; then
    _pf_ok rootless
  else
    _pf_bad rootless "dockerd-rootless-setuptool.sh not found (install docker-ce-rootless-extras)"
  fi

  pkgs="uidmap slirp4netns dbus-user-session acl nftables openssl"
  [ "$iso" != kata ] || pkgs="$pkgs firewalld zstd"
  missing=
  for p in $pkgs; do dpkg -s "$p" >/dev/null 2>&1 || missing="$missing $p"; done
  if [ -z "$missing" ]; then _pf_ok packages; else _pf_bad packages "not installed:$missing"; fi

  if [ "$iso" = kata ]; then
    if [ -w "${RAKIT_DEV_KVM:-/dev/kvm}" ]; then _pf_ok kvm; else _pf_bad kvm "${RAKIT_DEV_KVM:-/dev/kvm} is missing or not writable"; fi
  fi

  if [ "$(docker inspect -f '{{.State.Running}}' rakit-caddy-1 2>/dev/null)" = true ]; then
    _pf_ok ports
  elif ! listen=$(ss -ltnH 2>/dev/null); then
    _pf_bad ports "ss failed"
  else
    busy=$(printf '%s\n' "$listen" | awk '{ n = split($4, a, ":"); if (a[n] == 80 || a[n] == 443) print a[n] }' | sort -u | tr '\n' ' ')
    if [ -z "$busy" ]; then _pf_ok ports; else _pf_bad ports "port ${busy}already in use"; fi
  fi

  rnd="preflight-$RANDOM$RANDOM"
  unresolved=
  for n in "$domain" "$rnd.$domain" "$rnd.$apps"; do
    getent hosts "$n" >/dev/null 2>&1 || unresolved="$unresolved $n"
  done
  if [ -z "$unresolved" ]; then _pf_ok dns; else _pf_bad dns "does not resolve:$unresolved"; fi

  low=
  for p in /var/lib/docker /home; do
    q=$p
    while [ ! -e "$q" ] && [ "$q" != / ]; do q=$(dirname "$q"); done
    kb=$(df -Pk "$q" 2>/dev/null | awk 'NR == 2 { print $4 }')
    [[ $kb =~ ^[0-9]+$ ]] && [ "$kb" -ge 52428800 ] || low="$low $p"
  done
  # Once installed, RakIT's own images and data use that space: a settings re-install must not be blocked by it.
  if [ -z "$low" ]; then _pf_ok disk
  elif [ -e "$RAKIT_ROOT/current" ]; then _pf_warn disk "less than 50 GB free on:$low"
  else _pf_bad disk "less than 50 GB free on:$low"; fi

  if [ "$tls" = provided ]; then
    cert=$(g RAKIT_TLS_CERT)
    key=$(g RAKIT_TLS_KEY)
    if ! openssl x509 -noout -in "$cert" >/dev/null 2>&1; then
      _pf_bad tls "$cert is not a certificate"
    elif ! _pf_san_has "$cert" "$domain" "*.$domain" "*.$apps"; then
      _pf_bad tls "the certificate must list $domain, *.$domain and *.$apps"
    elif [ "$(openssl x509 -noout -pubkey -in "$cert" 2>/dev/null)" != "$(openssl pkey -passin pass: -pubout -in "$key" 2>/dev/null)" ]; then
      _pf_bad tls "the key does not match the certificate"
    else
      _pf_ok tls
    fi
  fi

  exit "$_pf_fail"
)
