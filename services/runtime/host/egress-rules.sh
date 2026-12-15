#!/bin/sh
# The one egress rule generator for sandboxes: the runc firewall, the Kata firewall and firewalld render from it.
#
#   egress-rules.sh check              normalized configuration, one item per line
#   egress-rules.sh nft-runc <uid>     body of the `output` chain for processes of <uid>
#   egress-rules.sh nft-kata <space>   body of the `forward` chain for sources in <space>
#   egress-rules.sh firewalld          rich rules for policy bolt-vm-egress, then `target ACCEPT|REJECT`
#
# Input (normally from /etc/rakit/egress.env, see egress.env.example):
#   RAKIT_EGRESS_ALLOW         CIDR[:port] entries, comma and/or space separated; an IP without /n is /32
#   RAKIT_EGRESS_DNS           IPv4 resolvers, comma separated
#   RAKIT_EGRESS_INTERNET      on | off | proxy:http(s)://host:port; empty means on
#   RAKIT_EGRESS_FILE          config file with those three keys (default /etc/rakit/egress.env; empty skips it)
#   RAKIT_EGRESS_RESOLV        upstream resolv.conf for runc's default DNS (default /run/systemd/resolve/resolv.conf)
#   RAKIT_EGRESS_HOST_BRIDGES  host bridge subnets; when unset, read from $RAKIT_EGRESS_SYSFS/*/bridge and `ip`
#   RAKIT_EGRESS_SYSFS         network sysfs root for that discovery (default /sys/class/net; for tests)
#
# Rule order: runc's 127.0.0.53:53 stub, then (1) reject the host itself and its bridge subnets, (2) allow DNS,
# (3) allow the allowlist and the proxy, (4) reject private/CGNAT/link-local/metadata, (5) internet per mode.
# Invalid configuration: exit 2, one line on stderr naming the entry, nothing on stdout (callers fail closed).
set -eu

BLOCKED4='0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 168.63.129.16, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4, 240.0.0.0/4'
BLOCKED6='::1, fc00::/7, fe80::/10'
# Never reachable through the allowlist or a proxy, whatever the admin writes.
NEVER='0.0.0.0/8 127.0.0.0/8 169.254.0.0/16 168.63.129.16/32 224.0.0.0/4 240.0.0.0/4'
# Never a resolver for sandboxes (link-local and the Azure resolver are legitimate DNS servers).
NEVER_DNS='0.0.0.0/8 127.0.0.0/8 224.0.0.0/4 240.0.0.0/4'

die() { printf 'egress: %s\n' "$*" >&2; exit 2; }
usage() { die "usage: $0 check | nft-runc <uid> | nft-kata <ipv4-cidr> | firewalld"; }
join() { printf '%s' "$*" | sed 's/ /, /g'; }

cmd=${1:-}
case $cmd in
  check | firewalld) [ $# -eq 1 ] || usage ;;
  nft-runc) [ $# -eq 2 ] || usage; case $2 in '' | *[!0-9]*) usage ;; esac ;;
  nft-kata) [ $# -eq 2 ] || usage; case $2 in '' | *[!0-9./]*) usage ;; esac ;;
  *) usage ;;
esac

# The config file: only these three keys are read, as data (never sourced); its values beat the environment.
# Other lines (PATH, RAKIT_EGRESS_HOST_BRIDGES, ...) are ignored, so a stray line cannot weaken the rules.
conf=${RAKIT_EGRESS_FILE-/etc/rakit/egress.env}
# A dangling symlink is not "no file": it is a broken configuration.
if [ -n "$conf" ] && { [ -e "$conf" ] || [ -L "$conf" ]; }; then
  [ -f "$conf" ] && [ -r "$conf" ] || die "cannot read $conf"
  # A key line in another form (export, indented, KEY: value) would be skipped here but read by compose and the
  # admin page, so the firewall and the page would disagree: refuse it.
  n=$(awk '/RAKIT_EGRESS_(ALLOW|DNS|INTERNET)/ && !/^[ \t]*#/ && !/^RAKIT_EGRESS_(ALLOW|DNS|INTERNET)=/ { print NR; exit }' "$conf")
  [ -z "$n" ] || die "$conf line $n: write RAKIT_EGRESS_* as KEY=value at the start of a line (no export, indent or colon)"
  for key in ALLOW DNS INTERNET; do
    line=$(grep "^RAKIT_EGRESS_$key=" "$conf" | tail -n 1) || line=
    [ -n "$line" ] || continue
    val=$(printf '%s\n' "${line#*=}" | sed -e "s/^\"\(.*\)\"\$/\1/" -e "s/^'\(.*\)'\$/\1/")
    case $key in
      ALLOW) RAKIT_EGRESS_ALLOW=$val ;;
      DNS) RAKIT_EGRESS_DNS=$val ;;
      INTERNET) RAKIT_EGRESS_INTERNET=$val ;;
    esac
  done
