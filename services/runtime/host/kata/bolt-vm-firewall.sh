#!/usr/bin/env bash
# Host-side egress rules for Kata sandboxes (10.210.0.0/16) and their daemon's namespace (10.211.0.0/30):
# public internet allowed; host-local, private, CGNAT (Tailscale), link-local (cloud metadata), Azure's
# wireserver and multicast rejected; nothing may open connections into them; no access to host services.
#
# Own nftables table, recreated atomically, so `firewall-cmd --reload` cannot wipe it. Docker's FORWARD chain
# (policy DROP, iptables) would still drop the traffic, so the sandbox range is allowed in DOCKER-USER, the
# place Docker documents for this; a firewalld reload empties that chain, so the timer re-adds it (until then
# sandboxes have no egress at all: it fails closed). The bolt-vm firewalld zone/policy (setup-kata-host.sh)
# repeats the reject list as a second layer.
set -euo pipefail
SPACE=10.210.0.0/15
BLOCKED="0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 168.63.129.16, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 240.0.0.0/4"

nft -f - <<NFT
table inet bolt_vm
delete table inet bolt_vm
table inet bolt_vm {
  set blocked4 {
    type ipv4_addr; flags interval;
    elements = { $BLOCKED }
  }
  chain forward {
    type filter hook forward priority filter - 10; policy accept;
    ip saddr $SPACE ip daddr @blocked4 reject with icmpx admin-prohibited
    ip saddr $SPACE meta nfproto ipv6 drop
    ip daddr $SPACE ct state established,related accept
    ip daddr $SPACE drop
  }
  chain input {
    type filter hook input priority filter - 10; policy accept;
    ip saddr $SPACE ct state established,related accept
    ip saddr $SPACE reject with icmpx admin-prohibited
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr $SPACE ip daddr != $SPACE masquerade
  }
}
NFT

ensure() { iptables -C DOCKER-USER "$@" 2>/dev/null || iptables -I DOCKER-USER "$@"; }
if iptables -L DOCKER-USER -n >/dev/null 2>&1; then
  ensure -d "$SPACE" -m conntrack --ctstate ESTABLISHED,RELATED -m comment --comment bolt-vm -j ACCEPT
  ensure -s "$SPACE" -m comment --comment bolt-vm -j ACCEPT
fi
