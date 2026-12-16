# Shared by every rakit command. Expects RELEASE (set by the dispatcher). Sourced, not executed.

RAKIT_ETC=${RAKIT_ETC:-/etc/rakit}
RAKIT_ROOT=${RAKIT_ROOT:-/opt/rakit}
RAKIT_STATE=${RAKIT_STATE:-/var/lib/rakit}
# Host scripts (egress-rules.sh, ...) ship in the release next to rakit; tests point this at services/runtime/host.
RAKIT_HOST_SCRIPTS=${RAKIT_HOST_SCRIPTS:-$RELEASE/host}

die() {
  printf 'rakit: %s\n' "$*" >&2
  exit 2
}

rakit_help() {
  cat <<'HELP'
Usage: rakit <command> [args]

Commands:
  init       create /etc/rakit/rakit.env (asks a few questions, generates the secrets)
  validate   check rakit.env; prints "rakit.env ok" or one error line
  preflight  check this server (OS, kernel, Docker, ports, DNS, disk, TLS files)
  install    install this release: host setup, images, render, start
  verify     check that the installed system works
  render     regenerate the compose, Caddy and Dex files from rakit.env
  ca [file]  export Caddy's root certificate for client machines (internal TLS)
  backup [--out DIR]   stop the stack briefly and write a backup and a master key file
  restore <backup> (--master-key FILE | --without-master-key)
  upgrade <package>    back up, then move to a newer release
  support-bundle [--out DIR]   logs and versions for support, without secrets
  help       this text
HELP
}
