#!/bin/sh
# Egress rules for every process owned by the given user (default bolt-sandbox; its rootless dockerd,
# slirp4netns and so all container traffic). The rules come from egress-rules.sh (allowlist, DNS, internet mode,
# configured in /etc/rakit/egress.env); the generator runs BEFORE anything is torn down.
#
# Own nftables table, recreated atomically: firewalld (FlushAllOnReload=yes) wiped plain iptables OUTPUT rules
# on `firewall-cmd --reload`. A timer re-runs this every minute as a backstop.
# Invalid configuration fails closed: the table rejects everything for the user and this exits 1 (visible in
# `systemctl --failed`). BOLT_FIREWALL_DRY_RUN=1 prints the nft script instead of installing it (tests).
set -eu
USER_NAME=${1:-bolt-sandbox}
U=$(id -u "$USER_NAME")
T=$(printf '%s' "$USER_NAME" | tr - _)

rc=0
body=$("${EGRESS_RULES:-/usr/local/sbin/egress-rules}" nft-runc "$U") || { rc=1; body="meta skuid $U reject"; }

table_for() {
  printf 'table inet %s\ndelete table inet %s\ntable inet %s {\n  chain output {\n    type filter hook output priority -10; policy accept;\n%s\n  }\n}\n' \
    "$T" "$T" "$T" "$(printf '%s\n' "$1" | sed 's/^/    /')"
}

if [ "${BOLT_FIREWALL_DRY_RUN:-}" = 1 ]; then
  table_for "$body"
  exit "$rc"
fi

# If nft rejects the generated rules (at boot there is no old table), still never run without a filter.
table_for "$body" | nft -f - || { rc=1; table_for "meta skuid $U reject" | nft -f -; }

# Older installs used iptables OUTPUT rules; drop them so there is one source of truth.
while iptables -S OUTPUT 2>/dev/null | grep -q -- "--uid-owner $U"; do
  rule=$(iptables -S OUTPUT | grep -m1 -- "--uid-owner $U" | sed 's/^-A/-D/')
  eval "iptables $rule"
done
exit "$rc"
