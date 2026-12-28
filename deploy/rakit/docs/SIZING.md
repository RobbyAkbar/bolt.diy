# Sizing RakIT

These numbers come from the limits the product enforces. The platform base is an estimate: **measure it in your
pilot** before you buy hardware for the full rollout.

## What uses resources

| Part | CPU | Memory | Where it is set |
| --- | --- | --- | --- |
| Platform base (app, runtime, two guards, Caddy, oauth2-proxy, Dex) | at least 2 CPU | at least 4 GB | estimate, measure in the pilot |
| Each **active sandbox** (a user's development environment) | 1 CPU | 1.5 GB | `RAKIT_SANDBOX_CPUS`, `RAKIT_SANDBOX_MEMORY_MB` |
| Each **deployed app** | 0.5 CPU | 512 MB | fixed by the product |
| Managed database of an app | PostgreSQL and MariaDB 0.5 CPU, SQL Server 1 CPU | PostgreSQL 256 MB, MariaDB 384 MB, SQL Server 2 GB | fixed by the product |
| Shared edge container for deployed apps | 0.5 CPU | 128 MB | fixed by the product |

Limits are ceilings, not reservations: a sandbox that is idle uses far less. The number of sandboxes running at once is
capped by `RAKIT_SANDBOX_MAX_GLOBAL` (default 3) and `RAKIT_SANDBOX_MAX_PER_USER` (default 1). Size the server for the
cap you set, not for the number of users: `base + MAX_GLOBAL x (1 CPU, 1.5 GB) + deployed apps and their databases`.

Example for the defaults with five deployed apps, three of them with PostgreSQL: base 2 CPU / 4 GB, three sandboxes
3 CPU / 4.5 GB, five apps 2.5 CPU / 2.5 GB, three databases 1.5 CPU / 0.8 GB; about 9 CPU and 12 GB at the ceiling.
Round up for the operating system and file cache.

## The `dotnet` toolchain

A package built with `dotnet` needs more than the figures above:

- **Sandbox memory:** the quality gates of a generated .NET project peaked at about 1.3 GB within a 1.5 GB limit, with
  neither PostgreSQL nor the preview running, and failed with a 1.25 GB limit. The default `RAKIT_SANDBOX_MEMORY_MB`
  therefore leaves little room: raise it if those run at the same time as the gates (that case has not been measured).
- **Disk:** the offline package feed is about 370 MB, and it is carried both in the sandbox image and in a feed image
  for app builds, next to the .NET SDK and ASP.NET base images. The size of the sandbox image with `dotnet` has not
  been measured yet.

## GPU

None is needed. A GPU matters only if you run a local language model yourself; RakIT does not run one. Models are
reached over the network (see [NETWORK.md](NETWORK.md)).

## Disk

- **Free space the installer requires:** at least 50 GB on `/var/lib/docker` and on `/home` (the preflight `disk`
  check). The sandbox and deploy daemons are rootless and keep their images and volumes under the home directories of
  the `bolt-sandbox` and `bolt-deploy` users.
- **What it holds:** the loaded images (the package carries the app, runtime, sandbox with its toolchains, Caddy,
  oauth2-proxy, Dex and the database and base images for deployed apps), chat history and token usage, the
  sandboxes' workspaces and the deployed apps and their database volumes.
- **Package size:** the size of `rakit-<version>.tar.gz` depends on the toolchains it was built with and is recorded
  at release. It has not been measured yet: the owner records it after the first real build. You need the package plus the same
  amount unpacked on the server, so plan for roughly twice the file size in a staging directory.
- **Backups** need extra space: about two times the size of the data in the target directory (default
  `/var/backups/rakit`), because the data is copied once and compressed once. Restoring unpacks the archive first, so
  it needs about twice the data size free in `/var/tmp` (or in `RAKIT_TMP`); `rakit restore` does not check this itself. Keep backups on another disk or machine.

## Network capacity

Image pulls do not happen at run time: images come from the package. Traffic is the users' browser sessions, previews
and deployed apps, plus what you allow sandboxes to reach.
