# rakit backup / restore. Sourced after common.sh, config.sh, render.sh, init.sh and install.sh.
# Archive: MANIFEST, etc/ (rakit.env without the master key, tls/, ca.pem, egress.env, generated/caddy-root.crt) and
# volumes/{compose/<name>,sandbox,deploy}. The stack and the sandbox daemons are stopped while tar runs and always restarted.
# Test hook: when RAKIT_STATE is not /var/lib/rakit the volume directories are $RAKIT_STATE/volumes/{compose/<name>,sandbox,deploy}.
# Every step checks itself: these functions run under `||`, `if` and `$(...)`, where errexit is off.

_BK_COMPOSE_VOLS="bolt-usage-d1 bolt-history-r2 dex-data caddy-data"

# _bk_vol <compose NAME | sandbox | deploy> <isolation>: the directory holding that volume data on this host.
_bk_vol() {
  local home
  if [ "$RAKIT_STATE" != /var/lib/rakit ]; then
    case $1 in
      compose) printf '%s/volumes/compose/%s' "$RAKIT_STATE" "$2" ;;
      *) printf '%s/volumes/%s' "$RAKIT_STATE" "$1" ;;
    esac
    return 0
  fi
  case $1 in
    compose) printf '%s/volumes/rakit_%s/_data' "${RAKIT_DOCKER_ROOT:-/var/lib/docker}" "$2" ;;
    sandbox)
      if [ "$2" = kata ]; then printf '/var/lib/bolt-vm-docker/volumes'; return 0; fi
      home=$(getent passwd bolt-sandbox | cut -d: -f6) && [ -n "$home" ] || return 1
      printf '%s/.local/share/docker/volumes' "$home"
      ;;
    deploy)
      home=$(getent passwd bolt-deploy | cut -d: -f6) && [ -n "$home" ] || return 1
      printf '%s/.local/share/docker/volumes' "$home"
      ;;
  esac
}

# _bk_daemons <stop|start> <isolation>: the sandbox and deploy Docker daemons (rootless users, or the Kata daemon).
_bk_daemons() {
  local act=$1 iso=$2 u uid rc=0 users=bolt-deploy
  [ "$iso" = kata ] || users="bolt-sandbox bolt-deploy"
  for u in $users; do
    uid=$(id -u "$u") || { rc=1; continue; }
    sudo -u "$u" env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user "$act" docker || rc=1
  done
  if [ "$iso" = kata ]; then systemctl "$act" bolt-vm-docker || rc=1; fi
  return "$rc"
}

# _bk_manifest <archive> <key>: a MANIFEST value, read as data; fails when the archive or the field is bad.
_bk_manifest() {
  local m v
  m=$(tar -xzOf "$1" MANIFEST 2>/dev/null) || return 1
  v=$(printf '%s\n' "$m" | sed -n "s/^$2=//p" | head -n 1)
  [ -n "$v" ] || return 1
  printf '%s' "$v"
}

# State shared with _bk_finish (the EXIT trap of the backup and restore subshells).
_bk_stopped=0 # daemons stopped: start them again
_bk_resume=0  # compose stopped: `compose start` again
_bk_iso=runc
_bk_tmp=
_bk_norm=
_bk_destructive=0

_bk_finish() {
  local rc=$?
  trap - EXIT
  if [ "$_bk_stopped" -eq 1 ]; then
    _bk_daemons start "$_bk_iso" || { echo "rakit: could not start the sandbox daemons again: check systemctl" >&2; rc=1; }
  fi
  if [ "$_bk_resume" -eq 1 ]; then
    _rakit_compose start || { echo "rakit: could not start the stack again: run rakit verify" >&2; rc=1; }
  fi
  if [ "$_bk_destructive" -eq 1 ] && [ "$rc" -ne 0 ]; then
    echo "rakit: RESTORE DID NOT COMPLETE: data may be partly restored and the stack is left stopped. Run the restore again from the same backup." >&2
  fi
  [ -z "$_bk_tmp" ] || rm -rf "$_bk_tmp"
  [ -z "$_bk_norm" ] || rm -f "$_bk_norm"
  exit "$rc"
}

