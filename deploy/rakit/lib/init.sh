# rakit init: create /etc/rakit/rakit.env; never overwrite an existing secret. Sourced, not executed.
# Needs lib/common.sh and lib/config.sh.

CADDY_IMAGE=caddy:2.10.2-alpine
INIT_SECRET_KEYS="RAKIT_INTERNAL_SECRET RUNTIME_PROXY_SECRET SECRETS_ENCRYPTION_KEY RAKIT_OAUTH2_COOKIE_SECRET RAKIT_OAUTH2_CLIENT_SECRET"

# A new secret for KEY (plan D10), on stdout for the caller to store in the file; never shown to the terminal.
init_secret() {
  case $1 in
    SECRETS_ENCRYPTION_KEY) openssl rand -base64 32 ;;
    RAKIT_OAUTH2_COOKIE_SECRET) openssl rand -hex 16 ;;
    *) openssl rand -hex 32 ;;
  esac
}

# init_ask VAR "prompt" [default] [silent]: one line from stdin into VAR (prompts go to stderr).
init_ask() {
  local __ans=''
  printf '%s%s: ' "$2" "${3:+ [$3]}" >&2
  if [ -n "${4:-}" ]; then IFS= read -rs __ans || true; else IFS= read -r __ans || true; fi
  [ -z "${4:-}" ] || [ ! -t 0 ] || echo >&2
  printf -v "$1" '%s' "${__ans:-${3:-}}"
}

# A 0600 draft next to rakit.env; removed on any exit that did not move it into place.
INIT_TMP=
INIT_TMP2=
# Removes the drafts on every return path, so no caller's trap matters (install replaces the EXIT trap).
init_cleanup() {
  rm -f "$INIT_TMP" "$INIT_TMP2"
  INIT_TMP=
  INIT_TMP2=
}
init_tmp() {
  INIT_TMP=$(mktemp "$RAKIT_ETC/.rakit.env.XXXXXX")
  trap 'rm -f "$INIT_TMP" "$INIT_TMP2"' EXIT
}

# The file exists: ask nothing, add only the secrets it lacks. The original is never rewritten lossily: every check
# that fails leaves it untouched.
init_existing() {
  local file=$1 idp k s added='' tmp tmp2 drop parsed
  [ -f "$file" ] && [ -r "$file" ] || die "$file is not a readable file; nothing changed"
  # a NUL byte (e.g. a UTF-16 file) would make the line tools below silently drop text
  tr -d '\000' <"$file" | cmp -s - "$file" || die "$file contains a NUL byte (wrong encoding?); nothing changed"
  # the same shape and key rules as rakit_config; a missing secret is fine here
  parsed=$(rakit_parse "$file") || exit 2
  idp=$(printf '%s\n' "$parsed" | sed -n 's/^RAKIT_IDP=//p' | tail -n 1)

  init_tmp
  tmp=$INIT_TMP
  cp "$file" "$tmp" || die "cannot read $file; nothing changed"
  cmp -s "$file" "$tmp" || die "cannot copy $file exactly; nothing changed"
  [ -z "$(tail -c 1 "$tmp")" ] || echo >>"$tmp"

  # an empty `KEY=` counts as missing and is replaced; only those lines may be dropped, and two tools must agree
  drop='^(RAKIT_INTERNAL_SECRET|RUNTIME_PROXY_SECRET|SECRETS_ENCRYPTION_KEY|RAKIT_OAUTH2_COOKIE_SECRET|RAKIT_OAUTH2_CLIENT_SECRET)=$'
  tmp2=$(mktemp "$RAKIT_ETC/.rakit.env.XXXXXX")
  INIT_TMP2=$tmp2
  awk -v re="$drop" '$0 !~ re' "$tmp" >"$tmp2" || die "cannot read $file; nothing changed"
  cmp -s "$tmp2" <(sed -e '/^RAKIT_INTERNAL_SECRET=$/d' -e '/^RUNTIME_PROXY_SECRET=$/d' -e '/^SECRETS_ENCRYPTION_KEY=$/d' \
    -e '/^RAKIT_OAUTH2_COOKIE_SECRET=$/d' -e '/^RAKIT_OAUTH2_CLIENT_SECRET=$/d' "$tmp") || die "cannot copy $file exactly; nothing changed"

  for k in $INIT_SECRET_KEYS; do
    [ "$k" != RAKIT_OAUTH2_CLIENT_SECRET ] || [ "${idp:-dex}" = dex ] || continue
    ! grep -q "^$k=." "$tmp2" || continue
    s=$(init_secret "$k") && [ -n "$s" ] || die "cannot generate $k; nothing changed"
    printf '%s=%s\n' "$k" "$s" >>"$tmp2"
    added="$added${added:+ }$k"
  done
  if [ -z "$added" ]; then
    init_cleanup
    echo "rakit.env exists; nothing to add"
    return 0
  fi
  RAKIT_CONFIG_NOFILES=1 rakit_config "$tmp2" >/dev/null || exit 2
  chmod 600 "$tmp2"
  mv "$tmp2" "$file"
  init_cleanup
  echo "rakit.env exists; added: $added"
}