fi

mode=${RAKIT_EGRESS_INTERNET:-on}
proxy_url= proxy_ips= proxy_port=
case $mode in
  on | off) ;;
  proxy:*)
    proxy_url=${mode#proxy:}
    mode=proxy
    case $proxy_url in
      *@*) die 'RAKIT_EGRESS_INTERNET: proxy URL must not contain credentials' ;;
      http://* | https://*) ;;
      *) die "RAKIT_EGRESS_INTERNET proxy URL '$proxy_url' must start with http:// or https://" ;;
    esac
    hostport=${proxy_url#*://}
    hostport=${hostport%/}
    case $hostport in *:*) ;; *) die "RAKIT_EGRESS_INTERNET proxy URL '$proxy_url' needs a port" ;; esac
    host=${hostport%:*}
    proxy_port=${hostport##*:}
    case $host in '' | *[!A-Za-z0-9.-]*) die "RAKIT_EGRESS_INTERNET proxy URL '$proxy_url' has an invalid host" ;; esac
    proxy_ips=$host
    case $host in
      *[!0-9.]*)
        # Resolved on every run (the firewall timer runs each minute), so a moving proxy IP is followed. Every A
        # record is allowed: clients may connect to any of them.
        proxy_ips=$(getent ahostsv4 "$host" 2>/dev/null | awk '!s[$1]++ { print $1 }') || proxy_ips=
        [ -n "$proxy_ips" ] || die "RAKIT_EGRESS_INTERNET proxy host '$host' cannot be resolved"
        ;;
    esac
    ;;
  *) die "RAKIT_EGRESS_INTERNET must be on, off or proxy:<url> (got '${mode%%:*}')" ;;
esac

if [ -n "${RAKIT_EGRESS_HOST_BRIDGES+x}" ]; then
  bridges_in=$RAKIT_EGRESS_HOST_BRIDGES
else
  bridges_in=
  for d in "${RAKIT_EGRESS_SYSFS:-/sys/class/net}"/*/bridge; do
    [ -d "$d" ] || continue
    dev=${d%/bridge}
    dev=${dev##*/}
    # Fail closed: a bridge whose subnets cannot be read would otherwise be reachable through the allowlist.
    addrs=$(ip -4 -o addr show dev "$dev" 2>/dev/null) || die "cannot read the IPv4 subnets of host bridge $dev (ip -4 -o addr show dev $dev failed)"
    bridges_in="$bridges_in $(printf '%s\n' "$addrs" | awk '{ print $4 }')"
  done
fi

