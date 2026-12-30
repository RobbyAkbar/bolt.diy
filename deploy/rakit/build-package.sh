#!/usr/bin/env bash
# Builds the offline release package on the vendor's build machine (internet + docker):
#
#   build-package.sh <x.y.z> [--toolchains node,python,...] [--feed DIR] [--out DIR]     (default out: dist/)
#
# The dotnet toolchain needs --feed (and only it takes one): a directory with VERSION,
# templates/Microo.Templates.<VERSION>.nupkg, nuget/*.nupkg and npm/_cacache (an npm cache folder).
# Produces <out>/rakit-<x.y.z>.tar.gz with one top directory rakit-<x.y.z>/ (layout: see PACKAGE LAYOUT below).
# Runs on Linux or macOS (bash 3.2 ok; tar is GNU or bsdtar, sha is sha256sum or shasum). Docker is needed for the
# images, curl for the Kata tarball. Image tags are pinned (no digests: the registries' tags are what the spec names).
#
# PACKAGE LAYOUT
#   rakit lib/ compose.yaml rakit.env.example templates/{Caddyfile,dex.yaml} VERSION TOOLCHAINS
#   FEEDS       dotnet only: `dotnet <feed version>` and `sdk <digest of the shipped dotnet/sdk image>`; deploy.tar
#               then also carries rakit-feed-dotnet:<feed version> and the dotnet sdk and aspnet images
#   host/       services/runtime/host/* plus check-image.sh (from services/runtime/image)
#   images/     host.tar sandbox.tar deploy.tar
#   kata/       kata-static-<ver>-amd64.tar.zst (sha256 checked against setup-kata-host.sh)
#   docs/       deploy/rakit/docs (required)
#   SHA256SUMS  every other file, `sha256sum -c` format
set -euo pipefail

die() { echo "build-package: $*" >&2; exit "${2:-1}"; }
usage() { echo "usage: $0 <x.y.z> [--toolchains node,python,...] [--feed DIR] [--out DIR]" >&2; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd -P) || die "cannot resolve the script directory"
REPO=$(cd "$HERE/../.." && pwd -P) || die "cannot resolve the repository root"

APP_IMG_TARGET=bolt-ai-production
HOST_IMAGES_3P="caddy:2.10.2-alpine quay.io/oauth2-proxy/oauth2-proxy:v7.12.0 ghcr.io/dexidp/dex:v2.44.0"
DEPLOY_IMAGES_3P="postgres:16-alpine mariadb:11 mcr.microsoft.com/mssql/server:2022-latest node:22-slim nginx:alpine python:3.12-slim"
EDGE_IMG=bolt-apps-edge:1
SDK_IMG=mcr.microsoft.com/dotnet/sdk:10.0
ASPNET_IMG=mcr.microsoft.com/dotnet/aspnet:10.0
PLAT=linux/amd64 # the Kata tarball and the customer hosts are amd64; an arm64 build Mac must not leak arm64 images

[ $# -ge 1 ] || usage
VERSION=$1; shift
printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "build-package: version must be x.y.z, got: $VERSION" >&2; exit 2; }

TC="node python"
OUT=$REPO/dist
FEED=
while [ $# -gt 0 ]; do
  case $1 in
    --toolchains) [ $# -ge 2 ] || usage; TC=$(printf '%s' "$2" | tr ',' ' '); shift 2 ;;
    --feed) [ $# -ge 2 ] || usage; FEED=$2; shift 2 ;;
    --out) [ $# -ge 2 ] || usage; OUT=$2; shift 2 ;;
    *) usage ;;
  esac
done
for w in $TC; do printf '%s\n' "$w" | grep -Eq '^[a-z]+$' || die "bad toolchain word: $w" 2; done
[ -n "$TC" ] || die "empty toolchain list" 2
case " $TC " in
  *" dotnet "*) [ -n "$FEED" ] || die "toolchain dotnet needs --feed <dir> (output of Microo-Template eng/offline-feed.sh, then eng/offline-feed-npm.sh)" 2 ;;
  *) [ -z "$FEED" ] || die "--feed is only for the dotnet toolchain (--toolchains ...,dotnet)" 2 ;;
esac

