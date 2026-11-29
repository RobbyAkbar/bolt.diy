#!/usr/bin/env bash
# Network namespace for the Kata sandbox daemon (usage: bolt-vm-netns.sh up|down).
#
# The daemon must not share the host's network namespace: a dockerd with a non-default bridge deletes the
# host's `docker0` on start, and it would also see Tailscale and every other host interface. Here it only
# sees one veth to the host; sandboxes (10.210.0.0/16) leave through it and through the host firewall
# (bolt-vm-firewall), so the same egress rules apply as for the rest of the host.
set -euo pipefail
NS=bolt-vm
HOST_IF=bvm-host NS_IF=bvm-ns
HOST_IP=10.211.0.1 NS_IP=10.211.0.2
POOL=10.210.0.0/16
in_ns() { ip netns exec "$NS" "$@"; }

case "${1:-up}" in
up)
  ip netns list | grep -qw "$NS" || ip netns add "$NS"
  if ! ip link show "$HOST_IF" >/dev/null 2>&1; then
    ip link add "$HOST_IF" type veth peer name "$NS_IF" netns "$NS"
  fi
  ip addr replace "$HOST_IP/30" dev "$HOST_IF"
  ip link set "$HOST_IF" up
  in_ns ip addr replace "$NS_IP/30" dev "$NS_IF"
  in_ns ip link set lo up
  in_ns ip link set "$NS_IF" up
  in_ns ip route replace default via "$HOST_IP"
  ip route replace "$POOL" via "$NS_IP" dev "$HOST_IF"
  in_ns sysctl -q -w net.ipv4.ip_forward=1 net.ipv6.conf.all.disable_ipv6=1 net.ipv6.conf.default.disable_ipv6=1

  # Inside the namespace: sandboxes may only talk to the outside (through the host firewall), never to each
  # other's bridges, and nothing may open connections into them or to the namespace itself.
  in_ns nft -f - <<NFT
table inet bolt_vm_ns
delete table inet bolt_vm_ns
table inet bolt_vm_ns {
  chain forward {
    type filter hook forward priority filter; policy drop;
    ct state established,related accept
    iifname "br-*" oifname "$NS_IF" accept
  }
  chain input {
    type filter hook input priority filter; policy drop;
    ct state established,related accept
    iif lo accept
  }
}
NFT
  ;;
down)
  ip route del "$POOL" 2>/dev/null || true
  ip link del "$HOST_IF" 2>/dev/null || true
  ip netns del "$NS" 2>/dev/null || true
  ;;
*) echo "usage: $0 up|down"; exit 2 ;;
esac
