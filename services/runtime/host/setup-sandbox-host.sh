#!/usr/bin/env bash
# One-time, idempotent host setup for bolt sandboxes: a rootless Docker daemon owned by the
# unprivileged `bolt-sandbox` user, plus an egress firewall for everything that user runs.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
USER_NAME=bolt-sandbox

apt-get install -y uidmap slirp4netns dbus-user-session

id "$USER_NAME" >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin "$USER_NAME"
grep -q "^$USER_NAME:" /etc/subuid || echo "$USER_NAME:300000:65536" >> /etc/subuid
grep -q "^$USER_NAME:" /etc/subgid || echo "$USER_NAME:300000:65536" >> /etc/subgid

UID_N=$(id -u "$USER_NAME")
RUNTIME_DIR=/run/user/$UID_N

# Firewall first, so the daemon never runs without it.
install -m 0755 "$HERE/bolt-sandbox-firewall.sh" /usr/local/sbin/bolt-sandbox-firewall
sed "s/@UID@/$UID_N/g" "$HERE/bolt-sandbox-firewall.service" > /etc/systemd/system/bolt-sandbox-firewall.service
systemctl daemon-reload
systemctl enable --now bolt-sandbox-firewall.service

loginctl enable-linger "$USER_NAME"
for _ in $(seq 1 30); do [ -S "$RUNTIME_DIR/bus" ] && break; sleep 1; done

as_user() { sudo -u "$USER_NAME" env XDG_RUNTIME_DIR="$RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="unix:path=$RUNTIME_DIR/bus" HOME="$(getent passwd "$USER_NAME" | cut -d: -f6)" "$@"; }

as_user systemctl --user is-active --quiet docker || as_user dockerd-rootless-setuptool.sh install
as_user systemctl --user enable --now docker
for _ in $(seq 1 30); do [ -S "$RUNTIME_DIR/docker.sock" ] && break; sleep 1; done
[ -S "$RUNTIME_DIR/docker.sock" ] || { echo "rootless docker socket did not appear"; exit 1; }

cat > /etc/bolt-sandbox.env <<EOF
RUNTIME_DOCKER_SOCKET=$RUNTIME_DIR/docker.sock
RUNTIME_DOCKER_SOCKET_HOST=$RUNTIME_DIR/docker.sock
RUNTIME_DOCKER_GID=$(stat -c %g "$RUNTIME_DIR/docker.sock")
EOF
chmod 0644 /etc/bolt-sandbox.env
echo "OK: rootless Docker for $USER_NAME at $RUNTIME_DIR/docker.sock"
