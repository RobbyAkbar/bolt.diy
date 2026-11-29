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
install -m 0644 "$HERE/bolt-sandbox-firewall.timer" /etc/systemd/system/bolt-sandbox-firewall.timer
systemctl daemon-reload
systemctl enable --now bolt-sandbox-firewall.service
systemctl restart bolt-sandbox-firewall.service
systemctl enable --now bolt-sandbox-firewall.timer

loginctl enable-linger "$USER_NAME"
for _ in $(seq 1 30); do [ -S "$RUNTIME_DIR/bus" ] && break; sleep 1; done

as_user() { sudo -u "$USER_NAME" env XDG_RUNTIME_DIR="$RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="unix:path=$RUNTIME_DIR/bus" HOME="$(getent passwd "$USER_NAME" | cut -d: -f6)" "$@"; }

# Sandboxes share one host uid, so they share one inotify budget; raise it for many dev-server watchers.
cat > /etc/sysctl.d/90-bolt-sandbox.conf <<'EOF2'
fs.inotify.max_user_instances = 1024
fs.inotify.max_user_watches = 524288
EOF2
sysctl --quiet --load /etc/sysctl.d/90-bolt-sandbox.conf

# Each sandbox gets its own bridge network (DockerProvider) so sandboxes cannot reach each other; small /24
# pools leave room for many. (icc=false would need br_netfilter on the host, which also affects other stacks.)
HOME_DIR=$(getent passwd "$USER_NAME" | cut -d: -f6)
install -d -o "$USER_NAME" -g "$USER_NAME" "$HOME_DIR/.config/docker"
desired='{ "default-address-pools": [{ "base": "10.200.0.0/16", "size": 24 }] }'
restart=0
if [ "$(cat "$HOME_DIR/.config/docker/daemon.json" 2>/dev/null)" != "$desired" ]; then
  echo "$desired" > "$HOME_DIR/.config/docker/daemon.json"
  chown "$USER_NAME:$USER_NAME" "$HOME_DIR/.config/docker/daemon.json"
  restart=1
fi

[ -f "$HOME_DIR/.config/systemd/user/docker.service" ] || as_user dockerd-rootless-setuptool.sh install
as_user systemctl --user reset-failed docker 2>/dev/null || true
as_user systemctl --user enable --now docker
if [ "$restart" = 1 ]; then
  as_user systemctl --user restart docker
  # The socket is recreated; containers bind-mounting it (the runtime service) must restart too.
  docker ps -q --filter label=com.docker.compose.service=runtime | xargs -r docker restart >/dev/null
fi
for _ in $(seq 1 30); do [ -S "$RUNTIME_DIR/docker.sock" ] && break; sleep 1; done
[ -S "$RUNTIME_DIR/docker.sock" ] || { echo "rootless docker socket did not appear"; exit 1; }

cat > /etc/bolt-sandbox.env <<EOF
RUNTIME_DOCKER_SOCKET=$RUNTIME_DIR/docker.sock
RUNTIME_DOCKER_SOCKET_HOST=$RUNTIME_DIR/docker.sock
RUNTIME_DOCKER_GID=$(stat -c %g "$RUNTIME_DIR/docker.sock")
EOF
chmod 0644 /etc/bolt-sandbox.env
echo "OK: rootless Docker for $USER_NAME at $RUNTIME_DIR/docker.sock"
