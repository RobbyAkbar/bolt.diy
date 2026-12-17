# rakit upgrade <package.tar.gz>. Sourced after install.sh and backup.sh.
# Order: checksums -> newer version -> backup -> release copy -> docker load (3 images) -> current -> install --from-upgrade -> verify.
# Before `current` moves a failure changes nothing (exit 1). After it, the way back is printed: the old release's `rakit restore`.
# The install and verify steps run as separate processes of the NEW release so errexit stays on in them.

# _up_gt <a> <b>: true when version a is greater than b (both x.y.z).
_up_gt() {
  local a1 a2 a3 b1 b2 b3
  IFS=. read -r a1 a2 a3 <<<"$1"
  IFS=. read -r b1 b2 b3 <<<"$2"
  [ "$a1" -gt "$b1" ] || { [ "$a1" -eq "$b1" ] && { [ "$a2" -gt "$b2" ] || { [ "$a2" -eq "$b2" ] && [ "$a3" -gt "$b3" ]; }; }; }
}

# _up_sums <dir>: verify SHA256SUMS inside <dir>; it must list VERSION.
_up_sums() {
  [ -f "$1/SHA256SUMS" ] || { echo "rakit: the package has no SHA256SUMS" >&2; return 1; }
  grep -Eq '[ *](\./)?VERSION$' "$1/SHA256SUMS" || { echo "rakit: SHA256SUMS does not list VERSION" >&2; return 1; }
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$1" && sha256sum -c --quiet SHA256SUMS >/dev/null 2>&1) || return 1
  else
    (cd "$1" && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1) || return 1
  fi
}

# _up_load <as-user|-> <socket|-> <tar>: docker load into the root daemon or into a sandbox/deploy daemon.
_up_load() {
  if [ "$1" = - ]; then
    docker load -i "$3" >/dev/null
  else
    sudo -u "$1" env XDG_RUNTIME_DIR="/run/user/$(id -u "$1")" DOCKER_HOST="unix://$2" docker load -i "$3" >/dev/null
  fi
}

