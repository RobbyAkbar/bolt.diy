# Installing RakIT

This guide installs the offline release package `rakit-<version>.tar.gz` on one Linux server. The server needs no
internet access during the install: every image, the sandbox toolchains and the optional Kata runtime are in the
package. Read [NETWORK.md](NETWORK.md) for DNS and ports and [SIZING.md](SIZING.md) for capacity before you start.

Names used below are examples: `rakit.example.com` (the app), `apps.rakit.example.com` (deployed apps),
`10.20.5.7` (a server of yours), `http://10.0.0.9:3128` (a proxy).

## Build options (vendor side)

The package is built from the source repository with
`bash deploy/rakit/build-package.sh <x.y.z> [--toolchains node,python,...] [--feed <dir>] [--out <dir>]`; a customer
who received the archive can skip this.

| Option | Meaning |
| --- | --- |
| `--toolchains` | Toolchains in the sandbox image: `node`, `python` (the default), `dotnet`, `java`, `go`, `php` |
| `--feed <dir>` | Required with `dotnet`, refused without it: the offline .NET feed (`VERSION`, one template package in `templates/`, packages in `nuget/`). The package then carries the feed, the .NET SDK and ASP.NET base images and a `FEEDS` file |
| `--out <dir>` | Where the archive is written (default `dist/`) |

## 1. Requirements

The package is **linux/amd64 only**. `rakit preflight` checks everything in this list and prints one `PASS` or
`FAIL` line per check.

