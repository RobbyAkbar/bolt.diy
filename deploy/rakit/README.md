# RakIT on-premises installer

`deploy/rakit` builds and installs the offline release package `rakit-<version>.tar.gz`: all images, the `rakit`
command, the compose file and the documentation, with no internet needed on the customer's server. The repository's
own `docker-compose.yaml` stays the git-checkout (development) setup; this directory is for customer installs.

Start with [docs/INSTALL.md](docs/INSTALL.md).

## Documentation

| Document | For whom, and what |
| --- | --- |
| [docs/INSTALL.md](docs/INSTALL.md) | IT admin: requirements, install steps, TLS modes, identity provider, every `rakit.env` key |
| [docs/SIZING.md](docs/SIZING.md) | IT admin: CPU, memory, disk |
| [docs/NETWORK.md](docs/NETWORK.md) | Network team: ports, DNS, certificates, outbound traffic, sandbox egress |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Operator: changes, backup, restore, upgrade, support bundle, mirrors, moving a git-checkout install, owner acceptance checklist |
| [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) | Security reviewer: assets, trust boundaries, residual risks |

## Files

| Path | Purpose |
| --- | --- |
| `rakit` | The command (bash): `init`, `validate`, `preflight`, `install`, `verify`, `render`, `ca`, `backup`, `restore`, `upgrade`, `support-bundle` |
| `lib/*.sh` | The commands' code, one file per area |
| `compose.yaml` | The release stack (images from the package, nothing is built or pulled) |
| `templates/Caddyfile` | Caddy configuration with markers that `rakit render` fills per TLS mode |
| `rakit.env.example` | Annotated example of the one configuration file, `/etc/rakit/rakit.env` |
| `build-package.sh` | Vendor side: builds the package (`bash deploy/rakit/build-package.sh <x.y.z>`, with `--feed <dir>` for the `dotnet` toolchain; needs docker, internet and a clean git tree; linux/amd64 only) |
| `docs/` | The documentation above (shipped inside the package) |
| `test/` | Script tests, run by the root `pnpm test` |

Related: `deploy/auth/README.md` (single sign-on and the sandbox egress reference), `services/runtime/host/` (host
setup scripts the installer runs).
