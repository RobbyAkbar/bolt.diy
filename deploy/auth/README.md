# RakIT single sign-on (example)

Caddy asks **oauth2-proxy** about every request (`forward_auth`); oauth2-proxy is an OIDC client of **Dex**,
which signs users in with a static login or your LDAP / Active Directory. The app trusts only the identity
headers Caddy sets: `X-Auth-User`, `X-Auth-Email`, `X-Auth-Name`, `X-Auth-Groups`.

| File | Purpose |
| --- | --- |
| `docker-compose.auth.yaml` | `caddy`, `oauth2-proxy`, `dex` services (pinned images) |
| `Caddyfile.example` | strips client `X-Auth-*` / `X-Runtime-*` / `X-Rakit-*`, routes `/oauth2/*` and `/dex/*`, 404 on `/api/internal/*`, `forward_auth`, runtime + preview hosts |
| `dex.example.yaml` | Dex: one static login, LDAP block commented out |
| `.env.example` | secrets for oauth2-proxy and Dex (copy to `.env.auth`) |
| `test/run.sh` | integration test (isolated stack, no host ports): `bash deploy/auth/test/run.sh` |

## Prerequisites

- `.env.local` exists in the repository root (the base `docker-compose.yaml` loads it; it may be empty).
- `.env.runtime` in the repository root holds `RUNTIME_PROXY_SECRET=<at least 32 characters>`
  (`openssl rand -hex 32`). Without it the runtime refuses to start and Caddy forwards an empty secret.
- Shared projects need `RAKIT_INTERNAL_SECRET=<at least 32 characters>` (`openssl rand -hex 32`), the **same value** in
  the app's `.env.local` and in `.env.runtime` (the runtime sends it as `X-Rakit-Internal` to
  `http://app-prod:5173/api/internal/authorize`; override with `RAKIT_APP_URL`). `ALLOWED_HOSTS` must include
  `app-prod`. Caddy answers 404 for `/api/internal/*` from outside.
- `--profile production` also starts the runtime, which needs the sandbox host set up first
  (`services/runtime/host/setup-sandbox-host.sh`).
- The example gets public ACME certificates. On-prem with a corporate CA: add `tls <cert.pem> <key.pem>`
  (or `tls { ca <ACME directory URL> }` if the CA speaks ACME) to the app host, and set
  `OAUTH2_PROXY_PROVIDER_CA_FILES` in `.env.auth` to the CA file's path inside oauth2-proxy. The compose file
  does not mount it: add that volume to `oauth2-proxy` yourself, for example in the override file shown under
  "Use the corporate OIDC provider directly". On-demand TLS for
  previews and deployed apps will not work there; use wildcard certificates for `*.<app host>` and
  `*.<apps domain>` instead.

## Upgrading to shared projects

Do these before recreating the containers on a version with shared projects:

1. Back up the `bolt-usage-d1` volume (and `bolt-history-r2`). On the first request after the upgrade, migration 3
   turns every existing chat into a project with that chat as its only thread; there is no automatic way back.
2. Put `RAKIT_INTERNAL_SECRET` (`openssl rand -hex 32`, at least 32 characters) with the **same value** in the app's
   `.env.local` and in `.env.runtime`. Without it in `.env.runtime` the runtime refuses to start, which also stops
   previews and every deployed app it proxies; with different values every sandbox answers "Sandbox not found".
3. `ALLOWED_HOSTS` must include `app-prod`, or the app rejects the runtime's internal request.
4. Recreate `runtime-docker-guard` together with `runtime` (and `app-prod`): the old guard refuses the volume check
   the new runtime makes, and opening a project whose container does not exist yet then fails.
5. The reverse proxy must answer 404 for `/api/internal/*` and strip client-sent `X-Rakit-*` headers.
   `Caddyfile.example` does both; a proxy you maintain yourself must be changed to match.
6. Global administrators are owners of every project, so after the upgrade they can open every user's migrated
   chats, files and sandboxes. Tell your users.

## Configure

