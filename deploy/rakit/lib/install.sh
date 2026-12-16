# rakit install / render / ca. Sourced after common.sh, config.sh, init.sh, render.sh and preflight.sh.
# Install order: root, preflight, release copy + current, docker load, init (missing secrets only), egress.env,
# CA copy, host setup (sandbox daemon, then bolt-deploy), render, caddy alone (root cert export), the rest.

# _rakit_compose <args>: docker compose for the installed release.
_rakit_compose() {
  docker compose -p rakit --project-directory "$RAKIT_ROOT/current" --env-file "$RAKIT_ETC/generated/compose.env" \
    -f "$RAKIT_ROOT/current/compose.yaml" "$@"
}

# _rakit_host_dir <release-dir>: the host scripts. RAKIT_HOST_SCRIPTS wins when set to something else; the default
# ($RELEASE/host) is replaced by the installed copy, because the sandbox users must be able to read it.
_rakit_host_dir() {
  if [ "$RAKIT_HOST_SCRIPTS" = "$RELEASE/host" ] && [ -d "$1/host" ]; then printf '%s' "$1/host"; else printf '%s' "$RAKIT_HOST_SCRIPTS"; fi
}

# _rakit_norm <out-file>: the validated, normalized rakit.env (holds secrets: keep it in a private temp file).
_rakit_norm() {
  [ -r "$RAKIT_ETC/rakit.env" ] || die "run rakit init first"
  rakit_config "$RAKIT_ETC/rakit.env" >"$1" || exit 2
}

# _inst_fetch_root <dest> <tries>: Caddy's root certificate, read inside the container (caddy-data is root-only and is
# never mounted elsewhere), written to <dest> atomically with mode 0644. One try per second.
_inst_fetch_root() {
  local dest=$1 tries=$2 i=0 tmp
  tmp=$(mktemp "$dest.XXXXXX") || die "cannot create a temporary file next to $dest"
  while :; do
    if _rakit_compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$tmp" 2>/dev/null &&
      openssl x509 -noout -in "$tmp" >/dev/null 2>&1; then
      chmod 0644 "$tmp" && mv "$tmp" "$dest" && return 0
      rm -f "$tmp"
      die "cannot write $dest"
    fi
    i=$((i + 1))
    if [ "$i" -ge "$tries" ]; then
      rm -f "$tmp"
      return 1
    fi
    sleep 1
  done
}

# _inst_release <version>: copy the unpacked release to releases/<version> and point current at it.
# A same-version reinstall removes the old copy before the move (a short window without it).
# ponytail: ln -sfn is unlink + symlink (a moment without `current`); a rename-based swap is not portable to this Mac's tests.
_inst_release() {
  local ver=$1 rel=$RAKIT_ROOT/releases tmp
  { [ ! -e "$RAKIT_ROOT/current" ] || [ -L "$RAKIT_ROOT/current" ]; } || die "$RAKIT_ROOT/current exists and is not a symlink; move it away first"
  # every step checks itself: callers may run this under `||` or `if`, where errexit is off
  mkdir -p "$rel" || die "cannot create $rel"
  chmod 0755 "$RAKIT_ROOT" "$rel" || die "cannot set the mode of $rel"
  if [ "$(cd -P "$RELEASE" && pwd)" != "$(cd -P "$rel" && pwd)/$ver" ]; then
    tmp=$(mktemp -d "$rel/.$ver.XXXXXX") || die "cannot create a directory in $rel"
    [ -n "$tmp" ] && [ -d "$tmp" ] || die "cannot create a directory in $rel"
    { cp -R "$RELEASE/." "$tmp/" && chmod -R go+rX,go-w "$tmp"; } || { rm -rf "$tmp"; die "cannot copy the release to $rel"; }
    rm -rf "${rel:?}/$ver" || { rm -rf "$tmp"; die "cannot replace $rel/$ver"; }
    mv "$tmp" "$rel/$ver" || { rm -rf "$tmp"; die "cannot place $rel/$ver"; }
  fi
  ln -sfn "$rel/$ver" "$RAKIT_ROOT/current" || die "cannot point current at $rel/$ver"
}

