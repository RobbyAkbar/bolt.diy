#!/usr/bin/env bash
# One-time, idempotent host setup: a rootless Docker daemon owned by an unprivileged user, plus an egress
# firewall for everything that user runs. Usage: setup-sandbox-host.sh [bolt-sandbox|bolt-deploy]
#   bolt-sandbox  dev sandboxes (default)
#   bolt-deploy   deployed apps (*.apps domain), kept off the sandbox daemon
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root"; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
HOST_DIR=$HERE
. "$HERE/lib-offline.sh"
USER_NAME=${1:-bolt-sandbox}
case "$USER_NAME" in
  bolt-sandbox) SUBID_BASE=300000; POOL=10.200.0.0/16 ;;
  bolt-deploy) SUBID_BASE=400000; POOL=10.201.0.0/16 ;;
  *) echo "unknown user $USER_NAME (bolt-sandbox|bolt-deploy)"; exit 2 ;;
esac
FW="$USER_NAME-firewall"

need_pkgs uidmap slirp4netns dbus-user-session acl nftables

id "$USER_NAME" >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin "$USER_NAME"
grep -q "^$USER_NAME:" /etc/subuid || echo "$USER_NAME:$SUBID_BASE:65536" >> /etc/subuid
grep -q "^$USER_NAME:" /etc/subgid || echo "$USER_NAME:$SUBID_BASE:65536" >> /etc/subgid

UID_N=$(id -u "$USER_NAME")
RUNTIME_DIR=/run/user/$UID_N

# Firewall first, so the daemon never runs without it.
install -m 0755 "$HERE/egress-rules.sh" /usr/local/sbin/egress-rules
install -m 0755 "$HERE/bolt-sandbox-firewall.sh" /usr/local/sbin/bolt-sandbox-firewall
sed -e "s/@UID@/$UID_N/g" -e "s/@USER@/$USER_NAME/g" "$HERE/bolt-sandbox-firewall.service" > "/etc/systemd/system/$FW.service"
sed "s/@USER@/$USER_NAME/g" "$HERE/bolt-sandbox-firewall.timer" > "/etc/systemd/system/$FW.timer"
systemctl daemon-reload
systemctl enable --now "$FW.service"
systemctl restart "$FW.service"
systemctl enable --now "$FW.timer"

# The runtime service container runs as uid 1000 (`node`) and needs to traverse the 0700 runtime dir to reach
# the socket (the socket itself is group-accessible via group_add). /run is tmpfs, so re-grant on every creation.
install -d "/etc/systemd/system/user-runtime-dir@$UID_N.service.d"
cat > "/etc/systemd/system/user-runtime-dir@$UID_N.service.d/bolt-acl.conf" <<EOF
[Service]
ExecStartPost=/usr/bin/setfacl -m u:1000:x $RUNTIME_DIR
EOF
systemctl daemon-reload

loginctl enable-linger "$USER_NAME"
for _ in $(seq 1 30); do [ -d "$RUNTIME_DIR" ] && break; sleep 1; done
setfacl -m u:1000:x "$RUNTIME_DIR"
for _ in $(seq 1 30); do [ -S "$RUNTIME_DIR/bus" ] && break; sleep 1; done

# RAKIT_RUN is the same prefix for lib-offline.sh (values contain no spaces).
RAKIT_RUN="sudo -u $USER_NAME env XDG_RUNTIME_DIR=$RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS=unix:path=$RUNTIME_DIR/bus HOME=$(getent passwd "$USER_NAME" | cut -d: -f6)"
as_user() { $RAKIT_RUN "$@"; }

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
desired=$(rootless_daemon_json "$POOL" "${RAKIT_DOCKER_MIRROR:-}")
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

# The runtime service never builds images (its socket guard refuses it); they are loaded or built here.
DOCKER_SOCK_URL="unix://$RUNTIME_DIR/docker.sock"
if [ "$USER_NAME" = bolt-sandbox ]; then
  sandbox_image "$DOCKER_SOCK_URL" "${RAKIT_IMAGES_DIR:-}"
else
  deploy_images "$DOCKER_SOCK_URL" "${RAKIT_IMAGES_DIR:-}"
fi
[ -n "${RAKIT_IMAGES_DIR:-}" ] || probe_image "$DOCKER_SOCK_URL"

cat > "/etc/$USER_NAME.env" <<EOF
RUNTIME_DOCKER_SOCKET=$RUNTIME_DIR/docker.sock
RUNTIME_DOCKER_SOCKET_HOST=$RUNTIME_DIR/docker.sock
RUNTIME_DOCKER_GID=$(stat -c %g "$RUNTIME_DIR/docker.sock")
EOF
chmod 0644 "/etc/$USER_NAME.env"
echo "OK: rootless Docker for $USER_NAME at $RUNTIME_DIR/docker.sock"
