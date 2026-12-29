#!/bin/sh
# Verifies the tools inside a sandbox image, offline.
#
#   check-image.sh <image> "<toolchains>" [feed-version]
#     e.g. check-image.sh bolt-sandbox:site "node python java"
# With dotnet, feed-version also checks the offline NuGet and npm feed and the project template.
#
# Prints one `PASS <tool>` or `FAIL <tool>` line per tool; exit 0 only when all pass.
# Unknown toolchain word: exit 2.
set -eu

[ $# -eq 2 ] || [ $# -eq 3 ] || { echo "usage: $0 <image> \"<toolchains>\" [feed-version]" >&2; exit 2; }
image=$1
feed=
if [ $# -eq 3 ]; then
  # It goes into the script below, so only a version word is let through.
  case $3 in
    [0-9]*) case $3 in *[!A-Za-z0-9._+-]*) ;; *) feed=$3 ;; esac ;;
  esac
  [ -n "$feed" ] || { echo "check-image: not a feed version: $3" >&2; exit 2; }
fi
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
    dotnet) script="${script}t dotnet10 sh -c 'dotnet --version | grep -q \"^10[.]\"'
t postgres sh -c '/usr/lib/postgresql/*/bin/postgres --version'
t initdb sh -c '/usr/lib/postgresql/*/bin/initdb --version'
"
      [ -z "$feed" ] || script="${script}t feed sh -c '[ \"\$(cat /opt/rakit/feeds/VERSION)\" = $feed ] && [ -f /opt/rakit/feeds/NuGet.Config ] && [ -d /opt/rakit/feeds/npm/_cacache ] && ls /opt/rakit/feeds/nuget/*.nupkg'
t template dotnet new list microo-api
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
