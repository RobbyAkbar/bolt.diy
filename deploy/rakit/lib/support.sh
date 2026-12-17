# rakit support-bundle [--out DIR]: diagnostics for support, without secrets. Sourced after install.sh and preflight.sh.
# Redaction, in this order, on every collected text file:
#   1. KEY=value lines whose key matches SECRET|PASSWORD|_KEY|HASH|BIND_PW|TOKEN become KEY=*** (rakit.env and generated/*);
#   2. generic patterns in all text (logs too): user:password@ in URLs, Authorization/Cookie lines, secret-looking key=value
#      pairs and JSON members;
#   3. every secret value of rakit.env (keys matching the same pattern, 8+ characters) is removed wherever it occurs.
# Never collected: certificates, keys, anything under caddy-data, files that hold a PRIVATE KEY.

_SB_KEYRE='SECRET|PASSWORD|_KEY|HASH|BIND_PW|TOKEN'

# _sb_run <name> <command...>: output (stdout+stderr) of the command into <stage>/<name>; a failure is noted, not fatal.
_sb_run() {
  local name=$1 rc=0
  shift
  { "$@" 2>&1 || rc=$?; } >"$_sb_stage/$name"
  [ "$rc" -eq 0 ] || printf '(exit %s)\n' "$rc" >>"$_sb_stage/$name"
  return 0
}

# _sb_scrub <file>: redaction rules 1 (env lines) and 2 (generic), in place.
_sb_scrub() {
  local f=$1 t=$1.scrub
  awk -v re="$_SB_KEYRE" '
    /^[A-Za-z0-9_]+=/ { k = $0; sub(/=.*/, "", k); if (k ~ re) { print k "=***"; next } }
    { print }' "$f" >"$t" || { rm -f "$t"; return 1; }
  sed -E \
    -e 's#(://)[^/@[:space:]]+@#\1***@#g' \
    -e 's/(([Pp]roxy-)?[Aa]uthorization|[Ss]et-[Cc]ookie|[Cc]ookie|[Xx]-[Aa][Pp][Ii]-[Kk][Ee][Yy])[":= ]+.*/\1: ***/' \
    -e 's/([A-Za-z0-9_.-]*([Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo]?[Rr]?[Dd]|[Tt][Oo][Kk][Ee][Nn]|[Hh][Aa][Ss][Hh]|[Aa][Pp][Ii][-_]?[Kk][Ee][Yy]|_[Kk][Ee][Yy])[A-Za-z0-9_.-]*)=[^[:space:]&"]+/\1=***/g' \
    -e 's/("[A-Za-z_]*([Ss]ecret|[Pp]assword|[Tt]oken|[Aa]pi[_-]?[Kk]ey)[A-Za-z_]*"[[:space:]]*:[[:space:]]*)"[^"]*"/\1"***"/g' \
    "$t" >"$f" || { rm -f "$t"; return 1; }
  rm -f "$t"
}

# _sb_values <rakit.env>: one secret value per line (8+ chars), for rule 3.
_sb_values() {
  awk -v re="$_SB_KEYRE" '
    /^[A-Za-z0-9_]+=/ { k = $0; sub(/=.*/, "", k); v = substr($0, length(k) + 2)
      if (k ~ re) { n = length(v); if (n >= 2 && ((substr(v,1,1) == "\"" && substr(v,n,1) == "\"") || (substr(v,1,1) == "\047" && substr(v,n,1) == "\047"))) v = substr(v, 2, n - 2)
        if (length(v) >= 8) print v } }' "$1"
}

# _sb_remove <values-file> <file>: rule 3, literal (no regex) removal.
_sb_remove() {
  local t=$2.rm
  VALUES=$1 awk '
    BEGIN { while ((getline v < ENVIRON["VALUES"]) > 0) vals[++n] = v }
    { line = $0
      for (i = 1; i <= n; i++) { while ((p = index(line, vals[i])) > 0) line = substr(line, 1, p - 1) "***" substr(line, p + length(vals[i])) }
      print line }' "$2" >"$t" || { rm -f "$t"; return 1; }
  mv "$t" "$2"
}

rakit_support_bundle() (
  out=.
  while [ $# -gt 0 ]; do
    case $1 in
      --out)
        [ $# -ge 2 ] || die "usage: rakit support-bundle [--out DIR]"
        out=$2
        shift 2
        ;;
      *) die "usage: rakit support-bundle [--out DIR]" ;;
    esac
  done
  umask 077
  mkdir -p "$out" || die "cannot create $out"
  _sb_stage=$(mktemp -d "$out/.support.XXXXXX") || die "cannot create a temporary directory in $out"
  trap 'rm -rf "$_sb_stage"' EXIT
  mkdir -p "$_sb_stage/etc" "$_sb_stage/generated" || exit 1

  head -n 1 "$RELEASE/VERSION" >"$_sb_stage/VERSION" 2>/dev/null || echo unknown >"$_sb_stage/VERSION"
  _sb_run uname uname -a
  _sb_run os-release cat "${RAKIT_OS_RELEASE:-/etc/os-release}"
  _sb_run docker-version docker version
  _sb_run docker-info docker info
  _sb_run compose-ps _rakit_compose ps -a
  svcs=$(_rakit_compose config --services 2>/dev/null) || svcs=
  for s in $svcs; do
    [[ $s =~ ^[A-Za-z0-9_.-]+$ ]] || continue
    _sb_run "logs-$s" _rakit_compose logs --no-color --tail 2000 "$s"
  done
  _sb_run journal journalctl -u 'bolt-*' --since -1d --no-pager
  _sb_run egress-check env RAKIT_EGRESS_FILE="$RAKIT_ETC/egress.env" sh "$(_rakit_host_dir "$RAKIT_ROOT/current")/egress-rules.sh" check
  _sb_pf() ( rakit_preflight )
  _sb_run preflight _sb_pf

  # configuration copies (redacted below); keys, certificates and unknown binaries stay out
  [ ! -f "$RAKIT_ETC/rakit.env" ] || cp "$RAKIT_ETC/rakit.env" "$_sb_stage/etc/rakit.env" || exit 1
  for f in "$RAKIT_ETC"/generated/*; do
    [ -f "$f" ] || continue
    case $f in *.crt | *.pem | *.key) continue ;; esac
    grep -q 'PRIVATE KEY' "$f" && continue
    cp "$f" "$_sb_stage/generated/$(basename "$f")" || exit 1
  done

  vals=$_sb_stage/.values
  if [ -f "$RAKIT_ETC/rakit.env" ]; then _sb_values "$RAKIT_ETC/rakit.env" >"$vals"; else : >"$vals"; fi
  # generated files hold the same secrets (and the hash); their values are removed too
  for f in "$_sb_stage"/generated/*.env; do
    [ -f "$f" ] || continue
    _sb_values "$f" >>"$vals"
  done
  for f in "$_sb_stage"/* "$_sb_stage"/etc/* "$_sb_stage"/generated/*; do
    [ -f "$f" ] || continue
    _sb_remove "$vals" "$f" || exit 1
    _sb_scrub "$f" || exit 1
  done
  rm -f "$vals"

  ts=$(date -u +%Y%m%dT%H%M%SZ)
  bundle=$out/rakit-support-$ts.tar.gz
  members=$(cd "$_sb_stage" && ls -A)
  # shellcheck disable=SC2086
  tar -czf "$bundle" -C "$_sb_stage" $members || { rm -f "$bundle"; echo "rakit: tar failed; no bundle was written" >&2; exit 1; }
  chmod 0600 "$bundle" || exit 1
  printf 'Support bundle: %s\n' "$bundle"
)
