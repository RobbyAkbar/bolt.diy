#!/bin/sh
# Brings firewalld policy bolt-vm-egress to the desired state read on stdin (egress-rules.sh firewalld: rich rules,
# then one `target ACCEPT|REJECT` line). Only the difference is applied and firewalld is reloaded once, and only when
# something changed (the timer runs every minute). Rules that are no longer desired are removed.
#
#   firewalld-sync.sh [--current <file> [--current-target <T>] [--runtime <file>] [--runtime-target <T>]]   (tests)
#
# BOLT_FIREWALL_DRY_RUN=1 prints `add <rule>`, `remove <rule>`, `target <X>` and `reload` instead of calling firewall-cmd.
set -eu
POLICY=bolt-vm-egress
current_file= current_target= runtime_file= runtime_target=
while [ $# -gt 0 ]; do
  case $1 in
    --current) current_file=$2; shift 2 ;;
    --current-target) current_target=$2; shift 2 ;;
    --runtime) runtime_file=$2; shift 2 ;;
    --runtime-target) runtime_target=$2; shift 2 ;;
    *) echo "usage: $0 [--current <file> [--current-target <T>] [--runtime <file>] [--runtime-target <T>]]" >&2; exit 2 ;;
  esac
done

tmp=$(mktemp -d)
trap 'rm -r -f "${tmp:?}"' EXIT
cat > "$tmp/input"
target=$(sed -n 's/^target //p' "$tmp/input" | tail -n 1)
[ -n "$target" ] || { echo "firewalld-sync: no target line in the desired state" >&2; exit 2; }
grep '^rule ' "$tmp/input" > "$tmp/desired" || true

fwc() { firewall-cmd --permanent --policy=$POLICY "$@"; }
# Output is captured first so a firewall-cmd failure exits (set -e) instead of looking like an empty list.
lines_of() { printf '%s\n' "$1" | grep -v '^$' || true; }
if [ -n "$current_file" ]; then
  cur=$(cat "$current_file")
  # Tests: runtime defaults to the permanent state unless --runtime / --runtime-target say otherwise.
  if [ -n "$runtime_file" ]; then run=$(cat "$runtime_file"); else run=$cur; fi
  [ -n "$runtime_target" ] || runtime_target=$current_target
else
  cur=$(fwc --list-rich-rules)
  current_target=$(fwc --get-target)
  run=$(firewall-cmd --policy=$POLICY --list-rich-rules)
  # firewalld 2.x reads a policy's target only with --permanent; the runtime one is a line of --info-policy.
  info=$(firewall-cmd --info-policy=$POLICY)
  runtime_target=$(printf '%s\n' "$info" | sed -n 's/^[[:space:]]*target:[[:space:]]*//p' | head -n 1)
  [ -n "$runtime_target" ] || { echo "firewalld-sync: cannot read the runtime target of $POLICY" >&2; exit 1; }
fi
lines_of "$cur" > "$tmp/current"
lines_of "$run" > "$tmp/runtime"

dry=
[ "${BOLT_FIREWALL_DRY_RUN:-}" = 1 ] && dry=1
changed=
act() { # act <verb> <rule>
  changed=1
  if [ -n "$dry" ]; then printf '%s %s\n' "$1" "$2"; else fwc "--$1-rich-rule=$2" >/dev/null; fi
}

while IFS= read -r rule; do [ -z "$rule" ] || act remove "$rule"; done <<EOT
$(grep -Fxv -f "$tmp/desired" "$tmp/current" || true)
EOT
while IFS= read -r rule; do [ -z "$rule" ] || act add "$rule"; done <<EOT
$(grep -Fxv -f "$tmp/current" "$tmp/desired" || true)
EOT
if [ "$target" != "$current_target" ]; then
  changed=1
  if [ -n "$dry" ]; then echo "target $target"; else fwc "--set-target=$target" >/dev/null; fi
fi
# A reload that failed earlier leaves runtime behind permanent: retry it every tick until runtime converges.
if [ "$target" != "$runtime_target" ] || [ -n "$(grep -Fxv -f "$tmp/desired" "$tmp/runtime" || true)" ] || [ -n "$(grep -Fxv -f "$tmp/runtime" "$tmp/desired" || true)" ]; then
  changed=1
fi
[ -z "$changed" ] || { if [ -n "$dry" ]; then echo reload; else firewall-cmd --reload >/dev/null; fi; }
