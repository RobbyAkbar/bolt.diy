# Operating RakIT

Run every command as root, from the installed release: `sudo /opt/rakit/current/rakit <command>` (written
`rakit <command>` below). Files: configuration `/etc/rakit/rakit.env`, generated files `/etc/rakit/generated/`,
releases `/opt/rakit/releases/<version>` with `/opt/rakit/current` pointing at the active one, backups in
`/var/backups/rakit`.

## Change a setting

```
sudo nano /etc/rakit/rakit.env
sudo rakit validate        # prints "rakit.env ok", or one line naming what is wrong (exit 2)
sudo rakit install         # renders the files again, re-applies the host setup and recreates what changed
sudo rakit verify
```

`rakit install` is the only way to apply `rakit.env`: the files in `/etc/rakit/generated/` and `/etc/rakit/egress.env`
are overwritten from it every time, so never edit them. Changing a secret by hand is not supported; to rotate one
you have to plan the consequences (a new `SECRETS_ENCRYPTION_KEY` makes every stored API key unreadable).

Sandbox network settings change the firewalls at once, but the proxy variables of running sandboxes are fixed when
the container is created: stop or delete the project's sandbox (it is created again on next use) and redeploy apps
that must pick up a new proxy.

## Backup

```
sudo rakit backup [--out DIR]       # default /var/backups/rakit
```

- **Downtime.** The stack and both sandbox daemons are **stopped** while the data is archived, so users are cut off
  for as long as it takes to copy the data. Schedule it for a quiet time. Everything is started again before the
  command ends, and also when the backup fails.
- **Two files, keep them apart.** The backup `rakit-backup-<version>-<time>.tar.gz` and the master key file
  `rakit-masterkey-<version>-<time>.txt` (both mode 0600). The backup holds `rakit.env` **without** the master key.
  The key file holds the key that decrypts the users' stored API keys; store it somewhere other than the backup
  (a password manager, a safe). Without it a restore works, but every stored API key has to be entered again.
