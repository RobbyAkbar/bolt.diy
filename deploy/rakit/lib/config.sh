# rakit.env: read as data (never sourced or eval'd), validated, normalized. Sourced, not executed.
# Needs lib/common.sh (RAKIT_ETC, RAKIT_HOST_SCRIPTS).

# Every key, in the order of the plan's key table; rakit_config prints them in this order.
RAKIT_KEYS="RAKIT_DOMAIN RAKIT_APPS_DOMAIN RAKIT_ADMIN_EMAIL RAKIT_TLS RAKIT_TLS_CERT RAKIT_TLS_KEY
RAKIT_IDP RAKIT_DEX_ADMIN_PASSWORD_HASH
RAKIT_LDAP_HOST RAKIT_LDAP_BIND_DN RAKIT_LDAP_BIND_PW RAKIT_LDAP_USER_BASE_DN RAKIT_LDAP_GROUP_BASE_DN
RAKIT_OIDC_ISSUER RAKIT_OIDC_CLIENT_ID RAKIT_OIDC_CLIENT_SECRET RAKIT_OIDC_SCOPE RAKIT_OIDC_GROUPS_CLAIM
RAKIT_ISOLATION RAKIT_SANDBOX_CPUS RAKIT_SANDBOX_MEMORY_MB RAKIT_SANDBOX_PIDS RAKIT_SANDBOX_MAX_PER_USER RAKIT_SANDBOX_MAX_GLOBAL
RAKIT_EGRESS_ALLOW RAKIT_EGRESS_DNS RAKIT_EGRESS_INTERNET
RAKIT_NPM_REGISTRY RAKIT_PIP_INDEX_URL RAKIT_NUGET_SOURCE RAKIT_MAVEN_MIRROR RAKIT_DOCKER_MIRROR RAKIT_CA_FILE
RAKIT_INTERNAL_SECRET RUNTIME_PROXY_SECRET SECRETS_ENCRYPTION_KEY RAKIT_OAUTH2_COOKIE_SECRET RAKIT_OAUTH2_CLIENT_SECRET"

# rakit_parse <file>: the shape/known-key pass only. Prints KEY=value (one quote pair removed) for every key line, or
# exits 2 with `rakit.env line <n>: <msg>`. Missing keys are not an error here. Used by rakit_config and rakit init.
rakit_parse() {
  awk -v keys="${RAKIT_KEYS//$'\n'/ }" '
    BEGIN { n = split(keys, a, " "); for (i = 1; i <= n; i++) known[a[i]] = 1 }
    function bad(m) { printf "rakit.env line %d: %s\n", NR, m > "/dev/stderr"; exit 2 }
    /^[ \t]*$/ { next }
    /^[ \t]*#/ { next }
    {
      if ($0 ~ /\r$/) bad("remove the Windows line ending")
      if ($0 !~ /^[A-Za-z_][A-Za-z0-9_]*=/) bad("expected KEY=value at the start of the line (no export, indent or spaces)")
      i = index($0, "="); k = substr($0, 1, i - 1); v = substr($0, i + 1)
      if (!(k in known)) bad(k ~ /^RAKIT_/ ? "unknown key " k : k " is not a rakit.env key")
      if (k in seen) bad(k " is set twice")
      seen[k] = 1
      l = length(v); c = substr(v, 1, 1)
      if (l >= 2 && (c == "\"" || c == "\047") && substr(v, l, 1) == c) v = substr(v, 2, l - 2)
      print k "=" v
    }' "${1:?rakit_parse <file>}"
}

