# RakIT network requirements

Example names: `rakit.example.com` (the app), `apps.rakit.example.com` (deployed apps), `10.20.5.7` (a database or
mirror server of yours), `http://10.0.0.9:3128` (a proxy).

## Inbound

| Port | Protocol | Purpose |
| --- | --- | --- |
| 80 | TCP | HTTP, redirect to HTTPS (and ACME challenges in `acme` mode) |
| 443 | TCP | HTTPS: the app, sign-in, previews and deployed apps |
| 443 | UDP | HTTP/3 |

Nothing else must be reachable from users. The app port (127.0.0.1:5173) and the runtime port (127.0.0.1:7070) listen on
loopback only and must stay that way: the app trusts the identity headers Caddy sets. `rakit preflight` fails when
something else already uses port 80 or 443 (it passes when the RakIT Caddy itself is the one listening).

## DNS

Three names must resolve to the server, from the server and from every user machine:

| Record | Example | Used for |
| --- | --- | --- |
| A `<domain>` | `rakit.example.com` | the app and sign-in |
| A `*.<domain>` | `*.rakit.example.com` | sandbox previews (`p-<id>-<port>.rakit.example.com`) |
| A `*.<apps domain>` | `*.apps.rakit.example.com` | deployed apps |

`RAKIT_APPS_DOMAIN` defaults to `apps.<domain>` and must be a different name. `rakit preflight` resolves `<domain>`
and one random name under each wildcard with the server's own resolver, so a missing wildcard is found before the
install.

## Certificates

See "TLS" in [INSTALL.md](INSTALL.md). A `provided` certificate must cover the three DNS names above (the two
wildcards included). With `internal`, give the root CA from `rakit ca` to every client. With `acme`, the server must be
reachable from the public internet for the ACME challenge.

## Outbound

RakIT needs **no outbound connection of its own**. The images, the sandbox toolchains and the Kata runtime are in the
package. The only outbound traffic is what you configure:

| Destination | Why | Configured by |
| --- | --- | --- |
| Your LDAP server (port 636) | directory sign-in | `RAKIT_LDAP_HOST` |
| Your OIDC provider | sign-in with `RAKIT_IDP=oidc` | `RAKIT_OIDC_ISSUER` |
| Your language model providers (the API of each provider users select) and Git hosts | the app's own requests | the provider keys users enter and the repositories they use |
| Your package mirrors | sandboxes and deployed apps install dependencies | `RAKIT_NPM_REGISTRY`, `RAKIT_PIP_INDEX_URL`, `RAKIT_NUGET_SOURCE`, `RAKIT_MAVEN_MIRROR`, `RAKIT_DOCKER_MIRROR` |
| The ACME provider | public certificates | `RAKIT_TLS=acme` |

These requests come from the app container and from Docker on the host; open them in your firewall as you need. What
user code in a sandbox or a deployed app can reach is a separate, stricter control, below.

## Sandbox network (egress)

Sandboxes, development servers and deployed apps share one policy, enforced by host firewalls (nftables) on the
`bolt-sandbox` and `bolt-deploy` daemons (and, with Kata, in its VM). There is no per-project policy.

The three keys in `rakit.env` set it; `rakit install` writes them to `/etc/rakit/egress.env`, validates them with the
same checker the firewall uses, and re-applies the firewalls:

```
RAKIT_EGRESS_INTERNET=proxy:http://10.0.0.9:3128   # on (default) | off | proxy:http(s)://host:port
RAKIT_EGRESS_ALLOW=10.20.5.7:5432                  # CIDR[:port], comma or space separated; an IP means /32
RAKIT_EGRESS_DNS=10.0.0.2                          # IPv4 resolvers, comma separated
```

The complete reference is the section "Sandbox egress allowlist" of `deploy/auth/README.md` (in the repository, not
in the package). One difference for a packaged install: the three settings live in `rakit.env` instead of being
copied by hand into `/etc/rakit/egress.env`. Do not edit `/etc/rakit/egress.env`; `rakit install` overwrites it.
The rules in short:

- **Default:** a sandbox reaches the public internet and nothing private.
- **Always closed:** the RakIT host itself and its container networks, cloud metadata and link-local addresses,
  loopback, multicast, other private ranges that you did not allow, and other sandboxes. A DNS server or proxy on the
  RakIT host itself is therefore unusable; run them on another machine. The destination you allow must also be another
  machine.
- **`off` and `proxy:`** need `RAKIT_EGRESS_DNS`. In `proxy:` mode only the proxy's address and port are reachable, the
  port is required and the URL must not contain credentials. Sandboxes and deployed apps get `HTTP_PROXY`,
  `HTTPS_PROXY` and the npm equivalents.
- **Not through the proxy:** image pulls and deploy builds run directly as the sandbox and deploy users, so in `off`
  and `proxy:` mode they are blocked. Put a registry and an apk mirror in `RAKIT_EGRESS_ALLOW`, or use only the images
  that are in the package (see "Mirrors" in [OPERATIONS.md](OPERATIONS.md)).
- **Invalid values fail closed:** a typo gives sandboxes no egress at all and shows up in `systemctl --failed`; fix
  `rakit.env`, run `rakit validate` and `rakit install`.
- **DNS:** runc sandboxes can still use the host's resolver in addition to `RAKIT_EGRESS_DNS`, because image pulls and
  builds need it. This is deliberate and is listed as a residual risk in [THREAT-MODEL.md](THREAT-MODEL.md).
- **After a change** the firewall rules apply to every container at once, but proxy variables are set when a container
  is created: existing sandboxes keep the old ones until they are recreated (stop or delete the project's sandbox) and
  deployed apps until their next deploy.

To prove the rules on your server, run the checklist "Egress" in [OPERATIONS.md](OPERATIONS.md); an allowlisted
destination must be tested against a real listener on another machine, and a private address that is **not** allowed
must be tested the same way.
