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

## Configure

1. In the root `.env` (read by the app and by compose):

   ```
   RUNTIME_PREVIEW_DOMAIN=rakit.example.com      # the app host; previews are p-<id>-<port>.<this host>
   RUNTIME_APPS_DOMAIN=apps.example.com          # deployed apps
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

Uncomment the block between `BEGIN LDAP` and `END LDAP` in `dex.example.yaml` and set the `LDAP_*`
variables in `.env.auth` (Active Directory: `sAMAccountName` and `(objectClass=group)`, see the comments).
Keep or delete the static login. Use LDAPS (`:636`) in production.

**Send group names, not DNs.** `X-Auth-Groups` must carry plain names (`devs`), never
`cn=devs,ou=groups,...`: keep `groupSearch.nameAttr: cn`. Group names must not contain commas.

## Use the corporate OIDC provider directly (no Dex)

Register a client at your IdP with redirect URI `https://<app host>/oauth2/callback`, then override
oauth2-proxy: `OAUTH2_PROXY_OIDC_ISSUER_URL`, `OAUTH2_PROXY_CLIENT_ID`, `OAUTH2_PROXY_CLIENT_SECRET`, and
`OAUTH2_PROXY_OIDC_GROUPS_CLAIM` if the claim is not `groups`. Drop the `dex` service and the `/dex/*` route.
The claim must contain group **names** (Entra ID sends object IDs unless configured to emit names).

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