rakit_upgrade() (
  [ $# -eq 1 ] || die "usage: rakit upgrade <package.tar.gz>"
  pkg=$1
  [ "$(id -u)" -eq 0 ] || die "run as root (try: sudo rakit upgrade ...)"
  [ -f "$pkg" ] || { echo "rakit: $pkg is not a file" >&2; exit 1; }
  cur=$RAKIT_ROOT/current
  old=$(head -n 1 "$cur/VERSION" 2>/dev/null) || old=
  [[ $old =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "no installed release at $cur: run rakit install first"

  [ "$(cd -P "$RELEASE" && pwd)" = "$(cd -P "$cur" && pwd)" ] ||
    die "run the upgrade from the installed release: $cur/rakit upgrade <package>"

  work=$(mktemp -d "${RAKIT_TMP:-${TMPDIR:-/var/tmp}}/rakit-upgrade.XXXXXX") || die "cannot create a temporary directory"
  trap 'rm -rf "$work"' EXIT
  tar -xzf "$pkg" -C "$work" || { echo "rakit: cannot unpack $pkg" >&2; exit 1; }
  src=$work
  if [ ! -f "$src/SHA256SUMS" ]; then
    n=0
    for d in "$work"/*/; do
      [ -d "$d" ] || continue
      src=${d%/}
      n=$((n + 1))
    done
    [ "$n" -eq 1 ] || { echo "rakit: the package has no SHA256SUMS" >&2; exit 1; }
  fi
  _up_sums "$src" || { echo "rakit: checksum check failed: the package is damaged or was changed" >&2; exit 1; }
  new=$(head -n 1 "$src/VERSION" 2>/dev/null) || new=
  [[ $new =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "rakit: the package VERSION is not x.y.z" >&2; exit 1; }
  if ! _up_gt "$new" "$old"; then
    echo "rakit: package version $new is not newer than the installed $old" >&2
    exit 1
  fi
  for f in rakit images/host.tar images/sandbox.tar images/deploy.tar compose.yaml; do
    [ -f "$src/$f" ] || { echo "rakit: the package is incomplete: no $f" >&2; exit 1; }
  done

  # 1. backup: no backup, no upgrade
  bout=$work/backup.out
  if ! bash "$RELEASE/rakit" backup --out "${RAKIT_BACKUP_DIR:-/var/backups/rakit}" >"$bout"; then
    echo "rakit: the backup failed; nothing was changed" >&2
    exit 1
  fi
  cat "$bout"
  bfile=$(sed -n 's/^Backup: *//p' "$bout" | head -n 1)
  kfile=$(sed -n 's/^Master key: *//p' "$bout" | head -n 1)
  [ -n "$bfile" ] && [ -n "$kfile" ] || { echo "rakit: cannot read the backup paths; nothing was changed" >&2; exit 1; }

  # 2. new release dir (temp + rename), images into their daemons, then current
  rel=$RAKIT_ROOT/releases
  dest=$rel/$new
  mkdir -p "$rel" || exit 1
  tmp=$(mktemp -d "$rel/.$new.XXXXXX") || { echo "rakit: cannot create a directory in $rel" >&2; exit 1; }
  if ! { cp -R "$src/." "$tmp/" && chmod -R go+rX,go-w "$tmp"; }; then
    rm -rf "$tmp"
    echo "rakit: cannot copy the package to $rel" >&2
    exit 1
  fi
  rm -rf "${rel:?}/$new"
  mv "$tmp" "$dest" || { rm -rf "$tmp"; echo "rakit: cannot place $dest" >&2; exit 1; }

  norm=$work/norm
  _rakit_norm "$norm" || { rm -rf "$dest"; exit 1; }
  iso=$(rakit_get "$norm" RAKIT_ISOLATION) || { rm -rf "$dest"; die "cannot read RAKIT_ISOLATION"; }
  hostenv=${RAKIT_HOST_ENV_DIR:-/etc}
  if [ "$iso" = kata ]; then
    ssock=${RAKIT_VM_SOCKET:-/run/bolt-vm-docker/docker.sock}
    suser=root
  else
    ssock=$(_hostenv "$hostenv/bolt-sandbox.env" RUNTIME_DOCKER_SOCKET_HOST)
    suser=bolt-sandbox
  fi
  dsock=$(_hostenv "$hostenv/bolt-deploy.env" RUNTIME_DOCKER_SOCKET_HOST)
  load_ok=1
  _up_load - - "$dest/images/host.tar" || load_ok=0
  if [ "$load_ok" -eq 1 ]; then
    if [ "$suser" = root ]; then docker -H "unix://$ssock" load -i "$dest/images/sandbox.tar" >/dev/null || load_ok=0
    else _up_load "$suser" "$ssock" "$dest/images/sandbox.tar" || load_ok=0; fi
  fi
  if [ "$load_ok" -eq 1 ]; then _up_load bolt-deploy "$dsock" "$dest/images/deploy.tar" || load_ok=0; fi
  if [ "$load_ok" -ne 1 ]; then
    rm -rf "$dest"
    echo "rakit: loading the images failed; the installed release $old is unchanged (backup: $bfile)" >&2
    exit 1
  fi
  ln -sfn "$dest" "$cur" || { rm -rf "$dest"; echo "rakit: cannot switch current" >&2; exit 1; }

  back() { # <step>
    echo "rakit: Upgrade failed at $1. To go back: $rel/$old/rakit restore $bfile --master-key $kfile" >&2
    # after a failed verify the new version is installed and running: a check may fail for a reason that breaks nothing
    [ "$1" != verify ] || echo "rakit: If RakIT works anyway, nothing needs doing; restore only a broken system." >&2
    exit 1
  }
  bash "$dest/rakit" install --from-upgrade || back install
  bash "$dest/rakit" verify || back verify
  printf 'Upgraded %s to %s\n' "$old" "$new"
)