# rakit_config <file>
#   stdout: every key as KEY=value (quotes removed, defaults filled), nothing at all when invalid
#   exit 2: one stderr line, `rakit.env line <n>: <msg>` or `rakit.env: <KEY> <msg>` (never a value)
#   RAKIT_CONFIG_NOFILES=1 skips the "file is readable" checks (rakit init validates before the TLS files exist)
rakit_config() (
  file=${1:?rakit_config <file>}
  fail() {
    printf 'rakit.env: %s\n' "$*" >&2
    exit 2
  }
  [ -f "$file" ] && [ -r "$file" ] || fail "$file not found or not readable (run: rakit init)"

  parsed=$(rakit_parse "$file") || exit 2

  while IFS= read -r line; do
    [ -n "$line" ] || continue
    printf -v "V_${line%%=*}" '%s' "${line#*=}"
  done <<<"$parsed"

  v() { local n=V_$1; printf '%s' "${!n-}"; }
  set_v() { printf -v "V_$1" '%s' "$2"; }
  def() { [ -n "$(v "$1")" ] || set_v "$1" "$2"; }
  need() { [ -n "$(v "$1")" ] || fail "$1 is required"; }
  match() { local val; val=$(v "$1"); [[ $val =~ $2 ]] || fail "$1 $3"; }
  enum() { local k=$1 val o; shift; val=$(v "$k"); for o in "$@"; do [ "$val" != "$o" ] || return 0; done; fail "$k must be one of: $*"; }
  readable() {
    [ -z "${RAKIT_CONFIG_NOFILES:-}" ] || return 0
    [[ $(v "$1") == /* ]] && [ -f "$(v "$1")" ] && [ -r "$(v "$1")" ] || fail "$1 must be an absolute path to a readable file"
  }

  host_re='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
  # no quote or backslash: RAKIT_DOCKER_MIRROR is written into daemon.json as a JSON string
  url_re='^https?://[^[:space:]"\\]+$'
  int_re='^[1-9][0-9]*$'

  need RAKIT_DOMAIN
  match RAKIT_DOMAIN "$host_re" "must be a lowercase hostname with at least two labels"
  def RAKIT_APPS_DOMAIN "apps.$(v RAKIT_DOMAIN)"
  match RAKIT_APPS_DOMAIN "$host_re" "must be a lowercase hostname"
  [ "$(v RAKIT_APPS_DOMAIN)" != "$(v RAKIT_DOMAIN)" ] || fail "RAKIT_APPS_DOMAIN must differ from RAKIT_DOMAIN"
  need RAKIT_ADMIN_EMAIL
  match RAKIT_ADMIN_EMAIL '^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$' "must be a lowercase email address"

  def RAKIT_TLS internal
  enum RAKIT_TLS internal provided acme
  def RAKIT_TLS_CERT /etc/rakit/tls/cert.pem
  def RAKIT_TLS_KEY /etc/rakit/tls/key.pem
  # Paths land in the Caddyfile and in compose interpolation: plain characters only.
  match RAKIT_TLS_CERT '^/[A-Za-z0-9_./-]+$' "must be an absolute path of letters, digits and _ . / -"
  match RAKIT_TLS_KEY '^/[A-Za-z0-9_./-]+$' "must be an absolute path of letters, digits and _ . / -"
  if [ "$(v RAKIT_TLS)" = provided ]; then
    readable RAKIT_TLS_CERT
    readable RAKIT_TLS_KEY
  fi

  def RAKIT_IDP dex
  enum RAKIT_IDP dex oidc
  if [ "$(v RAKIT_IDP)" = dex ]; then
    need RAKIT_DEX_ADMIN_PASSWORD_HASH
    match RAKIT_DEX_ADMIN_PASSWORD_HASH '^\$2[ay]\$.+' 'must be a bcrypt hash starting with $2a$ or $2y$ (rakit init makes it)'
    if [ -n "$(v RAKIT_LDAP_HOST)$(v RAKIT_LDAP_BIND_DN)$(v RAKIT_LDAP_BIND_PW)$(v RAKIT_LDAP_USER_BASE_DN)$(v RAKIT_LDAP_GROUP_BASE_DN)" ]; then
      for k in RAKIT_LDAP_HOST RAKIT_LDAP_BIND_DN RAKIT_LDAP_BIND_PW RAKIT_LDAP_USER_BASE_DN RAKIT_LDAP_GROUP_BASE_DN; do
        [ -n "$(v "$k")" ] || fail "$k is required when any RAKIT_LDAP_* key is set"
      done
      match RAKIT_LDAP_HOST '^[A-Za-z0-9.-]+:[0-9]+$' "must be host:port"
      # The Dex template single-quotes these values.
      for k in RAKIT_LDAP_BIND_DN RAKIT_LDAP_BIND_PW RAKIT_LDAP_USER_BASE_DN RAKIT_LDAP_GROUP_BASE_DN; do
        match "$k" "^[^']*$" "must not contain a single quote"
      done
    fi
  else
    for k in RAKIT_OIDC_ISSUER RAKIT_OIDC_CLIENT_ID RAKIT_OIDC_CLIENT_SECRET; do need "$k"; done
    match RAKIT_OIDC_ISSUER '^https://[^[:space:]]+$' "must be an https:// URL"
    [ -z "$(v RAKIT_LDAP_HOST)$(v RAKIT_DEX_ADMIN_PASSWORD_HASH)" ] || fail "RAKIT_LDAP_* and RAKIT_DEX_ADMIN_PASSWORD_HASH apply only with RAKIT_IDP=dex"
  fi
  def RAKIT_OIDC_SCOPE "openid profile email"
  def RAKIT_OIDC_GROUPS_CLAIM groups

  def RAKIT_ISOLATION runc
  enum RAKIT_ISOLATION runc kata
  def RAKIT_SANDBOX_CPUS 1
  def RAKIT_SANDBOX_MEMORY_MB 1536
  def RAKIT_SANDBOX_PIDS 512
  def RAKIT_SANDBOX_MAX_PER_USER 1
  def RAKIT_SANDBOX_MAX_GLOBAL 3
  for k in RAKIT_SANDBOX_CPUS RAKIT_SANDBOX_MEMORY_MB RAKIT_SANDBOX_PIDS RAKIT_SANDBOX_MAX_PER_USER RAKIT_SANDBOX_MAX_GLOBAL; do
    match "$k" "$int_re" "must be an integer greater than 0"
  done

  # The one egress validator is egress-rules.sh; it reads the three keys from a file, as data.
  egress=$RAKIT_HOST_SCRIPTS/egress-rules.sh
  [ -f "$egress" ] || fail "RAKIT_EGRESS_* cannot be checked: $egress not found"
  # an empty RAKIT_EGRESS_FILE would make egress-rules skip the draft and check nothing
  tmp=$(mktemp "${TMPDIR:-/tmp}/rakit-egress.XXXXXX") || fail "RAKIT_EGRESS_* cannot be checked: mktemp failed"
  trap 'rm -f "$tmp"' EXIT
  printf 'RAKIT_EGRESS_ALLOW=%s\nRAKIT_EGRESS_DNS=%s\nRAKIT_EGRESS_INTERNET=%s\n' \
    "$(v RAKIT_EGRESS_ALLOW)" "$(v RAKIT_EGRESS_DNS)" "$(v RAKIT_EGRESS_INTERNET)" >"$tmp" ||
    fail "RAKIT_EGRESS_* cannot be checked: cannot write $tmp"
  err=$(RAKIT_EGRESS_FILE=$tmp sh "$egress" check 2>&1 >/dev/null) || {
    err=$(printf '%s\n' "$err" | head -n 1)
    fail "RAKIT_EGRESS invalid: ${err#egress: }"
  }

  for k in RAKIT_NPM_REGISTRY RAKIT_PIP_INDEX_URL RAKIT_NUGET_SOURCE RAKIT_MAVEN_MIRROR RAKIT_DOCKER_MIRROR; do
    [ -z "$(v "$k")" ] || match "$k" "$url_re" "must be an http:// or https:// URL without spaces"
  done
  # Any @, so a password with an unencoded / cannot slip through; a path that needs one can write %40.
  [[ $(v RAKIT_NUGET_SOURCE) != *@* ]] || fail "RAKIT_NUGET_SOURCE must not contain a user name or password (write an @ in the path as %40)"
  if [ -n "$(v RAKIT_CA_FILE)" ]; then
    match RAKIT_CA_FILE '^/[A-Za-z0-9_./-]+$' "must be an absolute path of letters, digits and _ . / -"
    readable RAKIT_CA_FILE
  fi

  for k in RAKIT_INTERNAL_SECRET RUNTIME_PROXY_SECRET; do
    need "$k"
    # Caddy expands {$RUNTIME_PROXY_SECRET} before parsing, so no braces, quotes or spaces.
    match "$k" '^[A-Za-z0-9_-]{32,}$' "must be at least 32 letters, digits, _ or - (rakit init makes it)"
  done
  need SECRETS_ENCRYPTION_KEY
  match SECRETS_ENCRYPTION_KEY '^[A-Za-z0-9+/]{43}=$' "must be base64 of 32 bytes (rakit init makes it)"
  need RAKIT_OAUTH2_COOKIE_SECRET
  match RAKIT_OAUTH2_COOKIE_SECRET '^(.{16}|.{24}|.{32})$' "must be 16, 24 or 32 characters (rakit init makes it)"
  if [ "$(v RAKIT_IDP)" = dex ]; then
    need RAKIT_OAUTH2_CLIENT_SECRET
    match RAKIT_OAUTH2_CLIENT_SECRET '^.{32,}$' "must be at least 32 characters (rakit init makes it)"
  fi

  for k in $RAKIT_KEYS; do
    printf '%s=%s\n' "$k" "$(v "$k")"
  done
)

# rakit_get <normalized-file> <KEY>: prints the value; exit 1 when the key is not in the file.
rakit_get() {
  local file=${1:?rakit_get <file> <KEY>} key=${2:?rakit_get <file> <KEY>} line
  [[ $key =~ ^[A-Z0-9_]+$ ]] || return 2
  line=$(grep -m1 "^$key=" "$file") || return 1
  printf '%s\n' "${line#*=}"
}

# rakit validate [file]: exit 0 and "rakit.env ok", or exit 2 with the error line.
rakit_validate() {
  rakit_config "${1:-$RAKIT_ETC/rakit.env}" >/dev/null
  echo "rakit.env ok"
}
