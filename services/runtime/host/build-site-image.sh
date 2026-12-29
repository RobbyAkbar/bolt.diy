#!/bin/sh
# Bakes the client's CA and package mirrors on top of the packaged sandbox image. Offline: the generated
# Dockerfile only COPYs files and runs update-ca-certificates.
#
#   build-site-image.sh <base-image> <tag>
#
# Environment (all optional): RAKIT_CA_FILE (PEM), RAKIT_NUGET_SOURCE, RAKIT_MAVEN_MIRROR, DOCKER_HOST.
# With none of them the result is still <tag> (FROM only), so RUNTIME_IMAGE always points at the same name.
# Invalid input: exit 2, one line on stderr.
set -eu

die() { printf 'build-site-image: %s\n' "$*" >&2; exit 2; }
[ $# -eq 2 ] || die "usage: $0 <base-image> <tag>"
base=$1
tag=$2

ca=${RAKIT_CA_FILE:-}
nuget=${RAKIT_NUGET_SOURCE:-}
maven=${RAKIT_MAVEN_MIRROR:-}

# URLs go into XML: refuse anything that could break out of an attribute or element.
for pair in "RAKIT_NUGET_SOURCE=$nuget" "RAKIT_MAVEN_MIRROR=$maven"; do
  case ${pair#*=} in *[!A-Za-z0-9._~:/?#@!$*,%=+-]*) die "${pair%%=*} contains characters that are not allowed in a URL" ;; esac
done
if [ -n "$ca" ]; then
  [ -f "$ca" ] || die "RAKIT_CA_FILE is not a file: $ca"
  grep -q -e '-----BEGIN CERTIFICATE-----' "$ca" || die "RAKIT_CA_FILE is not a PEM certificate: $ca"
fi

ctx=$(mktemp -d)
trap 'rm -rf "$ctx"' EXIT
df=$ctx/Dockerfile
printf 'FROM %s\n' "$base" > "$df"

if [ -n "$ca" ]; then
  cp "$ca" "$ctx/rakit-ca.crt"
  {
    echo 'COPY rakit-ca.crt /usr/local/share/ca-certificates/rakit-ca.crt'
    echo 'RUN update-ca-certificates'
    echo 'ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/rakit-ca.crt PIP_CERT=/etc/ssl/certs/ca-certificates.crt REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt'
  } >> "$df"
fi

if [ -n "$nuget" ]; then
  # SDK 10 refuses an http source (NU1302) without this.
  insecure=
  case $nuget in http://*) insecure=' allowInsecureConnections="true"' ;; esac
  cat > "$ctx/NuGet.Config" <<XML
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear/>
    <add key="rakit" value="$nuget"$insecure/>
  </packageSources>
</configuration>
XML
  echo 'COPY NuGet.Config /root/.nuget/NuGet/NuGet.Config' >> "$df"
fi

if [ -n "$maven" ]; then
  cat > "$ctx/settings.xml" <<XML
<settings>
  <mirrors>
    <mirror>
      <id>rakit</id>
      <name>rakit</name>
      <url>$maven</url>
      <mirrorOf>*</mirrorOf>
    </mirror>
  </mirrors>
</settings>
XML
  echo 'COPY settings.xml /root/.m2/settings.xml' >> "$df"
fi

docker build -t "$tag" "$ctx"
