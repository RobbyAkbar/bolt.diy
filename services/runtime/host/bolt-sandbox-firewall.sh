#!/usr/bin/env bash
# Egress rules for every process owned by bolt-sandbox (its rootless dockerd, slirp4netns and so all
# sandbox traffic): public internet allowed; host loopback, private ranges and cloud metadata rejected.
set -euo pipefail
U=bolt-sandbox

add() { local bin=$1; shift; "$bin" -C OUTPUT "$@" 2>/dev/null || "$bin" -A OUTPUT "$@"; }

# Host DNS stub (systemd-resolved) must stay reachable or containers cannot resolve names.
for proto in udp tcp; do
  add iptables -m owner --uid-owner "$U" -d 127.0.0.53 -p "$proto" --dport 53 -j ACCEPT
done
# Every address the host owns (whatever its range: Tailscale, public IPs, docker bridges), then private,
# CGNAT/tailnet and cloud-metadata ranges.
add iptables -m owner --uid-owner "$U" -m addrtype --dst-type LOCAL -j REJECT
add ip6tables -m owner --uid-owner "$U" -m addrtype --dst-type LOCAL -j REJECT
for cidr in 0.0.0.0/8 127.0.0.0/8 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
  add iptables -m owner --uid-owner "$U" -d "$cidr" -j REJECT
done
for cidr in ::1/128 fc00::/7 fe80::/10; do
  add ip6tables -m owner --uid-owner "$U" -d "$cidr" -j REJECT
done
