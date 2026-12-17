# Offline helpers sourced (`.`) by setup-sandbox-host.sh and kata/setup-kata-host.sh. POSIX sh.
# Caller sets HOST_DIR (this directory) first. RAKIT_RUN, if set, is a command prefix (word-split on purpose)
# that runs docker as another user; the setup scripts use it for the rootless daemon.

# need_pkgs <pkg>...: apt-get install only what dpkg does not already know.
need_pkgs() {
  _missing=
  for _p in "$@"; do dpkg -s "$_p" >/dev/null 2>&1 || _missing="$_missing $_p"; done
  # shellcheck disable=SC2086
  [ -z "$_missing" ] || apt-get install -y $_missing
}

# sandbox_image <docker-host> <images-dir-or-empty>: packaged tarball when the directory exists, else build
# from ../image; then bake the site layer as bolt-sandbox:site.
sandbox_image() {
  if [ -n "${2:-}" ] && [ ! -d "$2" ]; then
    echo "RAKIT_IMAGES_DIR is not a directory: $2" >&2
    return 1
  fi
  if [ -n "${2:-}" ] && [ -d "$2" ]; then
    ${RAKIT_RUN:-} env DOCKER_HOST="$1" docker load -i "$2/sandbox.tar"
    _base=bolt-sandbox:$(cat "$2/../VERSION")
  else
    ${RAKIT_RUN:-} env DOCKER_HOST="$1" docker build -q -t bolt-sandbox:latest "$HOST_DIR/../image" >/dev/null
    _base=bolt-sandbox:latest
  fi
  site_image "$1" "$_base"
}

# site_image <docker-host> <base>: sudo-style runners drop the environment, so pass the site variables on.
site_image() {
  ${RAKIT_RUN:-} env DOCKER_HOST="$1" RAKIT_CA_FILE="${RAKIT_CA_FILE:-}" RAKIT_NUGET_SOURCE="${RAKIT_NUGET_SOURCE:-}" \
    RAKIT_MAVEN_MIRROR="${RAKIT_MAVEN_MIRROR:-}" sh "$HOST_DIR/build-site-image.sh" "$2" bolt-sandbox:site
}

# deploy_images <docker-host> <images-dir-or-empty>
deploy_images() {
  [ -n "${2:-}" ] && [ -f "$2/deploy.tar" ] || return 0
  ${RAKIT_RUN:-} env DOCKER_HOST="$1" docker load -i "$2/deploy.tar"
}

# probe_image <docker-host>: online installs (no package) pull the image verify-sandbox-host.sh probes with, since
# verify no longer pulls it. The name is read from that script, like build-package.sh does. A failed pull only warns:
# verify then reports the missing image.
probe_image() {
  _img=$(sed -n 's/^PROBE_IMAGE=//p' "$HOST_DIR/verify-sandbox-host.sh" | head -n 1)
  [ -n "$_img" ] || { echo "no PROBE_IMAGE line in $HOST_DIR/verify-sandbox-host.sh" >&2; return 1; }
  ${RAKIT_RUN:-} env DOCKER_HOST="$1" docker image inspect "$_img" >/dev/null 2>&1 && return 0
  ${RAKIT_RUN:-} env DOCKER_HOST="$1" docker pull -q "$_img" >/dev/null ||
    echo "WARN: could not pull $_img; verify-sandbox-host.sh needs it" >&2
}

# rootless_daemon_json <pool> <mirror-or-empty>
rootless_daemon_json() {
  _m=
  [ -z "${2:-}" ] || _m=", \"registry-mirrors\": [\"$2\"]"
  printf '{ "default-address-pools": [{ "base": "%s", "size": 24 }]%s }' "$1" "$_m"
}