if command -v sha256sum >/dev/null 2>&1; then _sha() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then _sha() { shasum -a 256 "$1" | awk '{print $1}'; }
else die "need sha256sum or shasum"; fi

# Inputs first: a missing one must fail before any slow docker work.
for f in rakit compose.yaml rakit.env.example templates/Caddyfile; do [ -f "$HERE/$f" ] || die "missing input: deploy/rakit/$f"; done
[ -d "$HERE/lib" ] || die "missing input: deploy/rakit/lib"
[ -f "$HERE/docs/INSTALL.md" ] || die "missing input: deploy/rakit/docs (INSTALL.md)"
for f in deploy/auth/dex.example.yaml services/runtime/image/check-image.sh services/runtime/image/Dockerfile \
  services/runtime/Dockerfile Dockerfile services/runtime/src/deploy-target.ts services/runtime/host/kata/setup-kata-host.sh \
  services/runtime/host/lib-offline.sh services/runtime/host/verify-sandbox-host.sh; do [ -f "$REPO/$f" ] || die "missing input: $f"; done

FEEDV=
if [ -n "$FEED" ]; then
  [ -d "$FEED" ] || die "--feed is not a directory: $FEED" 2
  FEED=$(CDPATH= cd "$FEED" && pwd -P) || die "cannot resolve --feed" 2
  [ -f "$FEED/VERSION" ] || die "missing VERSION in the feed: $FEED" 2
  FEEDV=$(cat "$FEED/VERSION") || die "cannot read $FEED/VERSION" 2
  # It becomes a docker tag, a file name and a check-image.sh argument: one x.y.z(-suffix) word.
  case $FEEDV in *[!A-Za-z0-9.-]*) die "feed VERSION is not one x.y.z(-suffix) word" 2 ;; esac
  printf '%s\n' "$FEEDV" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$' || die "feed VERSION is not x.y.z(-suffix): $FEEDV" 2
  set -- "$FEED"/templates/*.nupkg
  [ $# -eq 1 ] && [ "$1" = "$FEED/templates/Microo.Templates.$FEEDV.nupkg" ] && [ -f "$1" ] ||
    die "the feed needs exactly templates/Microo.Templates.$FEEDV.nupkg and no other template nupkg: $FEED" 2
  set -- "$FEED"/nuget/*.nupkg
  [ -f "$1" ] || die "no nuget/*.nupkg in the feed: $FEED" 2
  [ -d "$FEED/npm/_cacache" ] || die "no npm/_cacache in the feed (run Microo-Template eng/offline-feed-npm.sh): $FEED" 2
fi

DIRTY=$(cd "$REPO" && git status --porcelain) || die "git status failed"
[ -z "$DIRTY" ] || die "working tree is not clean (untracked files count: docker build sends them into the context). Commit, stash or move:
$DIRTY"

# The edge Dockerfile lives in the runtime source (one place); \n is a literal escape inside the TS string.
EDGE_DF=$(sed -n "s/^export const EDGE_DOCKERFILE = '\(.*\)';\$/\1/p" "$REPO/services/runtime/src/deploy-target.ts") || die "cannot read EDGE_DOCKERFILE"
[ -n "$EDGE_DF" ] || die "EDGE_DOCKERFILE not found in services/runtime/src/deploy-target.ts"

KSH=$REPO/services/runtime/host/kata/setup-kata-host.sh
KATA_VERSION=$(sed -n 's/^KATA_VERSION=//p' "$KSH") || die "cannot read KATA_VERSION"
KATA_SHA256=$(sed -n 's/^KATA_SHA256=//p' "$KSH")
[ -z "${RAKIT_BUILD_KATA_SHA256:-}" ] || { [ "${RAKIT_BUILD_TEST:-}" = 1 ] && KATA_SHA256=$RAKIT_BUILD_KATA_SHA256 || die "RAKIT_BUILD_KATA_SHA256 is a test hook (needs RAKIT_BUILD_TEST=1); unset it"; }
[ -n "$KATA_VERSION" ] && [ -n "$KATA_SHA256" ] || die "KATA_VERSION/KATA_SHA256 not found in setup-kata-host.sh"
KATA_FILE=kata-static-$KATA_VERSION-amd64.tar.zst
KATA_URL=https://github.com/kata-containers/kata-containers/releases/download/$KATA_VERSION/$KATA_FILE

# verify's probe image (one place: verify-sandbox-host.sh); it runs on both rootless daemons, so both tars carry it.
PROBE_IMG=$(sed -n 's/^PROBE_IMAGE=//p' "$REPO/services/runtime/host/verify-sandbox-host.sh") || die "cannot read PROBE_IMAGE"
[ -n "$PROBE_IMG" ] || die "PROBE_IMAGE not found in services/runtime/host/verify-sandbox-host.sh"

APP=rakit/app:$VERSION
RUNTIME=rakit/runtime:$VERSION
SANDBOX=bolt-sandbox:$VERSION
# Empty without dotnet, so those packages get the same docker calls as before.
FEED_IMG=
FEED_IMGS=
if [ -n "$FEED" ]; then
  FEED_IMG=rakit-feed-dotnet:$FEEDV
  FEED_IMGS="$FEED_IMG $SDK_IMG $ASPNET_IMG"
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/rakit-build.XXXXXX") || die "mktemp failed"
trap 'rm -rf "$WORK"' EXIT
PKG=rakit-$VERSION
S=$WORK/$PKG
mkdir -p "$S/images" "$S/kata" "$S/templates" "$S/host" || die "cannot create the staging directory"

echo "== images: build"
docker build --platform "$PLAT" --target "$APP_IMG_TARGET" -t "$APP" "$REPO" || die "docker build $APP failed"
docker build --platform "$PLAT" -t "$RUNTIME" "$REPO/services/runtime" || die "docker build $RUNTIME failed"
FEED_ARGS=()
if [ -n "$FEED" ]; then
  # Pulled once, before the sandbox build: the SDK in the sandbox and the one in deploy.tar are the same.
  docker pull --platform "$PLAT" "$SDK_IMG" || die "docker pull $SDK_IMG failed"
  DIGESTS=$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$SDK_IMG") || die "docker image inspect $SDK_IMG failed"
  SDK_DIGEST=$(printf '%s\n' "$DIGESTS" | sed -n "s|^${SDK_IMG%:*}@\(sha256:[0-9a-f]*\)\$|\1|p" | sed -n 1p)
  [ -n "$SDK_DIGEST" ] || die "no repository digest for $SDK_IMG"
  FEED_ARGS=(--build-context "feeds=$FEED" --build-context "dotnet=docker-image://${SDK_IMG%:*}@$SDK_DIGEST")
fi
docker build --platform "$PLAT" --build-arg "TOOLCHAINS=$TC" ${FEED_ARGS[@]+"${FEED_ARGS[@]}"} -t "$SANDBOX" "$REPO/services/runtime/image" || die "docker build $SANDBOX failed"
printf '%b\n' "$EDGE_DF" | docker build --platform "$PLAT" -t "$EDGE_IMG" - || die "docker build $EDGE_IMG failed"
if [ -n "$FEED" ]; then
  printf 'FROM scratch\nCOPY nuget /nuget\nCOPY npm /npm\n' | docker build --platform "$PLAT" -t "$FEED_IMG" -f - "$FEED" || die "docker build $FEED_IMG failed"
fi

echo "== images: pull"
for i in $HOST_IMAGES_3P $DEPLOY_IMAGES_3P ${FEED:+"$ASPNET_IMG"} $PROBE_IMG; do docker pull --platform "$PLAT" "$i" || die "docker pull $i failed"; done

for i in $APP $RUNTIME $SANDBOX $EDGE_IMG $HOST_IMAGES_3P $DEPLOY_IMAGES_3P $FEED_IMGS $PROBE_IMG; do
  arch=$(docker image inspect -f '{{.Architecture}}' "$i") || die "docker image inspect $i failed"
  [ "$arch" = amd64 ] || die "image $i is $arch, not amd64"
done

echo "== sandbox image check"
sh "$REPO/services/runtime/image/check-image.sh" "$SANDBOX" "$TC" ${FEEDV:+"$FEEDV"} || die "sandbox image check failed"

echo "== images: save"
# shellcheck disable=SC2086
docker save -o "$S/images/host.tar" "$APP" "$RUNTIME" $HOST_IMAGES_3P || die "docker save host.tar failed"
docker save -o "$S/images/sandbox.tar" "$SANDBOX" "$PROBE_IMG" || die "docker save sandbox.tar failed"
# shellcheck disable=SC2086
docker save -o "$S/images/deploy.tar" "$EDGE_IMG" $DEPLOY_IMAGES_3P $FEED_IMGS "$PROBE_IMG" || die "docker save deploy.tar failed"

echo "== kata $KATA_VERSION"
curl -fsSL -o "$S/kata/$KATA_FILE" "$KATA_URL" || die "download of $KATA_URL failed"
[ "$(_sha "$S/kata/$KATA_FILE")" = "$KATA_SHA256" ] || die "kata tarball sha256 mismatch"

echo "== files"
cp "$HERE/rakit" "$HERE/compose.yaml" "$HERE/rakit.env.example" "$S/" || die "copy failed"
cp -R "$HERE/lib" "$S/lib" || die "copy lib failed"
cp "$HERE/templates/Caddyfile" "$S/templates/" || die "copy Caddyfile failed"
cp "$REPO/deploy/auth/dex.example.yaml" "$S/templates/dex.yaml" || die "copy dex.yaml failed"
cp -R "$REPO/services/runtime/host/." "$S/host/" || die "copy host failed"
cp "$REPO/services/runtime/image/check-image.sh" "$S/host/check-image.sh" || die "copy check-image.sh failed"
cp -R "$HERE/docs" "$S/docs" || die "copy docs failed"
printf '%s\n' "$VERSION" > "$S/VERSION"
printf '%s\n' "$TC" > "$S/TOOLCHAINS"
[ -z "$FEED" ] || printf 'dotnet %s\nsdk %s\n' "$FEEDV" "$SDK_DIGEST" > "$S/FEEDS" || die "writing FEEDS failed"

# Dotenv files, dev overrides and dev docs never ship (the template env files are *.example, which stay).
find "$S" \( -name '.env*' -o -name 'node_modules' -o -name '.superpowers' -o -name 'superpowers' -o -name 'docker-compose.override.yml' -o -name '.DS_Store' \) -prune -exec rm -rf {} + || die "cleanup failed"
LINKS=$(find "$S" -type l) || die "symlink scan failed"
[ -z "$LINKS" ] || die "symlinks in the package (they would not be in SHA256SUMS): $LINKS"
chmod -R u+rwX,go+rX,go-w "$S" || die "chmod failed"

echo "== SHA256SUMS"
LIST=$WORK/files
(cd "$S" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort) > "$LIST" || die "listing failed"
: > "$S/SHA256SUMS"
while IFS= read -r f; do printf '%s  %s\n' "$(_sha "$S/$f")" "$f" >> "$S/SHA256SUMS" || die "writing SHA256SUMS failed"; done < "$LIST"
echo SHA256SUMS >> "$LIST"

# Last guard over exactly what will be archived.
if sed 's|^|/|' "$LIST" | grep -E '/\.env|/node_modules/|/\.superpowers/|/superpowers/|docker-compose\.override' >/dev/null; then die "forbidden file in the package list"; fi

echo "== archive"
mkdir -p "$OUT" || die "cannot create $OUT"
TMP=$OUT/$PKG.tar.gz.partial
# Reproducible apart from the image tars: sorted entries, fixed mtime/owner, no gzip name/time.
find "$S" -exec touch -t 202001010000 {} + || die "touch failed"
if tar --version 2>/dev/null | grep -q GNU; then OWN="--owner=0 --group=0 --numeric-owner"; else OWN="--uid 0 --gid 0 --numeric-owner"; fi
# shellcheck disable=SC2086
(cd "$WORK" && sed "s|^|$PKG/|" "$LIST" | COPYFILE_DISABLE=1 tar $OWN -cf - -T -) | gzip -n > "$TMP" || { rm -f "$TMP"; die "tar failed"; }
mv "$TMP" "$OUT/$PKG.tar.gz" || die "cannot move the archive into place"
echo "Built $OUT/$PKG.tar.gz ($(wc -c < "$OUT/$PKG.tar.gz" | tr -d ' ') bytes)"
