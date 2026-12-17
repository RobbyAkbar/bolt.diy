#!/usr/bin/env bash
# Builds the offline release package on the vendor's build machine (internet + docker):
#
#   build-package.sh <x.y.z> [--toolchains node,python,...] [--out DIR]     (default out: dist/)
#
# Produces <out>/rakit-<x.y.z>.tar.gz with one top directory rakit-<x.y.z>/ (layout: see PACKAGE LAYOUT below).
# Runs on Linux or macOS (bash 3.2 ok; tar is GNU or bsdtar, sha is sha256sum or shasum). Docker is needed for the
# images, curl for the Kata tarball. Image tags are pinned (no digests: the registries' tags are what the spec names).
#
# PACKAGE LAYOUT
#   rakit lib/ compose.yaml rakit.env.example templates/{Caddyfile,dex.yaml} VERSION TOOLCHAINS
#   host/       services/runtime/host/* plus check-image.sh (from services/runtime/image)
#   images/     host.tar sandbox.tar deploy.tar
#   kata/       kata-static-<ver>-amd64.tar.zst (sha256 checked against setup-kata-host.sh)
#   docs/       deploy/rakit/docs (required)
#   SHA256SUMS  every other file, `sha256sum -c` format
set -euo pipefail

die() { echo "build-package: $*" >&2; exit "${2:-1}"; }
usage() { echo "usage: $0 <x.y.z> [--toolchains node,python,...] [--out DIR]" >&2; exit 2; }

HERE=$(cd "$(dirname "$0")" && pwd -P) || die "cannot resolve the script directory"
REPO=$(cd "$HERE/../.." && pwd -P) || die "cannot resolve the repository root"

APP_IMG_TARGET=bolt-ai-production
HOST_IMAGES_3P="caddy:2.10.2-alpine quay.io/oauth2-proxy/oauth2-proxy:v7.12.0 ghcr.io/dexidp/dex:v2.44.0"
DEPLOY_IMAGES_3P="postgres:16-alpine mariadb:11 mcr.microsoft.com/mssql/server:2022-latest node:22-slim nginx:alpine python:3.12-slim"
EDGE_IMG=bolt-apps-edge:1
PLAT=linux/amd64 # the Kata tarball and the customer hosts are amd64; an arm64 build Mac must not leak arm64 images

[ $# -ge 1 ] || usage
VERSION=$1; shift
printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "build-package: version must be x.y.z, got: $VERSION" >&2; exit 2; }

TC="node python"
OUT=$REPO/dist
while [ $# -gt 0 ]; do
  case $1 in
    --toolchains) [ $# -ge 2 ] || usage; TC=$(printf '%s' "$2" | tr ',' ' '); shift 2 ;;
    --out) [ $# -ge 2 ] || usage; OUT=$2; shift 2 ;;
    *) usage ;;
  esac
done
for w in $TC; do printf '%s\n' "$w" | grep -Eq '^[a-z]+$' || die "bad toolchain word: $w" 2; done
[ -n "$TC" ] || die "empty toolchain list" 2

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

WORK=$(mktemp -d "${TMPDIR:-/tmp}/rakit-build.XXXXXX") || die "mktemp failed"
trap 'rm -rf "$WORK"' EXIT
PKG=rakit-$VERSION
S=$WORK/$PKG
mkdir -p "$S/images" "$S/kata" "$S/templates" "$S/host" || die "cannot create the staging directory"

echo "== images: build"
docker build --platform "$PLAT" --target "$APP_IMG_TARGET" -t "$APP" "$REPO" || die "docker build $APP failed"
docker build --platform "$PLAT" -t "$RUNTIME" "$REPO/services/runtime" || die "docker build $RUNTIME failed"
docker build --platform "$PLAT" --build-arg "TOOLCHAINS=$TC" -t "$SANDBOX" "$REPO/services/runtime/image" || die "docker build $SANDBOX failed"
printf '%b\n' "$EDGE_DF" | docker build --platform "$PLAT" -t "$EDGE_IMG" - || die "docker build $EDGE_IMG failed"

echo "== images: pull"
for i in $HOST_IMAGES_3P $DEPLOY_IMAGES_3P $PROBE_IMG; do docker pull --platform "$PLAT" "$i" || die "docker pull $i failed"; done

for i in $APP $RUNTIME $SANDBOX $EDGE_IMG $HOST_IMAGES_3P $DEPLOY_IMAGES_3P $PROBE_IMG; do
  arch=$(docker image inspect -f '{{.Architecture}}' "$i") || die "docker image inspect $i failed"
  [ "$arch" = amd64 ] || die "image $i is $arch, not amd64"
done

echo "== sandbox image check"
sh "$REPO/services/runtime/image/check-image.sh" "$SANDBOX" "$TC" || die "sandbox image check failed"

echo "== images: save"
# shellcheck disable=SC2086
docker save -o "$S/images/host.tar" "$APP" "$RUNTIME" $HOST_IMAGES_3P || die "docker save host.tar failed"
docker save -o "$S/images/sandbox.tar" "$SANDBOX" "$PROBE_IMG" || die "docker save sandbox.tar failed"
# shellcheck disable=SC2086
docker save -o "$S/images/deploy.tar" "$EDGE_IMG" $DEPLOY_IMAGES_3P "$PROBE_IMG" || die "docker save deploy.tar failed"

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
