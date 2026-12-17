#!/bin/sh
# Verifies the tools inside a sandbox image, offline.
#
#   check-image.sh <image> "<toolchains>"     e.g. check-image.sh bolt-sandbox:site "node python java"
#
# Prints one `PASS <tool>` or `FAIL <tool>` line per tool; exit 0 only when all pass.
# Unknown toolchain word: exit 2.
set -eu

[ $# -eq 2 ] || { echo "usage: $0 <image> \"<toolchains>\"" >&2; exit 2; }
image=$1
script='rc=0
t() { n=$1; shift; if "$@" >/dev/null 2>&1; then echo "PASS $n"; else echo "FAIL $n"; rc=1; fi; }
t rg rg --version
t ctags ctags --version
t gitleaks gitleaks version
'
for w in $2; do
  case $w in
    node) script="${script}t node node -v
t npm npm -v
" ;;
    python) script="${script}t python3 python3 -V
t pip pip -V
" ;;
    dotnet) script="${script}t dotnet dotnet --version
" ;;
    java) script="${script}t java java -version
t mvn mvn -v
" ;;
    go) script="${script}t go go version
" ;;
    php) script="${script}t php php -v
t composer composer -V
" ;;
    *) echo "check-image: unknown toolchain: $w" >&2; exit 2 ;;
  esac
done
script="${script}exit \$rc"

exec docker run --rm --network none "$image" sh -c "$script"
