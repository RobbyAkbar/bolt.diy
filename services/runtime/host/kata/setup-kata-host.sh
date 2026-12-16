#!/usr/bin/env bash
# One-time, idempotent host setup for Kata sandboxes: Kata Containers (pinned, checksummed), a dedicated Docker
# daemon in its own network namespace with Kata as its runtime, and its egress firewall.
# The host's main Docker daemon is not touched. Run as root from this directory's checkout.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
HOST_DIR=$HERE/..
. "$HOST_DIR/lib-offline.sh"
SANDBOX_IMAGE=${SANDBOX_IMAGE:-bolt-sandbox:latest}

# Kata 4.4.0 (2026-11-17), checksum from the GitHub release asset digest.
KATA_VERSION=4.4.0
KATA_SHA256=ccbc0cbc591089d0c57012b78da64b23ef43e0bac0f869dc7bfebe8588c33986
KATA_URL=https://github.com/kata-containers/kata-containers/releases/download/$KATA_VERSION/kata-static-$KATA_VERSION-amd64.tar.zst

[ -e /dev/kvm ] || { echo "/dev/kvm missing: this host cannot run Kata"; exit 1; }

if [ "$(cat /opt/kata/VERSION 2>/dev/null)" != "$KATA_VERSION" ]; then
  tmp=$(mktemp -d)
  trap 'rm -r -f "${tmp:?}"' EXIT
  # KATA_TARBALL: the packaged copy, for hosts without internet. Still checksummed below.
  if [ -n "${KATA_TARBALL:-}" ]; then cp "$KATA_TARBALL" "$tmp/kata.tar.zst"; else curl -fsSL -o "$tmp/kata.tar.zst" "$KATA_URL"; fi
  echo "$KATA_SHA256  $tmp/kata.tar.zst" | sha256sum -c -
  [ -d /opt/kata ] && mv /opt/kata "/opt/kata.old-$(date +%s)"
  tar --zstd -xf "$tmp/kata.tar.zst" -C / --no-same-owner
fi

getent group bolt-vm-docker >/dev/null || groupadd --system bolt-vm-docker

install -m 0755 "$HERE/bolt-vm-netns.sh" /usr/local/sbin/bolt-vm-netns
install -m 0755 "$HERE/bolt-vm-firewall.sh" /usr/local/sbin/bolt-vm-firewall
install -m 0755 "$HERE/firewalld-sync.sh" /usr/local/sbin/firewalld-sync
install -m 0755 "$HERE/../egress-rules.sh" /usr/local/sbin/egress-rules
install -d /etc/bolt-vm-docker
install -m 0644 "$HERE/daemon.json" /etc/bolt-vm-docker/daemon.json
install -m 0644 "$HERE/containerd.toml" /etc/bolt-vm-docker/containerd.toml
for unit in bolt-vm-netns.service bolt-vm-firewall.service bolt-vm-firewall.timer bolt-vm-containerd.service bolt-vm-docker.service; do
  install -m 0644 "$HERE/$unit" "/etc/systemd/system/$unit"
done

# Second layer next to bolt-vm-firewall: firewalld forwards the sandbox range only through a policy that
# rejects the same destinations (filled by firewalld-sync). Zones and policies can only be created permanently, hence the one reload.
if systemctl is-active --quiet firewalld; then
  fw() { firewall-cmd --permanent "$@" >/dev/null; }
  changed=0
  firewall-cmd --permanent --get-zones | grep -qw bolt-vm || { fw --new-zone=bolt-vm; changed=1; }
  firewall-cmd --permanent --zone=bolt-vm --query-source=10.210.0.0/15 >/dev/null || { fw --zone=bolt-vm --add-source=10.210.0.0/15; changed=1; }
  if firewall-cmd --permanent --zone=bolt-vm --query-source=10.210.0.0/16 >/dev/null; then
    fw --zone=bolt-vm --remove-source=10.210.0.0/16
    changed=1
  fi
  firewall-cmd --permanent --get-policies | grep -qw bolt-vm-egress || { fw --new-policy=bolt-vm-egress; changed=1; }
  firewall-cmd --permanent --policy=bolt-vm-egress --query-ingress-zone=bolt-vm >/dev/null || { fw --policy=bolt-vm-egress --add-ingress-zone=bolt-vm; changed=1; }
  firewall-cmd --permanent --policy=bolt-vm-egress --query-egress-zone=ANY >/dev/null || { fw --policy=bolt-vm-egress --add-egress-zone=ANY; changed=1; }
  # Target and rich rules (the reject list, DNS, allowlist) are not set here: bolt-vm-firewall syncs them from
  # /etc/rakit/egress.env through firewalld-sync, on every timer tick.
  # The main daemon (iptables+firewalld backend) re-adds its own rules on reload.
  [ "$changed" = 0 ] || firewall-cmd --reload >/dev/null
fi

systemctl daemon-reload
systemctl enable --now bolt-vm-firewall.service bolt-vm-firewall.timer
systemctl restart bolt-vm-firewall.service
systemctl enable --now bolt-vm-netns.service
systemctl enable --now bolt-vm-containerd.service
systemctl enable --now bolt-vm-docker.service

# The daemon has no build network on purpose; reuse the image built for the rootless sandbox daemon.
VM_DOCKER="docker -H unix:///run/bolt-vm-docker/docker.sock"
for _ in $(seq 1 30); do $VM_DOCKER info >/dev/null 2>&1 && break; sleep 1; done
VM_SOCK=unix:///run/bolt-vm-docker/docker.sock
if [ -n "${RAKIT_IMAGES_DIR:-}" ]; then
  sandbox_image "$VM_SOCK" "$RAKIT_IMAGES_DIR"
else
  SRC_SOCK=${SRC_SOCK:-/run/user/$(id -u bolt-sandbox)/docker.sock}
  if [ -S "$SRC_SOCK" ]; then
    docker -H "unix://$SRC_SOCK" save "$SANDBOX_IMAGE" | $VM_DOCKER load
    # Only here: the base image exists on the VM daemon (no network to build it there).
    site_image "$VM_SOCK" "$SANDBOX_IMAGE"
  fi
fi

echo "Kata sandbox daemon ready: socket /run/bolt-vm-docker/docker.sock, group bolt-vm-docker (gid $(getent group bolt-vm-docker | cut -d: -f3))"
echo "Verify with: $HERE/verify-kata-host.sh"