- **What is in it.** A `MANIFEST` (version, time, isolation, domain, volume list), the configuration under
  `/etc/rakit` (`rakit.env`, `tls/`, `ca.pem`, `egress.env`, Caddy's root certificate) and the data volumes: usage and
  chat history, the Caddy data (its certificates and CA), the Dex data with `dex`, and the sandbox and deploy daemons'
  volumes (workspaces, deployed apps and their databases). Symbolic links in the data stay links.
- A volume that should be there but is missing aborts the backup **before** anything is stopped; so does too little
  free space in the target directory.
- The backup contains private keys (the Caddy CA, your TLS key). Protect and encrypt it like a secret.

## Restore, also onto another VM

The restore takes the same release version as the backup (`rakit: backup is X, this release is Y` otherwise).

On a new VM:

1. Prepare it like a fresh install: requirements, DNS for the same names (or the new names in `rakit.env` after the
   restore), the package of the **same version**.
2. `sudo ./rakit init`, then `sudo ./rakit install`. This creates the empty Docker volumes the restore fills.
3. Restore, with the key file:

```
sudo rakit restore /var/backups/rakit/rakit-backup-0.1.0-20270101T020000Z.tar.gz --master-key /safe/rakit-masterkey-0.1.0-20270101T020000Z.txt
sudo rakit install
sudo rakit verify
```

The restore ends with `Restored. Next: rakit install, then rakit verify`. Run both: the restore puts data and settings
back but does not load images or set up the host, which `rakit install` does.

Use `--without-master-key` instead of `--master-key FILE` when the key is lost: a new key is created and users must
enter their API keys again. You must choose one of the two.

How it behaves:

- It checks the archive, the version, the manifest and the configuration **before it stops anything**. A bad or
  partial archive (a missing volume, a path outside the archive, a link or other special file) is refused and nothing
  is changed.
- Files that `rakit.env` names outside the backup must already be on this server: a `provided` certificate and key
  outside `/etc/rakit/tls`, and the original `RAKIT_CA_FILE` outside `/etc/rakit`. Copy them to the same paths first;
  otherwise the restore refuses before it changes anything.
- It needs about twice the data size free in `/var/tmp` (or in `RAKIT_TMP`) for unpacking; it does not check this.
- It replaces the current data and `rakit.env` with the backup's.
- **If it fails after it has started replacing data, it leaves the stack STOPPED on purpose** (only the sandbox daemons
  are started again) and prints `RESTORE DID NOT COMPLETE`. Data may be partly restored. Find the cause in the
  message, then run the same restore again; do not start the stack by hand on half-restored data.
- The restored `rakit.env` holds your domain and TLS settings: with a new DNS name, edit `rakit.env` and run
  `rakit install` afterwards.

## Upgrade and go back

```
cd /opt/rakit/current
sudo ./rakit upgrade /path/to/rakit-0.1.1.tar.gz
```

Run it from the **installed** release (the command refuses otherwise). Order: check the package checksums, refuse a
version that is not newer, **back up** (no backup, no upgrade; downtime as above), copy the new release, load the
images into the three Docker daemons, switch `/opt/rakit/current`, run `rakit install --from-upgrade` and
`rakit verify`.

- **Deployed apps ask for a sign-in** after an upgrade from a release where they were public: every running app then
  opens only for signed-in RakIT users, and webhooks and other clients without a browser are refused. An app gets
  `ReverseProxy__KnownNetworks__0` (the network the identity headers come from) at its next deploy.
- **Going back to a release without the app sign-in makes every running app public again.** Before you go back, stop or
  remove the apps that must not be public. .NET apps made from the newer project template do not start when they are
  deployed on such a release.
- Deployed apps need the RakIT app: within 60 seconds of it stopping they answer 503, until it is back.
- Before upgrading, remove any user name or password (any `@`) from `RAKIT_NUGET_SOURCE` in
  `/etc/rakit/rakit.env` (write an `@` in the path as `%40`). If the upgrade already failed at `install` for this
  reason, edit `rakit.env` and run `rakit install` of the current release (`/opt/rakit/current`); no restore is needed.
- A failure **before** `/opt/rakit/current` moves changes nothing and the running version keeps running.
- A failure after it prints the way back, with the exact paths:
  `rakit: Upgrade failed at <step>. To go back: /opt/rakit/releases/<old>/rakit restore <backup> --master-key <key file>`.
  Run that command, then `rakit install` and `rakit verify` from the old release (the restore says so). There is **no
  automatic rollback** and no `rakit rollback`: going back means restoring the backup that the upgrade made, because
  database schemas move forward only and the newer version may already have changed data. Anything users did after
  the upgrade started is lost by going back.
- When it failed at `verify`, the new version is installed and running. If RakIT works anyway (for example a check that
  cannot pass in your network), nothing needs doing: the restore is only for a broken system.
- Keep the old package; the old release directory stays under `/opt/rakit/releases`.

## Support bundle

```
sudo rakit support-bundle [--out DIR]       # default: the current directory
```

Writes `rakit-support-<time>.tar.gz` (mode 0600): versions of the OS, Docker and RakIT, `docker compose ps`, the last
2000 log lines of each service, the journal of the `bolt-*` units, the egress check, the preflight result and a copy of
`rakit.env` and the generated files. Keys, certificates and the Caddy data are never collected. Secrets are removed
in three passes: `KEY=value` lines whose key looks secret become `KEY=***`, patterns for passwords, tokens, cookies and
`user:password@` in URLs are masked everywhere, and every secret value of `rakit.env` is removed wherever it appears.
Values shorter than 8 characters and secrets under keys that do not look secret (no SECRET, PASSWORD, `_KEY`, HASH,
BIND_PW, TOKEN in the name) are not removed by the value pass. This is pattern matching: **read the bundle before you send it**, because a secret in a log line that matches no
pattern (for example a password a user typed into an app that printed it) is not found.

## Mirrors and the company CA

All five mirror keys and `RAKIT_CA_FILE` are in [INSTALL.md](INSTALL.md); change them as above (`rakit install`).

- `RAKIT_NPM_REGISTRY` and `RAKIT_PIP_INDEX_URL` are handed to sandboxes and deployed apps as the variables npm and pip
  read.
- `RAKIT_NUGET_SOURCE` and `RAKIT_MAVEN_MIRROR` are written into the sandbox image (`bolt-sandbox:site`) at install.
  With `RAKIT_NUGET_SOURCE` set, NuGet restores in sandboxes use that image's configuration instead of the project's
  `nuget.config`, and deploy builds get the URL as the `NUGET_SOURCE` build argument. A .NET deploy build does not
  trust `RAKIT_CA_FILE`, so an https NuGet mirror with a certificate from a company CA fails there.
- .NET mirrors need a project template version that includes the http and dependency-check fixes. With an older one,
  deploy builds need an https mirror, and the `deps` quality gate reads the project's `nuget.config` and fails without
  internet.
- `RAKIT_DOCKER_MIRROR` becomes `registry-mirrors` of the two rootless Docker daemons.
- `RAKIT_CA_FILE` is also added to the sandbox image's trust store.

**Packaged .NET feed.** A package built with the `dotnet` toolchain carries an offline NuGet feed and npm cache (for
the React app of the .NET template): in the sandbox image and in the image `rakit-feed-dotnet:<version>` of the deploy
daemon. It is used only with
`RAKIT_EGRESS_INTERNET=off`. Sandboxes then restore from the feed, the dependency check of the quality gates reports
"skipped", and deploy builds of Dockerfiles that declare `PACKAGE_FEED_IMAGE` get the feed image. A client mirror
(`RAKIT_NUGET_SOURCE`) wins over the feed. With `RAKIT_EGRESS_INTERNET=off` and neither `RAKIT_NUGET_SOURCE` nor
`RAKIT_NPM_REGISTRY`, npm in every sandbox works offline from the packaged cache (`npm_config_offline`), even when
`RAKIT_EGRESS_ALLOW` names a public npm registry; with `RAKIT_NUGET_SOURCE` set, set
`RAKIT_NPM_REGISTRY` too, because npm is not pointed at the cache then. A package that is not in the feed cannot be
restored without internet or a mirror. `rakit verify` checks the feed in the sandbox image and the feed image.
After an upgrade, press **Sync** for an already installed built-in template (admin page **Templates**): until then it
keeps its old manifest, and the build files of the web app are not protected.

The `dotnet` toolchain is **.NET 10 only**: a project that targets `net8.0` has no matching runtime in a recreated
sandbox and must be moved to `net10.0`.

**Existing sandboxes keep their old settings.** A sandbox container gets these variables when it is created; stopping
and opening it again does not change them. The runtime removes a container only together with its files, after it has
been stopped for 30 days (and the app no longer keeps the chat). To apply a change sooner, remove the container and not
its volume: `docker -H unix://<sandbox socket> rm -f bolt-sb-<id>`. The next open creates it again with the current
settings; `/home/project` stays, anything installed elsewhere in the container is lost.

**Limits for deployed apps (offline deploy).** The package carries the images a deploy needs: the edge, the managed
databases (`postgres:16-alpine`, `mariadb:11`, `mcr.microsoft.com/mssql/server:2022-latest`) and the base images of
the Dockerfiles RakIT creates (`node:22-slim`, `nginx:alpine`, `python:3.12-slim`). The runtime uses a local image
and pulls only when it is missing. A project **with its own Dockerfile that starts from another base image** needs
`RAKIT_DOCKER_MIRROR` (and, with `proxy:` or `off` egress, an allowed route to it): the build otherwise cannot pull. The
**built app image does not trust the extra CA**: only the sandbox and the RakIT app do. An app that calls your
internal HTTPS services must ship the CA itself.

## Updating a git-checkout install

For servers that run the repository's `docker-compose.yaml` (next section). `rakit upgrade` loads the host, sandbox and
deploy images together; a git checkout rebuilds only what you tell it to. After every `git pull`, in this order:

1. Build the app and runtime images: `docker compose --profile production build app-prod runtime`. Upgrade both
   together: a new runtime with an old app refuses every deployed app. Deployed apps then ask for a sign-in, and
   webhooks and other clients without a browser are refused (see **Upgrade and go back**). Going back to a commit
   without the app sign-in makes every running app public again: stop or remove those that must not be public first.
   .NET apps made from the newer project template do not start when deployed there. Within 60 seconds of the RakIT app
   stopping, deployed apps answer 503 until it is back.
2. **If `services/runtime/image/` changed, rebuild the sandbox image** in the daemon the sandboxes run on (tag the old
   one first, to go back): `DOCKER_HOST=unix://<sandbox socket> docker build -t bolt-sandbox:latest services/runtime/image`.
   With the `dotnet` toolchain (`--build-arg "TOOLCHAINS=node python dotnet"`) the build also needs
   `--build-context dotnet=docker-image://mcr.microsoft.com/dotnet/sdk:10.0 --build-context feeds=<feed directory>`;
   without `feeds` the image has no offline package feed and no project template. With `RAKIT_OFFLINE_NUGET=1`,
   `RAKIT_EGRESS_INTERNET=off` and neither `RAKIT_NPM_REGISTRY` nor `RAKIT_NUGET_SOURCE`, npm is offline (even when
   `RAKIT_EGRESS_ALLOW` names a public registry): only then does the feed directory need `npm/_cacache`, and without
   it every `npm install` in a sandbox fails. The build needs BuildKit
   (`docker buildx`).
   `RAKIT_NUGET_SOURCE` and `RAKIT_OFFLINE_NUGET=1` set by hand need an image that has the matching file: the mirror
   file exists only in the image `services/runtime/host/build-site-image.sh` makes with `RAKIT_NUGET_SOURCE` set
   (`bolt-sandbox:site`), the feed file only in an image built with the `feeds` context. With another `RUNTIME_IMAGE`
   every .NET restore fails.
   A Kata daemon has no network to build with: build in the rootless `bolt-sandbox` daemon and copy it over,
   `docker -H unix://<rootless socket> save bolt-sandbox:latest | docker -H unix:///run/bolt-vm-docker/docker.sock load`
   (what `services/runtime/host/kata/setup-kata-host.sh` does on its first run).
3. Check the image where it will run:
   `DOCKER_HOST=unix://<sandbox socket> sh services/runtime/image/check-image.sh bolt-sandbox:latest "node"`.
   Every line must say `PASS`. An image built before a tool was added lacks it: without `gitleaks`, every send to the
   company Git host is refused with "Pemindai rahasia (gitleaks) tidak ada di image sandbox".
4. Recreate the services: `docker compose --profile production up -d`.

A sandbox keeps the image its container was created from, also after it is stopped and started again. To apply the
new one sooner, see **Existing sandboxes keep their old settings** above.

## Moving an existing git-checkout install to rakit

For servers that run the repository's `docker-compose.yaml` with `.env`, `.env.local`, `.env.runtime`, `.env.auth` and
`/etc/rakit/egress.env`. The repository compose stays supported for development; this is the move to the packaged
install on the same server. Do it in a maintenance window and keep the old files.

### Key mapping

| Old place and key | `rakit.env` key |
| --- | --- |
| `.env` `RUNTIME_PREVIEW_DOMAIN` | `RAKIT_DOMAIN` |
| `.env` `RUNTIME_APPS_DOMAIN` | `RAKIT_APPS_DOMAIN` |
| `.env` `ADMIN_USERS` | `RAKIT_ADMIN_EMAIL` (one email; give others the admin role in `/admin/users`) |
| `.env` `SECRETS_ENCRYPTION_KEY` | `SECRETS_ENCRYPTION_KEY` (**same value**, or stored API keys are lost) |
| `.env` `RAKIT_INTERNAL_SECRET` | `RAKIT_INTERNAL_SECRET` |
| `.env` `VITE_PUBLIC_APP_URL`, `AUTH_*` | none; derived from the domain |
| `.env.local` provider API keys | none; the packaged install sets none server-wide, users enter their keys in the app |
| `.env.runtime` `RUNTIME_PROXY_SECRET` | `RUNTIME_PROXY_SECRET` |
| `.env.runtime` `RUNTIME_CPUS`, `RUNTIME_MEMORY_MB`, `RUNTIME_PIDS`, `RUNTIME_MAX_PER_USER`, `RUNTIME_MAX_GLOBAL` | `RAKIT_SANDBOX_CPUS`, `RAKIT_SANDBOX_MEMORY_MB`, `RAKIT_SANDBOX_PIDS`, `RAKIT_SANDBOX_MAX_PER_USER`, `RAKIT_SANDBOX_MAX_GLOBAL` |
| `.env.runtime` `RAKIT_NPM_REGISTRY`, `RAKIT_PIP_INDEX_URL` | same names |
| `.env.auth` `OAUTH2_PROXY_CLIENT_SECRET` | `RAKIT_OAUTH2_CLIENT_SECRET` |
| `.env.auth` `OAUTH2_PROXY_COOKIE_SECRET` | `RAKIT_OAUTH2_COOKIE_SECRET` (16, 24 or 32 characters) |
| `.env.auth` `DEX_ADMIN_EMAIL` | `RAKIT_ADMIN_EMAIL` |
| `.env.auth` `DEX_ADMIN_PASSWORD_HASH` | `RAKIT_DEX_ADMIN_PASSWORD_HASH` (without the single quotes) |
| `.env.auth` `LDAP_HOST`, `LDAP_BIND_DN`, `LDAP_BIND_PW`, `LDAP_USER_BASE_DN`, `LDAP_GROUP_BASE_DN` | `RAKIT_LDAP_HOST`, `RAKIT_LDAP_BIND_DN`, `RAKIT_LDAP_BIND_PW`, `RAKIT_LDAP_USER_BASE_DN`, `RAKIT_LDAP_GROUP_BASE_DN` |
| OIDC overrides in your third compose file | `RAKIT_IDP=oidc`, `RAKIT_OIDC_ISSUER`, `RAKIT_OIDC_CLIENT_ID`, `RAKIT_OIDC_CLIENT_SECRET`, `RAKIT_OIDC_SCOPE`, `RAKIT_OIDC_GROUPS_CLAIM` |
| `/etc/rakit/egress.env` | `RAKIT_EGRESS_ALLOW`, `RAKIT_EGRESS_DNS`, `RAKIT_EGRESS_INTERNET` (same values) |

### Steps

1. Keep the identity source: use the same IdP (same Dex connectors, or the same OIDC provider) so user ids do not change.
   Dex derives static users' ids from the `userID` of each `staticPasswords` entry; the packaged Dex template has its own
   static user, so check after the move that existing users still see their chats, and read the identity warning in
   [INSTALL.md](INSTALL.md) before you decide.
2. Stop the old stack so ports 80 and 443 are free: `docker compose ... down` (never with `-v`).
3. Back up the old data volumes. Confirm their names with `docker volume ls` first: a custom `-p` or `COMPOSE_PROJECT_NAME` changes the prefix. They are normally named `<project>_bolt-usage-d1` and `<project>_bolt-history-r2`, where the
   project is the directory name of the checkout without dots (for example `boltdiy`). For each:
   `sudo tar --numeric-owner -C "$(docker volume inspect -f '{{.Mountpoint}}' boltdiy_bolt-usage-d1)" -cf /var/backups/old-usage.tar .`
4. Write `/etc/rakit/rakit.env` from the table (put the old `SECRETS_ENCRYPTION_KEY` in it), unpack the package and run
   `sudo ./rakit init` (it adds only the secrets still missing), `sudo ./rakit preflight`, `sudo ./rakit install`.
   The sandbox and deploy users and their data are the same ones the repository setup created; the install re-applies
   them in place.
5. Stop the new stack's services (they have just created empty `rakit_*` volumes):
   `docker compose -p rakit --project-directory /opt/rakit/current --env-file /etc/rakit/generated/compose.env -f /opt/rakit/current/compose.yaml stop`
6. Copy the contents of each old volume into the new one, keeping owners:
   `sudo sh -c 'tar -C "$(docker volume inspect -f "{{.Mountpoint}}" boltdiy_bolt-usage-d1)" -cf - . | tar --numeric-owner -C "$(docker volume inspect -f "{{.Mountpoint}}" rakit_bolt-usage-d1)" -xpf -'`
   and the same for `bolt-history-r2`.
7. Start again with the same command as step 5 but `start`, then `sudo rakit verify`, then sign in and check a project.
8. Keep the old volumes and files until you are sure; remove them only after a first successful `rakit backup`.

## Owner acceptance checklist

Run on real servers before a release; none of this is done by the automated tests. Use example names from your own
lab. `rakit` is `/opt/rakit/current/rakit`.

**Setup:** build the packages `0.1.0` and `0.1.1` on the build host (`bash deploy/rakit/build-package.sh 0.1.0`, then
`0.1.1`; a clean git tree and docker with internet; the build is linux/amd64 only). Record the size of
`dist/rakit-0.1.0.tar.gz` in [SIZING.md](SIZING.md).

1. **Offline install on runc.** A new VM with outbound traffic blocked in the network security group (OS packages from a
   mirror or installed before). Follow [INSTALL.md](INSTALL.md) only, nothing else. `rakit verify` is green.
2. **Offline install on Kata.** A VM with KVM, `RAKIT_ISOLATION=kata`. The same. `rakit verify` is green.
3. **Egress.** Set `RAKIT_EGRESS_ALLOW=<database on another VM>:5432`, run `rakit install`, then
   `sudo RAKIT_EGRESS_VERIFY=<database IP>:5432 rakit verify` (an `ip:port`, not a host name). A sandbox reaches that database. It fails to reach another
   private address that really listens (another port on the database VM or another host) and it fails to reach the RakIT
   host itself.
4. **Upgrade.** In `0.1.0` create one project, one chat, one deploy with PostgreSQL and one company API key. Run
   `rakit upgrade rakit-0.1.1.tar.gz` from `/opt/rakit/current`. All four are intact and the API key is still readable.
5. **Restore.** `rakit backup`, then on another VM that has `rakit install`ed the same version run
   `rakit restore <backup> --master-key <key file>`. The same data is visible; `rakit verify` is green.
6. **The existing git-checkout deployment.** After phase 1 is merged: a deploy through the deploy guard works, and the
   domain values come from its `.env` (not from defaults).

**Open checks that could not run on a development machine** (do each once on a Linux VM with Docker):

- Build the sandbox image and run `check-image.sh` on it (build host).
- `caddy validate` of the Caddyfiles that `rakit render` writes, for `internal`, `acme` and `provided`.
- `docker compose config` of the release compose on the server (it must accept `format: raw` env files); this is the
  critical one.
- Caddy starts first and its root certificate is exported to `/etc/rakit/generated/caddy-root.crt` (`rakit ca` prints
  it); the `docker compose ps --format json` output that `rakit verify` parses has the expected shape; `ss -ltnH` is
  parsed correctly by the port check.
- `docker compose config --services` honours `COMPOSE_PROFILES` (Dex is expected only with `RAKIT_IDP=dex`).
- Backup and restore with real volumes, including `systemctl --user` through `sudo` for the rootless daemons and GNU tar
  refusing to extract through a symlink.
- A real package build, then the package listing matches the layout (it contains `docs/INSTALL.md`).
- Dex sign-in with a password hash that `rakit init` created with `caddy hash-password`.
- `docker compose config` in `RAKIT_IDP=oidc` mode (no `dex.env`; the `required: false` env file must be accepted).
- A full install, deploy and upgrade cycle with `RAKIT_TLS=internal` (Caddy's root reaches oauth2-proxy and
  `rakit verify`, and the unknown-host route checks get a 404 from Caddy, not a TLS failure).
- A restore onto a new VM with a `provided` certificate outside `/etc/rakit` (copied there first; without it the
  restore refuses before stopping anything).
- Offline, BuildKit uses only local images for the site image build and for deploy builds (nothing is pulled).
- workerd honours `NODE_EXTRA_CA_CERTS` (an app preview calls an internal HTTPS service signed by `RAKIT_CA_FILE`).
- `rakit verify` on an offline runc install: the probe image `curlimages/curl` is loaded from the package into both
  rootless daemons.
