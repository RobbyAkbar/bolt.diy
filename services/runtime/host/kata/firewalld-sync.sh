#!/bin/sh
# Brings firewalld policy bolt-vm-egress to the desired state read on stdin (egress-rules.sh firewalld: rich rules,
# then one `target ACCEPT|REJECT` line). Only the difference is applied and firewalld is reloaded once, and only when
# something changed (the timer runs every minute). Rules that are no longer desired are removed.
#
#   firewalld-sync.sh [--current <file> [--current-target <T>]]   (the options are for tests)
#
# BOLT_FIREWALL_DRY_RUN=1 prints `add <rule>`, `remove <rule>`, `target <X>` and `reload` instead of calling firewall-cmd.
set -eu
POLICY=bolt-vm-egress
current_file= current_target=
while [ $# -gt 0 ]; do
  case $1 in
    --current) current_file=$2; shift 2 ;;
    --current-target) current_target=$2; shift 2 ;;
    *) echo "usage: $0 [--current <file> [--current-target <T>]]" >&2; exit 2 ;;
  esac
done

tmp=$(mktemp -d)
trap 'rm -r -f "${tmp:?}"' EXIT
cat > "$tmp/input"
target=$(sed -n 's/^target //p' "$tmp/input" | tail -n 1)
[ -n "$target" ] || { echo "firewalld-sync: no target line in the desired state" >&2; exit 2; }
grep '^rule ' "$tmp/input" > "$tmp/desired" || true

fwc() { firewall-cmd --permanent --policy=$POLICY "$@"; }
if [ -n "$current_file" ]; then
  grep -v '^$' "$current_file" > "$tmp/current" || true
else
  fwc --list-rich-rules | grep -v '^$' > "$tmp/current" || true
  current_target=$(fwc --get-target)
fi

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
[ -z "$changed" ] || { if [ -n "$dry" ]; then echo reload; else firewall-cmd --reload >/dev/null; fi; }