| Item | Minimum |
| --- | --- |
| OS | Ubuntu 22.04, Ubuntu 24.04 or Debian 12 |
| Kernel | 5.15 or newer |
| cgroups | v2 (`/sys/fs/cgroup/cgroup.controllers` exists) |
| Docker Engine | 24 or newer, daemon running |
| Docker Compose | v2 plugin, **2.30 or newer** (the stack relies on `env_file` `format: raw`) |
| Rootless Docker tools | `dockerd-rootless-setuptool.sh` (Debian/Ubuntu package `docker-ce-rootless-extras`) |
| OS packages | `uidmap`, `slirp4netns`, `dbus-user-session`, `acl`, `nftables`, `openssl` |
| With `RAKIT_ISOLATION=kata` also | `firewalld`, `zstd`, and a writable `/dev/kvm` (a VM with nested virtualization or bare metal) |
| Ports | 80 and 443 free (TCP), and 443/UDP |
| DNS | `rakit.example.com`, `*.rakit.example.com` and `*.apps.rakit.example.com` resolve on the server |
| Disk | at least 50 GB free on `/var/lib/docker` and on `/home` (the sandbox daemons keep their data under their users' home) |
| Access | root (`sudo`) |

Install the OS packages and Docker before the package; they are the only things that need a package mirror or
internet. If `rakit install` is run again after the images were loaded, the disk check can fail because the images
already use space: free some, or check the numbers with `df -h /var/lib/docker /home`.

The scripts also use `systemctl`, `getent`, `ss`, `df`, `tar` and `sha256sum`, which a standard Ubuntu or Debian
server has. `curl` and `node` are not needed on the server.

## 2. Install

```
tar -xzf rakit-0.1.0.tar.gz
cd rakit-0.1.0
sudo ./rakit init         # asks a few questions, writes /etc/rakit/rakit.env, generates the secrets
sudo ./rakit preflight    # PASS/FAIL per check; fix every FAIL
sudo ./rakit install      # host setup, images, configuration, start
sudo ./rakit verify       # every check must pass
```

What each command does:

- `rakit init` creates `/etc/rakit/rakit.env` (mode 0600). It asks for the domain, the admin email, the TLS mode,
  the identity source, the isolation and the sandbox network settings, and generates every secret. For the
  built-in `dex` login it asks for the admin password twice (never shown, never in a command line) and stores only
  its bcrypt hash. **Running it again never regenerates or prints a secret**; it only adds secrets that are missing.
  Everything else is edited in the file afterwards (section 6).
- `rakit preflight` checks the server (section 1), the configuration and, with `RAKIT_TLS=provided`, the certificate.
  Exit code 1 means at least one `FAIL`. `rakit install` runs it first and stops on a failure.
- `rakit install` must run as root and exits with `rakit: run rakit init first` (exit 2) when there is no
  `rakit.env`. It never asks questions. It copies the release to `/opt/rakit/releases/<version>` and points
  `/opt/rakit/current` at it, loads the images, creates the two rootless Docker users (`bolt-sandbox` for sandboxes
  and `bolt-deploy` for deployed apps) with their firewalls, renders the configuration under `/etc/rakit/generated`
  and starts the stack. Running it again is safe: it re-applies `rakit.env`.
- `rakit verify` checks the sandbox and deploy daemons, the Caddy routes, the sandbox image and that every expected
  service is running and healthy. All checks run even if one fails; exit code 1 means at least one failed. A service
  that is still starting right after install fails the check: wait a minute and run it again.

After the install use the installed copy, `sudo /opt/rakit/current/rakit <command>`; you can delete the unpacked
directory once it works.

## 3. TLS

`RAKIT_TLS` selects how Caddy gets its certificates.

| Mode | When to use it | What you must do |
| --- | --- | --- |
| `internal` (default) | No public DNS, no company certificate | Nothing on the server. Give every client the root CA (below). |
| `provided` | You have a company or purchased certificate | Put the certificate and key where `RAKIT_TLS_CERT` and `RAKIT_TLS_KEY` point (default `/etc/rakit/tls/cert.pem` and `key.pem`). |
| `acme` | The server is reachable from the public internet and DNS is public | Nothing; Caddy requests certificates on demand. Needs outbound access to the ACME provider, which is outside this package. |

Rules for `provided`:

- The certificate must list **three DNS names** in its Subject Alternative Name: `rakit.example.com`,
  `*.rakit.example.com` and `*.apps.rakit.example.com` (your own domain and apps domain). `rakit preflight` fails
  otherwise, and also when the key does not match the certificate. The key must not be password protected.
- The certificate (full chain) and the key must sit **together in a directory of their own**: Caddy mounts the whole
  directory. Paths may contain only letters, digits and `_ . / -`.
- A certificate that **your company CA** signed also needs `RAKIT_CA_FILE` set to that CA (section 6). The server does
  not trust your company CA by itself: without it the sign-in proxy cannot reach Dex at `https://rakit.example.com/dex`
  and `rakit verify` cannot check the routes. A purchased certificate from a public CA needs nothing extra.

For `internal`, previews and deployed apps use certificates that Caddy's own CA signs on demand, so every client
must trust that CA. Print it and give it to your users or push it with your device management:

```
sudo rakit ca > rakit-root-ca.crt        # or: sudo rakit ca /path/to/rakit-root-ca.crt
```

`rakit ca` prints only the public root certificate. It exits 1 with `TLS mode is <mode>: no internal CA` in the other
two modes. When RakIT is not running it stops with exit 2 and `rakit: cannot read Caddy's root certificate`. Browsers need it in the operating system or browser trust store; command
line tools on client machines need it too (for example `NODE_EXTRA_CA_CERTS`).

## 4. Identity provider

Every request goes through single sign-on. `RAKIT_IDP` chooses where users sign in.

> **Switching the identity source changes every user id.** `X-Auth-User` is the OIDC `sub`, which Dex derives from
> the connector id, and a corporate IdP issues its own subjects; so going from the static login to LDAP, or from Dex
> to a corporate OIDC provider, gives everyone a new id and orphans their chats, encrypted keys and sandboxes. Pick
> the source before users start working, or plan a data migration.

### `dex` (default): built-in login, optional LDAP / Active Directory

`rakit init` creates one static administrator: `RAKIT_ADMIN_EMAIL` with the password you typed. To also sign in
directory users, set **all five** LDAP keys in `rakit.env` (a partial set is refused) and run `rakit install`:

```
RAKIT_LDAP_HOST=ldap.corp.example:636
RAKIT_LDAP_BIND_DN=cn=svc,dc=corp,dc=example
RAKIT_LDAP_BIND_PW=...
RAKIT_LDAP_USER_BASE_DN=ou=people,dc=corp,dc=example
RAKIT_LDAP_GROUP_BASE_DN=ou=groups,dc=corp,dc=example
```

- Use LDAPS (port 636) in production. Values must not contain a single quote.
- For Active Directory, Dex must search users by `sAMAccountName` and groups by `(objectClass=group)`; the
  template in the package (`templates/dex.yaml`) carries these as comments next to the LDAP block.
- **Send group names, not DNs.** The group claim must be a plain name such as `devs`, never
  `cn=devs,ou=groups,...`: the template keeps `groupSearch.nameAttr: cn`. Group names must
  not contain commas.
- The server must be able to reach the LDAP host; see [NETWORK.md](NETWORK.md).
- Dex treats every `mail` attribute as verified and `RAKIT_ADMIN_EMAIL` is matched by email, so users must not be able
  to edit their own `mail` attribute in the directory. Point the group search at an OU only directory admins control.

### `oidc`: your own OIDC provider (no Dex)

Register a client at your provider with the redirect URI `https://rakit.example.com/oauth2/callback`, then set
`RAKIT_OIDC_ISSUER` (an `https://` URL), `RAKIT_OIDC_CLIENT_ID` and `RAKIT_OIDC_CLIENT_SECRET`. Optionally set
`RAKIT_OIDC_SCOPE` (default `openid profile email`; add your provider's groups scope if it needs one) and
`RAKIT_OIDC_GROUPS_CLAIM` (default `groups`). The claim must contain group **names**; some providers (Microsoft Entra
ID) send object IDs unless configured to emit names. With `oidc`, no Dex container runs, the LDAP and Dex keys must be
empty, and `/oauth2/sign_out` ends only the RakIT session, not the one at your provider.

### First administrator

Sign in as `RAKIT_ADMIN_EMAIL`. That email is an administrator: open `/admin/users` to grant roles to others. The
emails in this list can never be disabled from the console (they are the break-glass accounts). With `oidc` the
provider must return that email as a verified email address.

## 5. Isolation

`RAKIT_ISOLATION=runc` (default) runs sandboxes as containers of a rootless Docker daemon with a host firewall.
`kata` runs each sandbox in a lightweight VM and needs KVM; the package carries the Kata tarball and
`rakit install` sets it up. Decide this before the install; `rakit install` sets up the host for the mode in `rakit.env`.

## 6. All `rakit.env` keys

The file is read as **data**, never executed: write `KEY=value` at the start of a line, with no `export`, no indent and
no spaces around `=`. One pair of `'...'` or `"..."` around the value is removed; nothing is expanded. Blank lines
and lines starting with `#` are ignored. An unknown `RAKIT_*` key, a key set twice or any other malformed line makes
the file invalid: the command stops with exit code 2 and one line naming the line number. Check a change with
`rakit validate` (prints `rakit.env ok`), then apply it with `rakit install` (see [OPERATIONS.md](OPERATIONS.md)).

| Key | Required | Valid values | Default |
| --- | --- | --- | --- |
| `RAKIT_DOMAIN` | yes | lowercase hostname, at least two labels | none |
| `RAKIT_APPS_DOMAIN` | no | lowercase hostname, different from `RAKIT_DOMAIN` | `apps.<RAKIT_DOMAIN>` |
| `RAKIT_ADMIN_EMAIL` | yes | lowercase email address | none |
| `RAKIT_TLS` | no | `internal`, `provided`, `acme` | `internal` |
| `RAKIT_TLS_CERT` | with `provided` | absolute path (letters, digits, `_ . / -`) of a readable PEM file | `/etc/rakit/tls/cert.pem` |
| `RAKIT_TLS_KEY` | with `provided` | same, in the same directory as the certificate | `/etc/rakit/tls/key.pem` |
| `RAKIT_IDP` | no | `dex`, `oidc` | `dex` |
| `RAKIT_DEX_ADMIN_PASSWORD_HASH` | with `dex` | bcrypt hash starting with `$2a$` or `$2y$` (made by `rakit init`) | made by init |
| `RAKIT_LDAP_HOST` | all five or none (`dex`) | `host:port` | empty (no LDAP) |
| `RAKIT_LDAP_BIND_DN` | see above | text without a single quote | empty |
| `RAKIT_LDAP_BIND_PW` | see above | text without a single quote | empty |
| `RAKIT_LDAP_USER_BASE_DN` | see above | text without a single quote | empty |
| `RAKIT_LDAP_GROUP_BASE_DN` | see above | text without a single quote | empty |
| `RAKIT_OIDC_ISSUER` | with `oidc` | `https://` URL | none |
| `RAKIT_OIDC_CLIENT_ID` | with `oidc` | text | none |
| `RAKIT_OIDC_CLIENT_SECRET` | with `oidc` | text | none |
| `RAKIT_OIDC_SCOPE` | no | text | `openid profile email` |
| `RAKIT_OIDC_GROUPS_CLAIM` | no | text | `groups` |
| `RAKIT_ISOLATION` | no | `runc`, `kata` | `runc` |
| `RAKIT_SANDBOX_CPUS` | no | integer greater than 0 | `1` |
| `RAKIT_SANDBOX_MEMORY_MB` | no | integer greater than 0 | `1536` |
| `RAKIT_SANDBOX_PIDS` | no | integer greater than 0 | `512` |
| `RAKIT_SANDBOX_MAX_PER_USER` | no | integer greater than 0 | `1` |
| `RAKIT_SANDBOX_MAX_GLOBAL` | no | integer greater than 0 | `3` |
| `RAKIT_EGRESS_ALLOW` | no | `CIDR[:port]` list, comma or space separated, for example `10.20.5.7:5432` | empty |
| `RAKIT_EGRESS_DNS` | no | IPv4 resolvers, comma separated, for example `10.0.0.2` | empty |
| `RAKIT_EGRESS_INTERNET` | no | `on`, `off`, `proxy:http(s)://host:port` | `on` |
| `RAKIT_NPM_REGISTRY` | no | `http(s)://` URL without spaces, for example `https://npm.corp.example` | empty |
| `RAKIT_PIP_INDEX_URL` | no | same | empty |
| `RAKIT_NUGET_SOURCE` | no | same, without `@` (no user name or password; write an `@` in the path as `%40`) | empty |
| `RAKIT_MAVEN_MIRROR` | no | same | empty |
| `RAKIT_DOCKER_MIRROR` | no | same | empty |
| `RAKIT_CA_FILE` | no | absolute path of one PEM **certificate** file (no private key) | empty |
| `RAKIT_INTERNAL_SECRET` | yes, made by init | at least 32 of letters, digits, `_`, `-` | made by init |
| `RUNTIME_PROXY_SECRET` | yes, made by init | at least 32 of letters, digits, `_`, `-` | made by init |
| `SECRETS_ENCRYPTION_KEY` | yes, made by init | base64 of 32 bytes (the master key) | made by init |
| `RAKIT_OAUTH2_COOKIE_SECRET` | yes, made by init | exactly 16, 24 or 32 characters | made by init |
| `RAKIT_OAUTH2_CLIENT_SECRET` | with `dex`, made by init | at least 32 characters | made by init |

Notes:

- `RUNTIME_PROXY_SECRET` and `SECRETS_ENCRYPTION_KEY` are the only keys without a `RAKIT_` prefix, because the app and
  the runtime already use those names.
- **Never edit or share the secrets.** `SECRETS_ENCRYPTION_KEY` is the master key that encrypts the users' stored API
  keys: if you lose it (and your backup of it), those keys cannot be read again. See [OPERATIONS.md](OPERATIONS.md).
- `RAKIT_CA_FILE` is your company CA (the one that signs your LDAP server, mirrors, proxy or a `provided` certificate).
  `rakit install` copies it to `/etc/rakit/ca.pem` (readable by everyone, because the sandbox users need it); the
  services use that copy, so your original may stay readable by root only, and `rakit backup` keeps the copy. It is
  trusted by the sign-in proxy (in addition to the public CAs), the app, the sandboxes and the package tools in them.
  A file that has a private key is refused.
- `RAKIT_EGRESS_*` and the mirrors are explained in [NETWORK.md](NETWORK.md) and [OPERATIONS.md](OPERATIONS.md).
- **Air-gapped server:** set `RAKIT_EGRESS_INTERNET=off` and `RAKIT_EGRESS_DNS` to your internal resolvers (for example
  `10.0.0.2`). The default `on` means sandboxes are expected to reach the internet, so on a server without internet
  `rakit verify` fails its internet check.
- If the egress proxy is a host name, it must resolve when the configuration is checked; with DNS down, `rakit init`
  and `rakit validate` refuse the file (fail closed).

## 7. Something failed

- `rakit preflight` and `rakit verify` print the reason on the `FAIL` line.
- `sudo rakit support-bundle` collects logs and versions for support without secrets (see
  [OPERATIONS.md](OPERATIONS.md)); read it before you send it.
- `rakit install` can be run again after you fix the cause.
