#!/usr/bin/env bash
# Egress rules for every process owned by the given user (default bolt-sandbox; its rootless dockerd,
# slirp4netns and so all container traffic): public internet allowed; host-local addresses, private/CGNAT ranges and cloud metadata rejected.
#
# Own nftables table, recreated atomically: firewalld (FlushAllOnReload=yes) wiped plain iptables OUTPUT rules
# on `firewall-cmd --reload`. A timer re-runs this every minute as a backstop.
set -euo pipefail
USER_NAME=${1:-bolt-sandbox}
U=$(id -u "$USER_NAME")
T=${USER_NAME//-/_}

nft -f - <<NFT
table inet $T
delete table inet $T
table inet $T {
  chain output {
    type filter hook output priority -10; policy accept;
    # Host DNS stub (systemd-resolved) must stay reachable or containers cannot resolve names.
    meta skuid $U ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 accept
    # Docker reads the upstream resolver from systemd-resolved: on Azure that is 168.63.129.16, which also
    # serves the wireserver (VM agent / extension config). Allow DNS only; the reject below covers the rest.
    meta skuid $U ip daddr 168.63.129.16 meta l4proto { tcp, udp } th dport 53 accept
    meta skuid $U fib daddr type local reject
    meta skuid $U ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 168.63.129.16, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16 } reject
    meta skuid $U ip6 daddr { ::1, fc00::/7, fe80::/10 } reject
  }
}
NFT

# Older installs used iptables OUTPUT rules; drop them so there is one source of truth.
while iptables -S OUTPUT 2>/dev/null | grep -q -- "--uid-owner $U"; do
  rule=$(iptables -S OUTPUT | grep -m1 -- "--uid-owner $U" | sed 's/^-A/-D/')
  eval "iptables $rule"
done