init_dex_hash() {
  docker image inspect "$CADDY_IMAGE" >/dev/null 2>&1 || docker load -i "$RELEASE/images/host.tar" >/dev/null
  # the password only ever travels on stdin
  printf '%s\n%s\n' "$1" "$1" | docker run --pull never -i --rm "$CADDY_IMAGE" caddy hash-password | tail -n 1
}

rakit_init() {
  local file=$RAKIT_ETC/rakit.env domain email tls idp pw='' pw2='' hash='' isolation internet allow dns
  local oidc_issuer='' oidc_id='' oidc_secret='' tmp k
  mkdir -p "$RAKIT_ETC"
  if [ -e "$file" ]; then
    init_existing "$file"
    return
  fi

  init_ask domain "RAKIT_DOMAIN (e.g. rakit.example.com)"
  init_ask email "RAKIT_ADMIN_EMAIL"
  init_ask tls "RAKIT_TLS internal|provided|acme" internal
  init_ask idp "RAKIT_IDP dex|oidc" dex
  case $idp in
    dex)
      init_ask pw "Dex admin password" "" silent
      init_ask pw2 "Repeat password" "" silent
      [ -n "$pw" ] || die "the Dex admin password is empty"
      [ "$pw" = "$pw2" ] || die "the passwords do not match"
      ;;
    oidc)
      init_ask oidc_issuer "RAKIT_OIDC_ISSUER (https://...)"
      init_ask oidc_id "RAKIT_OIDC_CLIENT_ID"
      init_ask oidc_secret "RAKIT_OIDC_CLIENT_SECRET" "" silent
      ;;
  esac
  init_ask isolation "RAKIT_ISOLATION runc|kata" runc
  init_ask internet "RAKIT_EGRESS_INTERNET on|off|proxy:http(s)://host:port (air-gapped: off)" on
  init_ask allow "RAKIT_EGRESS_ALLOW CIDR[:port],... (empty for none)"
  init_ask dns "RAKIT_EGRESS_DNS resolver IPs (needed with off; empty for host default)"

  # a wrong IdP answer is caught by the validation below; the hash is only made for dex
  if [ "$idp" = dex ]; then
    { hash=$(init_dex_hash "$pw") && [ -n "$hash" ]; } || die "cannot hash the password (is Docker running?)"
  fi
  pw='' pw2=''

  init_tmp
  tmp=$INIT_TMP
  {
    printf 'RAKIT_DOMAIN=%s\nRAKIT_ADMIN_EMAIL=%s\nRAKIT_TLS=%s\nRAKIT_IDP=%s\nRAKIT_ISOLATION=%s\nRAKIT_EGRESS_INTERNET=%s\n' \
      "$domain" "$email" "$tls" "$idp" "$isolation" "$internet"
    [ -z "$allow" ] || printf 'RAKIT_EGRESS_ALLOW=%s\n' "$allow"
    [ -z "$dns" ] || printf 'RAKIT_EGRESS_DNS=%s\n' "$dns"
    if [ "$idp" = dex ]; then
      printf 'RAKIT_DEX_ADMIN_PASSWORD_HASH=%s\n' "$hash"
    else
      printf 'RAKIT_OIDC_ISSUER=%s\nRAKIT_OIDC_CLIENT_ID=%s\nRAKIT_OIDC_CLIENT_SECRET=%s\n' "$oidc_issuer" "$oidc_id" "$oidc_secret"
    fi
    for k in $INIT_SECRET_KEYS; do
      [ "$k" != RAKIT_OAUTH2_CLIENT_SECRET ] || [ "$idp" = dex ] || continue
      printf '%s=%s\n' "$k" "$(init_secret "$k")"
    done
  } >"$tmp"

  # nothing reaches rakit.env unless the whole draft validates (provided TLS files may not exist yet)
  RAKIT_CONFIG_NOFILES=1 rakit_config "$tmp" >/dev/null || exit 2
  chmod 600 "$tmp"
  mv "$tmp" "$file"
  init_cleanup
  echo "rakit.env written to $file"
  [ "$tls" != provided ] || echo "put the certificate and key at RAKIT_TLS_CERT / RAKIT_TLS_KEY before rakit install"
}