# All address checks and CIDR math in one place. Output: `dns <ip>...`, `allow <cidr> <port|->`, `bridge <cidr>`,
# `proxy <ip> <port>`.
norm=$(ALLOW=${RAKIT_EGRESS_ALLOW:-} DNS=${RAKIT_EGRESS_DNS:-} BRIDGES=$bridges_in PROXY_IPS=$proxy_ips \
  PROXY_PORT=$proxy_port NEVER=$NEVER NEVER_DNS=$NEVER_DNS awk '
  function fail(msg) { printf "egress: %s\n", msg > "/dev/stderr"; exit 2 }
  function ip2n(s,   o, i, v) {
    if (s !~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) return -1
    split(s, o, ".")
    for (i = 1; i <= 4; i++) { if (length(o[i]) > 3 || o[i] + 0 > 255) return -1; v = v * 256 + o[i] }
    return v
  }
  function n2ip(v) { return sprintf("%d.%d.%d.%d", int(v / 16777216), int(v / 65536) % 256, int(v / 256) % 256, v % 256) }
  # Sets NET and PFX (host bits cleared); returns an error text or "".
  function cidr(s,   a, n, v) {
    n = split(s, a, "/")
    v = ip2n(a[1])
    if (n > 2 || v < 0) return "is not an IPv4 address or CIDR"
    PFX = 32
    if (n == 2) { if (a[2] !~ /^[0-9]+$/ || a[2] + 0 > 32) return "has an invalid prefix length"; PFX = a[2] + 0 }
    NET = v - v % 2 ^ (32 - PFX)
    return ""
  }
  # The entry of list (CIDRs separated by spaces) that net/pfx overlaps, or "". Keeps NET and PFX.
  function touches(net, pfx, list,   t, n, i, m, hit) {
    n = split(list, t, " ")
    for (i = 1; i <= n && hit == ""; i++) {
      cidr(t[i])
      m = pfx < PFX ? pfx : PFX
      if (int(net / 2 ^ (32 - m)) == int(NET / 2 ^ (32 - m))) hit = t[i]
    }
    NET = net; PFX = pfx
    return hit
  }
  function badport(p) { return p !~ /^[0-9]+$/ || p + 0 < 1 || p + 0 > 65535 }
  BEGIN {
    n = split(ENVIRON["DNS"], t, /[ ,\t]+/)
    for (i = 1; i <= n; i++) if (t[i] != "") {
      where = "RAKIT_EGRESS_DNS entry \047" t[i] "\047"
      if ((v = ip2n(t[i])) < 0) fail(where " is not an IPv4 address")
      if ((hit = touches(v, 32, ENVIRON["NEVER_DNS"])) != "") fail(where " is in " hit ", which cannot be a resolver")
      if (!seen[v]++) dns = dns " " n2ip(v)
    }
    if (dns != "") print "dns" dns

    n = split(ENVIRON["ALLOW"], t, /[ ,\t\n]+/)
    for (i = 1; i <= n; i++) if ((e = t[i]) != "") {
      where = "RAKIT_EGRESS_ALLOW entry \047" e "\047"
      if (e ~ /:.*:/) fail(where " is IPv6; only IPv4 is supported")
      port = "-"
      if (split(e, hp, ":") == 2) { port = hp[2]; if (badport(port)) fail(where ": port must be 1-65535"); port += 0 }
      if ((err = cidr(hp[1])) != "") fail(where " " err)
      if (PFX < 8) fail(where ": prefix /" PFX " is shorter than /8")
      if ((hit = touches(NET, PFX, ENVIRON["NEVER"])) != "") fail(where " touches " hit ", which is never allowed")
      if (!seen["allow " NET "/" PFX " " port]++) print "allow " n2ip(NET) "/" PFX " " port
    }

    n = split(ENVIRON["BRIDGES"], t, /[ ,\t\n]+/)
    for (i = 1; i <= n; i++) if (t[i] != "") {
      if ((err = cidr(t[i])) != "") fail("RAKIT_EGRESS_HOST_BRIDGES entry \047" t[i] "\047 " err)
      print "bridge " n2ip(NET) "/" PFX
    }

    port = ENVIRON["PROXY_PORT"]
    n = split(ENVIRON["PROXY_IPS"], t, /[ \t\n]+/)
    for (i = 1; i <= n; i++) if (t[i] != "") {
      where = "RAKIT_EGRESS_INTERNET proxy " t[i] ":" port
      if (badport(port)) fail(where ": port must be 1-65535")
      if ((err = cidr(t[i])) != "") fail(where " " err)
      if ((hit = touches(NET, 32, ENVIRON["NEVER"])) != "") fail(where " touches " hit ", which is never allowed")
      if (!seen["proxy " NET]++) print "proxy " n2ip(NET) " " port + 0
    }
  }') || exit 2

field() { printf '%s\n' "$norm" | sed -n "s/^$1 //p"; }
dns=$(field dns)
allows=$(field allow)
bridges=$(field bridge)
proxy=$(field proxy)   # one `<ip> <port>` line per proxy address
[ "$mode" = on ] || [ -n "$dns" ] || die "RAKIT_EGRESS_INTERNET=$mode needs RAKIT_EGRESS_DNS (sandboxes could not resolve names)"

# Runs $1 (a renderer taking a rule tail) once per allowlist entry.
each_allow() {
  printf '%s\n' "$allows" | while read -r c p; do
    [ -n "$c" ] || continue
    if [ "$p" = - ]; then "$1" "$c" accept; else "$1" "$c" "$p"; fi
  done
}

case $cmd in
  check)
    if [ "$mode" = proxy ]; then
      printf '%s\n' "$proxy" | awk -v url="$proxy_url" '{ ips = ips (NR > 1 ? "," : "") $1; port = $2 } END { print "internet proxy " ips " " port " " url }'
    else
      echo "internet $mode"
    fi
    [ -z "$dns" ] || echo "dns $dns"
    printf '%s\n' "$allows" | sed '/^$/d; s/^/allow /'
    ;;

  nft-runc | nft-kata)
    if [ "$cmd" = nft-runc ]; then
      pre="meta skuid $2"
      final=reject
      echo "$pre ip daddr 127.0.0.53 meta l4proto { tcp, udp } th dport 53 accept"
      echo "$pre fib daddr type local reject"
      # Plus the upstream resolvers from systemd-resolved: the rootless daemon and deployed apps resolve through
      # Docker's copy of that file (R7). One set, first occurrence kept.
      upstream=$(awk '$1 == "nameserver" && $2 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { print $2 }' "${RAKIT_EGRESS_RESOLV:-/run/systemd/resolve/resolv.conf}" 2>/dev/null || true)
      dns=$(printf '%s\n' $dns $upstream | awk 'NF && !seen[$0]++' | tr '\n' ' ')
      dns=${dns% }
    else
      pre="ip saddr $2"
      final='reject with icmpx admin-prohibited'
    fi
    [ -z "$bridges" ] || echo "$pre ip daddr { $(join $bridges) } reject"
    [ -z "$dns" ] || echo "$pre ip daddr { $(join $dns) } meta l4proto { tcp, udp } th dport 53 accept"
    nft_allow() {
      if [ "$2" = accept ]; then echo "$pre ip daddr $1 accept"; else echo "$pre ip daddr $1 meta l4proto { tcp, udp } th dport $2 accept"; fi
    }
    each_allow nft_allow
    printf '%s\n' "$proxy" | while read -r ip port; do [ -z "$ip" ] || echo "$pre ip daddr $ip tcp dport $port accept"; done
    echo "$pre ip daddr { $BLOCKED4 } $final"
    [ "$cmd" = nft-kata ] || echo "$pre ip6 daddr { $BLOCKED6 } reject"
    [ "$mode" = on ] || echo "$pre $final"
    ;;

  firewalld)
    rich() { echo "rule priority=\"$1\" family=\"ipv4\" destination address=\"$2\" $3"; }
    ports() { rich -10 "$1" "port port=\"$2\" protocol=\"tcp\" accept"; rich -10 "$1" "port port=\"$2\" protocol=\"udp\" accept"; }
    fw_allow() { if [ "$2" = accept ]; then rich -10 "$1" accept; else ports "$1" "$2"; fi; }
    for b in $bridges; do rich -20 "$b" reject; done
    for d in $dns; do ports "$d" 53; done
    each_allow fw_allow
    printf '%s\n' "$proxy" | while read -r ip port; do [ -z "$ip" ] || rich -10 "$ip" "port port=\"$port\" protocol=\"tcp\" accept"; done
    # Priority 0 is firewalld's default and is left out, as firewalld itself prints these rules.
    for net in $(echo "$BLOCKED4" | tr -d ,); do echo "rule family=\"ipv4\" destination address=\"$net\" reject"; done
    if [ "$mode" = on ]; then echo 'target ACCEPT'; else echo 'target REJECT'; fi
    ;;
esac