1. In the root `.env` (read by the app and by compose):

   ```
   RUNTIME_PREVIEW_DOMAIN=rakit.example.com      # the app host; previews are p-<id>-<port>.<this host>
   RUNTIME_APPS_DOMAIN=apps.example.com          # deployed apps (required, no default)
   VITE_PUBLIC_APP_URL=https://rakit.example.com
   AUTH_USER_HEADER=X-Auth-User
   AUTH_PROVIDER=oidc                            # trust X-Auth-Email / -Name / -Groups too
   AUTH_LOGOUT_URL=/oauth2/sign_out?rd=%2F
   ADMIN_USERS=admin@example.com                 # the first administrator's email
   ```

2. `cp deploy/auth/.env.example .env.auth` and fill it in (client secret, cookie secret, static admin email and
   bcrypt hash in **single quotes**). `.env.runtime` keeps `RUNTIME_PROXY_SECRET` as before; Caddy reads it too.
3. DNS for the app host, `*.<app host>` and `*.<apps domain>` points at this server; ports 80/443 are free
   (this Caddy replaces any other reverse proxy in front of RakIT).
4. Start, from the repository root:

   ```
   docker compose -f docker-compose.yaml -f deploy/auth/docker-compose.auth.yaml --profile production up -d
   ```

## First administrator

Sign in with the static Dex login (`DEX_ADMIN_EMAIL` and its password). Because that email is in
`ADMIN_USERS`, the account is an administrator: open `/admin/users` and grant roles to others.
`ADMIN_USERS` is the break-glass list: those accounts can never be disabled from the console.

## Switch to LDAP / Active Directory

**Switching the identity source changes every user id.** `X-Auth-User` is the OIDC `sub`, which Dex derives
from the connector id, and a corporate IdP issues its own subjects; so going static → LDAP or Dex → corporate
OIDC gives everyone a new id and orphans their chats, encrypted keys and sandboxes. Pick the source before
users start working, or plan a data migration.

Uncomment the block between `BEGIN LDAP` and `END LDAP` in `dex.example.yaml` and set the `LDAP_*`
variables in `.env.auth` (Active Directory: `sAMAccountName` and `(objectClass=group)`, see the comments).
Keep or delete the static login. Use LDAPS (`:636`) in production.

**Send group names, not DNs.** `X-Auth-Groups` must carry plain names (`devs`), never
`cn=devs,ou=groups,...`: keep `groupSearch.nameAttr: cn`. Group names must not contain commas.

## Use the corporate OIDC provider directly (no Dex)

Register a client at your IdP with redirect URI `https://<app host>/oauth2/callback` and put its secret in
`.env.auth` as `OAUTH2_PROXY_CLIENT_SECRET`. The issuer, client id, scope and groups claim are set under
`environment:` in `docker-compose.auth.yaml`, which wins over `.env.auth`, so override them in a third compose
file (keep it out of git) and add `-f deploy/auth/docker-compose.oidc.yaml` to the start command:

```yaml
# deploy/auth/docker-compose.oidc.yaml
services:
  oauth2-proxy:
    environment:
      OAUTH2_PROXY_OIDC_ISSUER_URL: https://login.corp.example/realms/corp
      OAUTH2_PROXY_CLIENT_ID: rakit
      OAUTH2_PROXY_SCOPE: openid profile email # add your IdP's groups scope, if it has one
      OAUTH2_PROXY_OIDC_GROUPS_CLAIM: groups
    depends_on: !reset [] # dex no longer runs
  dex:
    profiles: !override [disabled] # never started with --profile production
```

The `/dex/*` route in the Caddyfile then answers 502 and can be deleted. Some IdPs reject the `groups` scope,
hence the override. The claim must contain group **names** (Entra ID sends object IDs unless configured to
emit names).

## Migrating from basic auth without changing user ids

With Caddy `basic_auth`, `X-Auth-User` was the basic-auth username (for example `robby`), and existing chats,
secrets and sandboxes belong to that id. The pinned Dex gives static users no `preferred_username`, so keep the
ids this way:

1. One Dex static user per old account, with the **old username as its `email`** (lower case: Dex cannot sign
   in a static email that has capitals) and the old bcrypt hash; users sign in with that username.
   Stored user ids are case-sensitive, so a legacy username that contains capital letters cannot keep its id in
   this mode: check the existing usernames first, and treat such a user as a new user or migrate their data
   before switching.

   ```yaml
   staticPasswords:
     - email: robby
       hash: '$2a$14$...'   # the hash from the old basic_auth block
       username: robby
       userID: <a new UUID>
   ```

2. Root `.env`: `AUTH_USER_SOURCE_HEADER=X-Auth-Request-Email` (Caddy then copies the email into
   `X-Auth-User`), `AUTH_USER_HEADER=X-Auth-User`, and keep **`AUTH_PROVIDER=basic`**.
   `ADMIN_USERS` lists the old usernames.

In this mode the app gets no display name, email or groups (`X-Auth-Email`, `-Name`, `-Groups` are ignored or
not sent), so group roles do not apply. The id must be unique per user and controlled by the admin: Dex static
emails are, but **never add an LDAP or other connector in this mode**, because its users choose or share the
email that would become their `X-Auth-User`. `bash deploy/auth/test/run.sh` (assertion 12) exercises it.

## Revocation

Sessions last `cookie_expire` (168 h by default) and are not refreshed, so a user disabled in the directory or
removed from a group keeps access, and the old role, for up to 7 days; group changes apply at the next login.
To cut someone off at once, use **Disable** in `/admin/users`. To shorten the window, set
`OAUTH2_PROXY_COOKIE_EXPIRE` (for example `12h`) in `.env.auth`; `OAUTH2_PROXY_COOKIE_REFRESH` re-checks the
user with the IdP more often but needs a refresh token (with Dex: `offline_access` in `OAUTH2_PROXY_SCOPE`).
The scope is set under `environment:` in `docker-compose.auth.yaml`, so a value in `.env.auth` is ignored;
override it in a third compose file as shown under "Use the corporate OIDC provider directly".

## Security notes

- Only verified emails: never set `insecure_oidc_allow_unverified_email`
  (`OAUTH2_PROXY_INSECURE_OIDC_ALLOW_UNVERIFIED_EMAIL`); emails are identities and admin keys (`ADMIN_USERS`).
- The app port (`127.0.0.1:5173`) and runtime port must stay unreachable except through this Caddy, which
  deletes client-sent `X-Auth-*`, `X-Runtime-*`, `X-Rakit-*` before setting its own.
- Audit log client IP: Caddy sends the client address in `X-Real-IP`; the app records it only when
  `BUG_REPORT_TRUSTED_IP_HEADER=x-real-ip`. **Known limitation:** the committed `docker-compose.yaml` does not
  forward that variable to the worker (it is not in the `app-prod` `printf` to `.dev.vars`), so audit rows
  currently have no IP even if you set it in `.env`.
- The session cookie is `__Host-rakit_session` (CSRF: `__Host-rakit_session_csrf`). Keep the `__Host-` prefix
  and never set a cookie domain: previews are sibling subdomains running user code, and the prefix is what stops
  them from planting a session cookie for the app host (session fixation).
- After login, `rd` is not URL-encoded: a deep link whose query contains `&` loses the part after it.
- Never drop the header strip or move it out of the app host's `route`, and keep every `copy_headers` target
  under `X-Auth-*`: Caddy 2.10 `copy_headers` only sets a header when oauth2-proxy returns it and never deletes a
  client-sent one, so for a user without groups (or a static user, who has no name) the strip is all that
  stops a forged `X-Auth-Groups`.
- LDAP: Dex treats every `mail` as verified and `ADMIN_USERS` matches emails, so users must not be able to edit
  their own `mail` attribute.
- LDAP: groups are matched by name, so point `groupSearch.baseDN` at an OU only directory admins control; a comma
  in a group name splits it into several groups.
- With an external IdP, `/oauth2/sign_out` ends the RakIT session only, not the IdP session.
