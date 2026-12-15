#!/bin/sh
# Host-side egress rules for Kata sandboxes (10.210.0.0/15) and their daemon's namespace (10.211.0.0/30).
# The rules come from egress-rules.sh (allowlist, DNS, internet mode, host reject; configured in
# /etc/rakit/egress.env); the generator runs BEFORE anything is torn down. Without configuration: public internet
# allowed; host-local, private, CGNAT (Tailscale), link-local (cloud metadata), Azure's wireserver and multicast
# rejected; nothing may open connections into the sandboxes; no access to host services.
#
# Own nftables table, recreated atomically, so `firewall-cmd --reload` cannot wipe it. Docker's FORWARD chain
# (policy DROP, iptables) would still drop the traffic, so the sandbox range is allowed in DOCKER-USER, the
# place Docker documents for this; a firewalld reload empties that chain, so the timer re-adds it (until then
# sandboxes have no egress at all: it fails closed). The bolt-vm firewalld policy (firewalld-sync.sh) repeats the
# same rules as a second layer.
#
# Invalid configuration fails closed: forward rejects everything from the sandbox space, the firewalld policy is
# synced to reject-all, and this exits 1 (visible in `systemctl --failed`). BOLT_FIREWALL_DRY_RUN=1 prints the
# nft script instead of installing it (tests).
set -eu
SPACE=10.210.0.0/15
# The veth end on the host (bolt-vm-netns.sh): everything the sandboxes send arrives through it.
VM_IF=bvm-host
RULES=${EGRESS_RULES:-/usr/local/sbin/egress-rules}
SYNC=${FIREWALLD_SYNC:-/usr/local/sbin/firewalld-sync}

rc=0
body=$("$RULES" nft-kata "$SPACE") || { rc=1; body=; }
if [ "$rc" = 0 ]; then
  fw=$("$RULES" firewalld) || { rc=1; fw=; }
fi
if [ "$rc" != 0 ]; then
  body="ip saddr $SPACE reject with icmpx admin-prohibited"
  fw='target REJECT'
fi

table_for() {
  # ip saddr implies IPv4, so IPv6 from the VMs is dropped by the interface they arrive on. The sandbox-to-sandbox
  # drop comes before the generated lines: an allowlist such as 10.0.0.0/8 must not open one sandbox to another.
  cat <<NFT
table inet bolt_vm
delete table inet bolt_vm
table inet bolt_vm {
  chain forward {
    type filter hook forward priority filter - 10; policy accept;
    iifname "$VM_IF" meta nfproto ipv6 drop
    ip saddr $SPACE ip daddr $SPACE drop
$(printf '%s\n' "$1" | sed 's/^/    /')
    ip daddr $SPACE ct state established,related accept
    ip daddr $SPACE drop
  }
  chain input {
    type filter hook input priority filter - 10; policy accept;
    iifname "$VM_IF" meta nfproto ipv6 drop
    ip saddr $SPACE ct state established,related accept
    ip saddr $SPACE reject with icmpx admin-prohibited
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr $SPACE ip daddr != $SPACE masquerade
  }
}
NFT
}

if [ "${BOLT_FIREWALL_DRY_RUN:-}" = 1 ]; then
  table_for "$body"
  exit "$rc"
fi

# If nft rejects the generated rules (at boot there is no old table), still never run without a filter.
table_for "$body" | nft -f - || { rc=1; fw='target REJECT'; table_for "ip saddr $SPACE reject with icmpx admin-prohibited" | nft -f - || true; }

# Second layer, before DOCKER-USER: its reload empties that chain, so the rules below are re-added in the same run.
# Reject-all when the configuration is invalid or nft failed: never skipped, never opened.
if systemctl is-active --quiet firewalld; then
  printf '%s\n' "$fw" | "$SYNC" || rc=1
fi

ensure() { iptables -C DOCKER-USER "$@" 2>/dev/null || iptables -I DOCKER-USER "$@"; }
if iptables -L DOCKER-USER -n >/dev/null 2>&1; then
  ensure -d "$SPACE" -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment bolt-vm -j ACCEPT
  ensure -s "$SPACE" -m comment --comment bolt-vm -j ACCEPT
fi
exit "$rc"