rakit_install() (
  # --from-upgrade (rakit upgrade): the release is already copied and current already switched; no preflight, no copy
  from_upgrade=0
  if [ "${1:-}" = --from-upgrade ]; then from_upgrade=1; shift; fi
  [ $# -eq 0 ] || die "usage: rakit install [--from-upgrade]"
  [ "$(id -u)" -eq 0 ] || die "run as root"
  [ -r "$RAKIT_ETC/rakit.env" ] || die "run rakit init first"
  ver=$(head -n 1 "$RELEASE/VERSION" 2>/dev/null) || ver=
  [[ $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$RELEASE/VERSION is missing or not x.y.z"
  dest=$RAKIT_ROOT/releases/$ver
  for f in images/host.tar images/sandbox.tar images/deploy.tar compose.yaml; do
    [ -f "$RELEASE/$f" ] || die "release is incomplete: no $f"
  done

  if [ "$from_upgrade" -eq 0 ]; then
    rakit_preflight || exit 1
    _inst_release "$ver"
  fi
  docker load -i "$dest/images/host.tar" >/dev/null
  (rakit_init)

  norm=$(mktemp)
  trap 'rm -f "$norm"' EXIT
  _rakit_norm "$norm"
  # 0711: the sandbox users only reach ca.pem by its path; nothing else in here is readable for them.
  chmod 0711 "$RAKIT_ETC"
  rakit_render_egress "$norm" "$RAKIT_ETC/egress.env"

  ca=$(rakit_get "$norm" RAKIT_CA_FILE || true)
  if [ -n "$ca" ]; then
    # ca.pem is world-readable: only a certificate bundle goes in, never a key
    openssl x509 -noout -in "$ca" >/dev/null 2>&1 || die "RAKIT_CA_FILE is not a PEM certificate"
    ! grep -q 'PRIVATE KEY' "$ca" || die "RAKIT_CA_FILE contains a private key; refusing to publish it"
    cp "$ca" "$RAKIT_ETC/ca.pem.new"
    chmod 0644 "$RAKIT_ETC/ca.pem.new"
    mv "$RAKIT_ETC/ca.pem.new" "$RAKIT_ETC/ca.pem"
    ca=$RAKIT_ETC/ca.pem
  else
    rm -f "$RAKIT_ETC/ca.pem"
  fi

  host=$(_rakit_host_dir "$dest")
  kata=
  setup() { # <script> [args]: host setup as root; the sandbox users read the images and CA through these paths
    RAKIT_IMAGES_DIR=$dest/images RAKIT_CA_FILE=$ca KATA_TARBALL=$kata \
      RAKIT_DOCKER_MIRROR=$(rakit_get "$norm" RAKIT_DOCKER_MIRROR || true) \
      RAKIT_NUGET_SOURCE=$(rakit_get "$norm" RAKIT_NUGET_SOURCE || true) \
      RAKIT_MAVEN_MIRROR=$(rakit_get "$norm" RAKIT_MAVEN_MIRROR || true) \
      bash "$host/$1" "${@:2}"
  }
  if [ "$(rakit_get "$norm" RAKIT_ISOLATION)" = kata ]; then
    for f in "$dest"/kata/kata-static-*.tar.zst; do [ ! -f "$f" ] || kata=$f; done
    [ -n "$kata" ] || die "release is incomplete: no kata/kata-static-*.tar.zst"
    setup kata/setup-kata-host.sh
  else
    setup setup-sandbox-host.sh bolt-sandbox
  fi
  setup setup-sandbox-host.sh bolt-deploy

  mkdir -p "$RAKIT_ETC/tls"
  chmod 0700 "$RAKIT_ETC/tls"
  rakit_render "$norm" "$RAKIT_ETC/generated" "$dest"

  # Internal TLS with Dex: oauth2-proxy trusts Caddy's root certificate, which exists only after Caddy has started.
  crt=$(rakit_get "$RAKIT_ETC/generated/compose.env" RAKIT_CADDY_ROOT_CRT || true)
  if [ -n "$crt" ] && [ "$crt" != /dev/null ] && ! openssl x509 -noout -in "$crt" >/dev/null 2>&1; then
    [ ! -d "$crt" ] || die "$crt is a directory; remove it and run rakit install again"
    _rakit_compose up -d caddy
    _inst_fetch_root "$crt" "${RAKIT_CA_WAIT:-60}" || die "Caddy did not create its root certificate in time (docker logs rakit-caddy-1)"
  fi
  _rakit_compose up -d --remove-orphans

  printf 'Installed RakIT %s. Next: rakit verify\n' "$ver"
)

# rakit render [out-dir]: regenerate the compose, Caddy and Dex files from rakit.env (default $RAKIT_ETC/generated).
rakit_render_cmd() (
  norm=$(mktemp)
  trap 'rm -f "$norm"' EXIT
  _rakit_norm "$norm"
  rel=$RAKIT_ROOT/current
  [ -d "$rel" ] || rel=$RELEASE
  rakit_render "$norm" "${1:-$RAKIT_ETC/generated}" "$rel"
)

# rakit ca [file]: Caddy's root certificate (public part only) for client machines; stdout without a file argument.
rakit_ca() (
  norm=$(mktemp)
  trap 'rm -f "$norm" "$norm.crt"' EXIT
  _rakit_norm "$norm"
  tls=$(rakit_get "$norm" RAKIT_TLS)
  if [ "$tls" != internal ]; then
    echo "TLS mode is $tls: no internal CA" >&2
    exit 1
  fi
  out=${1:-$norm.crt}
  _inst_fetch_root "$out" 1 || die "cannot read Caddy's root certificate (is RakIT running? try rakit verify)"
  [ $# -gt 0 ] || cat "$out"
)
