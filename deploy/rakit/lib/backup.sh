# rakit backup / restore. Sourced after common.sh, config.sh, render.sh, init.sh and install.sh.
# Archive: MANIFEST, etc/ (rakit.env without the master key, tls/, ca.pem, egress.env, generated/caddy-root.crt) and
# volumes/{compose/<name>,sandbox,deploy}. The stack and the sandbox daemons are stopped while tar runs and always restarted.
# Test hook: when RAKIT_STATE is not /var/lib/rakit the volume directories are $RAKIT_STATE/volumes/{compose/<name>,sandbox,deploy}.
# Every step checks itself: these functions run under `||`, `if` and `$(...)`, where errexit is off.

_BK_CORE_VOLS="bolt-usage-d1 bolt-history-r2 caddy-data"
_BK_PLACEHOLDER_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= # only used to validate a draft config

# _bk_vol <compose NAME | sandbox | deploy> <isolation>: the directory holding that volume data on this host.
# Compose volumes are asked from Docker (`docker volume inspect`), not guessed from a data-root. Fails when it cannot say.
_bk_vol() {
  local home mp
  if [ "$RAKIT_STATE" != /var/lib/rakit ]; then
    case $1 in
      compose) printf '%s/volumes/compose/%s' "$RAKIT_STATE" "$2" ;;
      *) printf '%s/volumes/%s' "$RAKIT_STATE" "$1" ;;
    esac
    return 0
  fi
  case $1 in
    compose)
      mp=$(docker volume inspect -f '{{.Mountpoint}}' "rakit_$2") || return 1
      [ -n "$mp" ] || return 1
      printf '%s' "$mp"
      ;;
    sandbox)
      if [ "$2" = kata ]; then printf '/var/lib/bolt-vm-docker/volumes'; return 0; fi
      home=$(getent passwd bolt-sandbox | cut -d: -f6) || return 1
      [ -n "$home" ] || return 1
      printf '%s/.local/share/docker/volumes' "$home"
      ;;
    deploy)
      home=$(getent passwd bolt-deploy | cut -d: -f6) || return 1
      [ -n "$home" ] || return 1
      printf '%s/.local/share/docker/volumes' "$home"
      ;;
  esac
}

# _bk_safe_names <tar flags...>: fail when the archive has an absolute member name or a ".." component.
_bk_safe_names() {
  local names
  names=$(tar -t "$@") || return 1
  printf '%s\n' "$names" | awk '/^\// || /(^|\/)\.\.(\/|$)/ { bad = 1 } END { exit bad }'
}

# _bk_plain_members <tar options>: every member is a regular file or a directory. The type is the first character of
# `tar -tv` (GNU tar and bsdtar alike): a link, device or fifo there could point the copy into / later.
_bk_plain_members() {
  local list
  list=$(tar -tv "$@") || return 1
  printf '%s\n' "$list" | awk 'NF && substr($0, 1, 1) != "-" && substr($0, 1, 1) != "d" { bad = 1 } END { exit bad }'
}