# _bk_stop: stop compose (skipped when there is no generated compose.env), then the daemons.
_bk_stop() {
  if [ -f "$RAKIT_ETC/generated/compose.env" ]; then
    _bk_resume=1
    _rakit_compose stop || return 1
  fi
  _bk_stopped=1
  _bk_daemons stop "$_bk_iso" || return 1
}

rakit_backup() (
  out=${RAKIT_BACKUP_DIR:-/var/backups/rakit}
  while [ $# -gt 0 ]; do
    case $1 in
      --out)
        [ $# -ge 2 ] || die "usage: rakit backup [--out DIR]"
        out=$2
        shift 2
        ;;
      *) die "usage: rakit backup [--out DIR]" ;;
    esac
  done
  [ "$(id -u)" -eq 0 ] || die "run as root"
  ver=$(head -n 1 "$RELEASE/VERSION" 2>/dev/null) || ver=
  [[ $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$RELEASE/VERSION is missing or not x.y.z"
  _bk_norm=$(mktemp) || die "cannot create a temporary file"
  trap '_bk_finish' EXIT
  _rakit_norm "$_bk_norm" || exit 2
  _bk_iso=$(rakit_get "$_bk_norm" RAKIT_ISOLATION) || exit 1
  domain=$(rakit_get "$_bk_norm" RAKIT_DOMAIN) || exit 1
  key=$(rakit_get "$_bk_norm" SECRETS_ENCRYPTION_KEY) || exit 1
  [ -n "$key" ] || die "SECRETS_ENCRYPTION_KEY is empty in rakit.env"

  umask 077
  mkdir -p "$out" || { echo "rakit: cannot create $out" >&2; exit 1; }
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  base=$ver-$ts
  archive=$out/rakit-backup-$base.tar.gz
  keyfile=$out/rakit-masterkey-$base.txt
  _bk_tmp=$(mktemp -d "$out/.backup.XXXXXX") || { echo "rakit: cannot create a temporary directory in $out" >&2; exit 1; }
  stage=$_bk_tmp/stage
  mkdir -p "$stage/etc" "$stage/volumes/compose" || exit 1

  # sources: links in the stage (tar -h follows them) and the sizes to check
  srcs=
  for n in $_BK_COMPOSE_VOLS; do
    d=$(_bk_vol compose "$n") || exit 1
    if [ -d "$d" ]; then
      ln -s "$d" "$stage/volumes/compose/$n" || exit 1
      srcs="$srcs $d"
    fi
  done
  for w in sandbox deploy; do
    d=$(_bk_vol "$w" "$_bk_iso") || { echo "rakit: cannot find the $w volume directory" >&2; exit 1; }
    if [ -d "$d" ]; then
      ln -s "$d" "$stage/volumes/$w" || exit 1
      srcs="$srcs $d"
    fi
  done

  # etc/: the master key stays out of the archive
  awk '/^SECRETS_ENCRYPTION_KEY=/ { print "SECRETS_ENCRYPTION_KEY="; next } { print }' "$RAKIT_ETC/rakit.env" >"$stage/etc/rakit.env" || exit 1
  if [ -d "$RAKIT_ETC/tls" ]; then cp -Rp "$RAKIT_ETC/tls" "$stage/etc/tls" || exit 1; fi
  for f in ca.pem egress.env generated/caddy-root.crt; do
    if [ -f "$RAKIT_ETC/$f" ]; then
      mkdir -p "$stage/etc/$(dirname "$f")" && cp -p "$RAKIT_ETC/$f" "$stage/etc/$f" || exit 1
    fi
  done
  printf 'version=%s\ncreated=%s\nisolation=%s\ndomain=%s\n' "$ver" "$ts" "$_bk_iso" "$domain" >"$stage/MANIFEST" || exit 1

  # space: the sources (uncompressed, so a safe upper bound) against what the destination has
  need=0
  for d in $srcs "$RAKIT_ETC"; do
    kb=$(du -sk "$d" 2>/dev/null | awk '{print $1}') || kb=0
    need=$((need + ${kb:-0}))
  done
  have=$(df -Pk "$out" | awk 'NR==2 {print $4}')
  [[ $have =~ ^[0-9]+$ ]] || { echo "rakit: cannot read the free space of $out" >&2; exit 1; }
  if [ "$need" -gt "$have" ]; then
    echo "rakit: not enough space in $out: need about $need KB, have $have KB. Nothing was stopped." >&2
    exit 1
  fi

  # the key file first: a backup without its key is not worth keeping
  printf 'SECRETS_ENCRYPTION_KEY=%s\n' "$key" >"$keyfile.partial" && mv "$keyfile.partial" "$keyfile" || { rm -f "$keyfile.partial"; exit 1; }
  if ! _bk_stop; then
    rm -f "$keyfile"
    echo "rakit: backup failed: could not stop the stack" >&2
    exit 1
  fi
  if ! tar --numeric-owner -czhf "$archive.partial" -C "$stage" MANIFEST etc volumes || ! mv "$archive.partial" "$archive"; then
    rm -f "$archive.partial" "$archive" "$keyfile"
    echo "rakit: backup failed: tar did not finish; no files were kept" >&2
    exit 1
  fi
  # start everything again before reporting success (the EXIT trap does the same on any failure above)
  if _bk_daemons start "$_bk_iso"; then _bk_stopped=0; else exit 1; fi
  if [ "$_bk_resume" -eq 1 ]; then
    if _rakit_compose start; then _bk_resume=0; else exit 1; fi
  fi
  printf 'Backup:     %s\nMaster key: %s\n' "$archive" "$keyfile"
  echo "Keep the master key file apart from the backup: without it the stored API keys cannot be read after a restore."
)

# rakit restore <backup> (--master-key FILE | --without-master-key)
rakit_restore() (
  usage="usage: rakit restore <backup> (--master-key FILE | --without-master-key)"
  archive=
  keysrc=
  nokey=0
  while [ $# -gt 0 ]; do
    case $1 in
      --master-key)
        [ $# -ge 2 ] || die "$usage"
        keysrc=$2
        shift 2
        ;;
      --without-master-key)
        nokey=1
        shift
        ;;
      -*) die "$usage" ;;
      *)
        [ -z "$archive" ] || die "$usage"
        archive=$1
        shift
        ;;
    esac
  done
  [ -n "$archive" ] || die "$usage"
  if [ -n "$keysrc" ] && [ "$nokey" -eq 1 ]; then die "choose --master-key FILE or --without-master-key, not both"; fi
  if [ -z "$keysrc" ] && [ "$nokey" -eq 0 ]; then die "choose --master-key FILE or --without-master-key"; fi
  [ "$(id -u)" -eq 0 ] || die "run as root"
  ver=$(head -n 1 "$RELEASE/VERSION" 2>/dev/null) || ver=
  [[ $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$RELEASE/VERSION is missing or not x.y.z"

  [ -f "$archive" ] || { echo "rakit: $archive is not a file" >&2; exit 1; }
  bver=$(_bk_manifest "$archive" version) || { echo "rakit: $archive is not a RakIT backup (no readable MANIFEST)" >&2; exit 1; }
  [[ $bver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "rakit: the backup MANIFEST has no valid version" >&2; exit 1; }
  if [ "$bver" != "$ver" ]; then
    echo "rakit: backup is $bver, this release is $ver: run the restore from the $bver release" >&2
    exit 1
  fi
  _bk_iso=$(_bk_manifest "$archive" isolation) || { echo "rakit: the backup MANIFEST has no isolation" >&2; exit 1; }
  case $_bk_iso in runc | kata) ;; *) echo "rakit: the backup MANIFEST has an unknown isolation" >&2; exit 1 ;; esac

  key=
  if [ -n "$keysrc" ]; then
    { [ -f "$keysrc" ] && [ -r "$keysrc" ]; } || { echo "rakit: cannot read the master key file $keysrc" >&2; exit 1; }
    key=$(sed -n 's/^SECRETS_ENCRYPTION_KEY=//p' "$keysrc" | head -n 1)
    [[ $key =~ ^[A-Za-z0-9+/]{43}=$ ]] || { echo "rakit: $keysrc has no valid SECRETS_ENCRYPTION_KEY line" >&2; exit 1; }
  fi

  # extract first: a bad archive is found before anything is touched
  _bk_tmp=$(mktemp -d "${RAKIT_TMP:-${TMPDIR:-/var/tmp}}/rakit-restore.XXXXXX") || { echo "rakit: cannot create a temporary directory" >&2; exit 1; }
  trap '_bk_finish' EXIT
  chmod 0700 "$_bk_tmp" || exit 1
  tar --numeric-owner -xzf "$archive" -C "$_bk_tmp" || { echo "rakit: cannot read $archive; nothing was changed" >&2; exit 1; }
  [ -f "$_bk_tmp/etc/rakit.env" ] || { echo "rakit: the backup holds no etc/rakit.env; nothing was changed" >&2; exit 1; }

  _bk_stop || { echo "rakit: could not stop the stack; nothing was changed" >&2; exit 1; }
  _bk_resume=0 # from here on a failure leaves the stack stopped (data may be half restored)
  _bk_destructive=1

  restore_dir() { # <source> <dest>
    mkdir -p "$2" || return 1
    find "$2" -mindepth 1 -delete || return 1
    cp -a "$1/." "$2/" || return 1
  }
  for n in $_BK_COMPOSE_VOLS; do
    if [ -d "$_bk_tmp/volumes/compose/$n" ]; then
      d=$(_bk_vol compose "$n") || exit 1
      restore_dir "$_bk_tmp/volumes/compose/$n" "$d" || exit 1
    fi
  done
  for w in sandbox deploy; do
    if [ -d "$_bk_tmp/volumes/$w" ]; then
      d=$(_bk_vol "$w" "$_bk_iso") || exit 1
      restore_dir "$_bk_tmp/volumes/$w" "$d" || exit 1
    fi
  done

  # etc/
  umask 077
  mkdir -p "$RAKIT_ETC" || exit 1
  draft=$RAKIT_ETC/.rakit.env.restore
  if [ -n "$key" ]; then
    K=$key awk '/^SECRETS_ENCRYPTION_KEY=/ { print "SECRETS_ENCRYPTION_KEY=" ENVIRON["K"]; done=1; next } { print } END { if (!done) print "SECRETS_ENCRYPTION_KEY=" ENVIRON["K"] }' \
      "$_bk_tmp/etc/rakit.env" >"$draft" || { rm -f "$draft"; exit 1; }
  else
    cp "$_bk_tmp/etc/rakit.env" "$draft" || { rm -f "$draft"; exit 1; }
  fi
  if ! { chmod 0600 "$draft" && mv "$draft" "$RAKIT_ETC/rakit.env"; }; then rm -f "$draft"; exit 1; fi
  if [ -d "$_bk_tmp/etc/tls" ]; then
    rm -rf "$RAKIT_ETC/tls" || exit 1
    cp -Rp "$_bk_tmp/etc/tls" "$RAKIT_ETC/tls" || exit 1
    chmod 0700 "$RAKIT_ETC/tls" || exit 1
  fi
  for f in ca.pem egress.env generated/caddy-root.crt; do
    if [ -f "$_bk_tmp/etc/$f" ]; then
      mkdir -p "$RAKIT_ETC/$(dirname "$f")" && cp -p "$_bk_tmp/etc/$f" "$RAKIT_ETC/$f" || exit 1
    fi
  done
  if [ -z "$key" ]; then
    echo "rakit: restored without the master key: stored API keys are unreadable and have to be entered again" >&2
    (rakit_init) || exit 1 # fills the empty SECRETS_ENCRYPTION_KEY with a new key
  fi

  _inst_release "$ver" || exit 1
  _bk_norm=$(mktemp) || exit 1
  _rakit_norm "$_bk_norm" || exit 1
  rakit_render "$_bk_norm" "$RAKIT_ETC/generated" "$RAKIT_ROOT/releases/$ver" || exit 1
  _bk_daemons start "$_bk_iso" || exit 1
  _bk_stopped=0
  _rakit_compose up -d --remove-orphans || exit 1
  _bk_destructive=0
  printf 'Restored. Next: rakit verify\n'
)