# _bk_file_ok <path>: the restore brings it back (etc/tls/*, etc/ca.pem from the backup) or this host already has it.
_bk_file_ok() {
  case $1 in
    "$RAKIT_ETC"/tls/*)
      # the archive's tls folder replaces the host's: a path missing from it is missing after the restore too
      if [ -d "$_bk_tmp/etc/tls" ]; then [ -f "$_bk_tmp/etc/${1#"$RAKIT_ETC"/}" ]; return; fi
      ;;
  esac
  case $1 in
    "$RAKIT_ETC"/ca.pem) [ ! -f "$_bk_tmp/etc/${1#"$RAKIT_ETC"/}" ] || return 0 ;;
  esac
  [ -f "$1" ] && [ -r "$1" ]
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
    echo "rakit: RESTORE DID NOT COMPLETE: data may be partly restored. The containers are left STOPPED on purpose (only the sandbox daemons were started again). Fix the cause and run the restore again from the same backup." >&2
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
  [ "$(id -u)" -eq 0 ] || die "run as root (try: sudo rakit backup)"
  ver=$(head -n 1 "$RELEASE/VERSION" 2>/dev/null) || ver=
  [[ $ver =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$RELEASE/VERSION is missing or not x.y.z"
  _bk_norm=$(mktemp) || die "cannot create a temporary file"
  trap '_bk_finish' EXIT
  _rakit_norm "$_bk_norm"
  _bk_iso=$(rakit_get "$_bk_norm" RAKIT_ISOLATION) || die "cannot read RAKIT_ISOLATION"
  domain=$(rakit_get "$_bk_norm" RAKIT_DOMAIN) || die "cannot read RAKIT_DOMAIN"
  idp=$(rakit_get "$_bk_norm" RAKIT_IDP) || die "cannot read RAKIT_IDP"
  key=$(rakit_get "$_bk_norm" SECRETS_ENCRYPTION_KEY) || die "cannot read SECRETS_ENCRYPTION_KEY"
  [ -n "$key" ] || die "SECRETS_ENCRYPTION_KEY is empty in rakit.env"

  umask 077
  mkdir -p "$out" || die "cannot create $out"
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  base=$ver-$ts
  archive=$out/rakit-backup-$base.tar.gz
  keyfile=$out/rakit-masterkey-$base.txt
  _bk_tmp=$(mktemp -d "$out/.backup.XXXXXX") || die "cannot create a temporary directory in $out"
  stage=$_bk_tmp/stage
  mkdir -p "$stage/etc" "$stage/volumes/compose" || die "cannot create $stage"

  # Every expected volume must be there: a missing one is an error before anything is stopped.
  vols="$_BK_CORE_VOLS"
  [ "$idp" != dex ] || vols="$vols dex-data"
  names=
  srcs=
  for n in $vols; do
    d=$(_bk_vol compose "$n") || die "cannot find the Docker volume rakit_$n (is RakIT installed and was it started?)"
    [ -d "$d" ] || die "the data of volume $n is missing: $d"
    srcs="$srcs
c:$n:$d"
    names="$names,$n"
  done
  for w in sandbox deploy; do
    d=$(_bk_vol "$w" "$_bk_iso") || die "cannot find the $w volume directory"
    [ -d "$d" ] || die "the $w volume directory is missing: $d"
    srcs="$srcs
$w:$w:$d"
    names="$names,$w"
  done
  names=${names#,}

  # etc/: the master key stays out of the archive
  awk '/^SECRETS_ENCRYPTION_KEY=/ { print "SECRETS_ENCRYPTION_KEY="; next } { print }' "$RAKIT_ETC/rakit.env" >"$stage/etc/rakit.env" || die "cannot copy rakit.env"
  if [ -d "$RAKIT_ETC/tls" ]; then
    # dereferenced (-L): the archive holds only regular files and directories, which restore insists on.
    # "/." also copies the contents when tls itself is a symlink to a directory. A dangling link makes cp fail.
    mkdir -p "$stage/etc/tls" || die "cannot create tls/ in the stage"
    cp -RLp "$RAKIT_ETC/tls/." "$stage/etc/tls" || die "cannot copy tls/ (a broken symlink in $RAKIT_ETC/tls?)"
    [ -z "$(find "$stage/etc/tls" ! -type f ! -type d)" ] || die "tls/ holds a link to something other than a file or a directory"
  fi
  for f in ca.pem egress.env generated/caddy-root.crt; do
    if [ -f "$RAKIT_ETC/$f" ]; then
      mkdir -p "$stage/etc/$(dirname "$f")" || die "cannot create a directory in the stage"
      cp -p "$RAKIT_ETC/$f" "$stage/etc/$f" || die "cannot copy $f"
    fi
  done
  printf 'version=%s\ncreated=%s\nisolation=%s\ndomain=%s\nvolumes=%s\n' "$ver" "$ts" "$_bk_iso" "$domain" "$names" >"$stage/MANIFEST" || die "cannot write MANIFEST"

  # space: the sources are copied once into the stage (nested tars) and once compressed into the archive
  need=0
  for line in $srcs; do
    d=${line#*:}
    d=${d#*:}
    kb=$(du -sk "$d" 2>/dev/null | awk '{print $1}') || kb=0
    need=$((need + ${kb:-0}))
  done
  kb=$(du -sk "$RAKIT_ETC" 2>/dev/null | awk '{print $1}') || kb=0
  need=$(((need * 2) + ${kb:-0}))
  have=$(df -Pk "$out" | awk 'NR==2 {print $4}')
  [[ $have =~ ^[0-9]+$ ]] || die "cannot read the free space of $out"
  if [ "$need" -gt "$have" ]; then
    echo "rakit: not enough space in $out: need about $need KB, have $have KB. Nothing was stopped." >&2
    exit 1
  fi

  # the key file first: a backup without its key is not worth keeping
  printf 'SECRETS_ENCRYPTION_KEY=%s\n' "$key" >"$keyfile.partial" && mv "$keyfile.partial" "$keyfile" || { rm -f "$keyfile.partial"; die "cannot write the master key file"; }
  if ! _bk_stop; then
    rm -f "$keyfile"
    echo "rakit: backup failed: could not stop the stack" >&2
    exit 1
  fi
  # One tar per volume, never following symlinks (a link in volume data must stay a link and never pull in other files).
  ok=1
  for line in $srcs; do
    kind=${line%%:*}
    rest=${line#*:}
    n=${rest%%:*}
    d=${rest#*:}
    if [ "$kind" = c ]; then dst=$stage/volumes/compose/$n.tar; else dst=$stage/volumes/$n.tar; fi
    tar --numeric-owner -C "$d" -cf "$dst" . || { ok=0; break; }
  done
  if [ "$ok" -ne 1 ] || ! tar --numeric-owner -czf "$archive.partial" -C "$stage" MANIFEST etc volumes || ! mv "$archive.partial" "$archive"; then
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
  [ "$(id -u)" -eq 0 ] || die "run as root (try: sudo rakit restore ...)"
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
  vols=$(_bk_manifest "$archive" volumes) || { echo "rakit: the backup MANIFEST lists no volumes" >&2; exit 1; }
  vols=$(printf '%s' "$vols" | tr ',' ' ')
  for need in $_BK_CORE_VOLS sandbox deploy; do
    case " $vols " in *" $need "*) ;; *) echo "rakit: the backup does not hold the volume $need: refusing to restore a partial backup" >&2; exit 1 ;; esac
  done
  for n in $vols; do
    [[ $n =~ ^[A-Za-z0-9_-]+$ ]] || { echo "rakit: the backup MANIFEST has a bad volume name" >&2; exit 1; }
  done

  key=
  if [ -n "$keysrc" ]; then
    { [ -f "$keysrc" ] && [ -r "$keysrc" ]; } || { echo "rakit: cannot read the master key file $keysrc" >&2; exit 1; }
    key=$(sed -n 's/^SECRETS_ENCRYPTION_KEY=//p' "$keysrc" | head -n 1)
    [[ $key =~ ^[A-Za-z0-9+/]{43}=$ ]] || { echo "rakit: $keysrc has no valid SECRETS_ENCRYPTION_KEY line" >&2; exit 1; }
  fi

  # extract first and check everything: a bad archive is found before anything is touched
  _bk_safe_names -zf "$archive" || { echo "rakit: $archive has an absolute or '..' member name; refusing it" >&2; exit 1; }
  _bk_plain_members -zf "$archive" || { echo "rakit: $archive has a member that is not a regular file or directory; refusing it" >&2; exit 1; }
  _bk_tmp=$(mktemp -d "${RAKIT_TMP:-${TMPDIR:-/var/tmp}}/rakit-restore.XXXXXX") || die "cannot create a temporary directory"
  trap '_bk_finish' EXIT
  chmod 0700 "$_bk_tmp" || die "cannot protect $_bk_tmp"
  tar --numeric-owner -xzf "$archive" -C "$_bk_tmp" || { echo "rakit: cannot read $archive; nothing was changed" >&2; exit 1; }
  [ -f "$_bk_tmp/etc/rakit.env" ] || { echo "rakit: the backup holds no etc/rakit.env; nothing was changed" >&2; exit 1; }

  # the config that will be restored must be valid (checked with a stand-in key when the real one is not given)
  draft=$_bk_tmp/rakit.env.new
  K=${key:-$_BK_PLACEHOLDER_KEY} awk '/^SECRETS_ENCRYPTION_KEY=/ { print "SECRETS_ENCRYPTION_KEY=" ENVIRON["K"]; done=1; next } { print } END { if (!done) print "SECRETS_ENCRYPTION_KEY=" ENVIRON["K"] }' \
    "$_bk_tmp/etc/rakit.env" >"$draft" || die "cannot prepare rakit.env"
  cfgerr=$(RAKIT_CONFIG_NOFILES=1 rakit_config "$draft" 2>&1 >"$_bk_tmp/norm") || { echo "rakit: the backup's rakit.env is not valid ($cfgerr); nothing was changed" >&2; exit 1; }
  # Files the config names outside the backup (a provided certificate elsewhere, the original RAKIT_CA_FILE) must be on
  # this host already: found missing after the stop, the volumes would be wiped and the install would fail.
  need=$(rakit_get "$_bk_tmp/norm" RAKIT_CA_FILE || true)
  if [ "$(rakit_get "$_bk_tmp/norm" RAKIT_TLS || true)" = provided ]; then
    need="$need $(rakit_get "$_bk_tmp/norm" RAKIT_TLS_CERT || true) $(rakit_get "$_bk_tmp/norm" RAKIT_TLS_KEY || true)"
  fi
  for f in $need; do # config paths are letters, digits and _ . / - only: no splitting surprises
    _bk_file_ok "$f" || { echo "rakit: the backup's rakit.env names $f, which is neither in the backup nor readable here: copy it to this host first; nothing was changed" >&2; exit 1; }
  done
  if [ -z "$key" ]; then cp "$_bk_tmp/etc/rakit.env" "$draft" || die "cannot prepare rakit.env"; fi

  # every volume: a safe nested tar and a destination Docker can name
  dests=
  for n in $vols; do
    if [ -f "$_bk_tmp/volumes/compose/$n.tar" ]; then
      t=$_bk_tmp/volumes/compose/$n.tar
      d=$(_bk_vol compose "$n") || { echo "rakit: cannot find the Docker volume rakit_$n (run rakit install first); nothing was changed" >&2; exit 1; }
    elif [ -f "$_bk_tmp/volumes/$n.tar" ] && { [ "$n" = sandbox ] || [ "$n" = deploy ]; }; then
      t=$_bk_tmp/volumes/$n.tar
      d=$(_bk_vol "$n" "$_bk_iso") || { echo "rakit: cannot find the $n volume directory; nothing was changed" >&2; exit 1; }
    else
      echo "rakit: the backup lacks the data of volume $n; nothing was changed" >&2
      exit 1
    fi
    _bk_safe_names -f "$t" || { echo "rakit: the data of volume $n has an absolute or '..' member name; refusing it" >&2; exit 1; }
    dests="$dests
$t:$d"
  done

  _bk_stop || { echo "rakit: could not stop the stack; nothing was changed" >&2; exit 1; }
  _bk_resume=0 # from here on a failure leaves the stack stopped (data may be half restored)
  _bk_destructive=1

  # empty each volume, then unpack its tar; symlinks stay symlinks, owners stay as archived (rootless uid maps)
  for line in $dests; do
    t=${line%%:*}
    d=${line#*:}
    mkdir -p "$d" || exit 1
    find "$d" -mindepth 1 -delete || exit 1
    tar --numeric-owner -xpf "$t" -C "$d" || exit 1
  done

  # etc/
  umask 077
  mkdir -p "$RAKIT_ETC" || exit 1
  if ! { chmod 0600 "$draft" && cp -p "$draft" "$RAKIT_ETC/.rakit.env.restore" && mv "$RAKIT_ETC/.rakit.env.restore" "$RAKIT_ETC/rakit.env"; }; then
    rm -f "$RAKIT_ETC/.rakit.env.restore"
    exit 1
  fi
  # never through a link (the member check refused them already; this keeps cp and chmod off any other path)
  if [ -d "$_bk_tmp/etc/tls" ] && [ ! -L "$_bk_tmp/etc/tls" ]; then
    rm -rf "$RAKIT_ETC/tls" || exit 1
    cp -Rp "$_bk_tmp/etc/tls" "$RAKIT_ETC/tls" || exit 1
    chmod 0700 "$RAKIT_ETC/tls" || exit 1
  fi
  for f in ca.pem egress.env generated/caddy-root.crt; do
    if [ -f "$_bk_tmp/etc/$f" ] && [ ! -L "$_bk_tmp/etc/$f" ]; then
      mkdir -p "$RAKIT_ETC/$(dirname "$f")" || exit 1
      cp -p "$_bk_tmp/etc/$f" "$RAKIT_ETC/$f" || exit 1
    fi
  done
  if [ -z "$key" ]; then
    echo "rakit: restored without the master key: stored API keys are unreadable and have to be entered again" >&2
    (rakit_init) # fills the empty SECRETS_ENCRYPTION_KEY with a new key
  fi

  _inst_release "$ver"
  _bk_norm=$(mktemp) || exit 1
  _rakit_norm "$_bk_norm"
  rakit_render "$_bk_norm" "$RAKIT_ETC/generated" "$RAKIT_ROOT/releases/$ver" || exit 1
  _bk_daemons start "$_bk_iso" || exit 1
  _bk_stopped=0
  _rakit_compose up -d --remove-orphans || exit 1
  _bk_destructive=0
  # restore loads no images and sets up no host (a new VM needs both): install does, then verify checks it all
  printf 'Restored. Next: rakit install, then rakit verify\n'
)
