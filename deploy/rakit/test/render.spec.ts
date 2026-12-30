import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RAKIT_DIR, VALID, cfgRun, tmpDir, tmpEtc, withoutKey } from './helpers';

// Each case spawns bash several times; under parallel load the 5 s default flakes (dex with LDAP renders twice).
vi.setConfig({ testTimeout: 20_000 });

const REPO_COMPOSE = join(RAKIT_DIR, 'compose.yaml');

type Rendered = {
  status: number;
  stderr: string;
  dir: string;
  file: (n: string) => string;
  exists: (n: string) => boolean;
  mode: (n: string) => number;
};

const LDAP = [
  'RAKIT_LDAP_HOST=ldap.corp.example:636',
  'RAKIT_LDAP_BIND_DN=cn=svc,dc=corp,dc=example',
  'RAKIT_LDAP_BIND_PW=bindpw',
  'RAKIT_LDAP_USER_BASE_DN=ou=people,dc=corp,dc=example',
  'RAKIT_LDAP_GROUP_BASE_DN=ou=groups,dc=corp,dc=example',
].join('\n');

const OIDC = [
  'RAKIT_IDP=oidc',
  'RAKIT_OIDC_ISSUER=https://login.corp.example/realms/corp',
  'RAKIT_OIDC_CLIENT_ID=rakit',
  `RAKIT_OIDC_CLIENT_SECRET=${'x'.repeat(32)}`,
].join('\n');

/** Runs rakit_config on VALID + extra, then the lib function in `call` against a fresh scratch dir. */
function lib(
  extra: string,
  call: (norm: string, out: string, rel: string) => string,
  env: Record<string, string> = {},
) {
  tmpEtc();

  const d = tmpDir();
  const cfg = join(d, 'rakit.env');
  const tls = join(d, 'tls');
  mkdirSync(tls);
  writeFileSync(join(tls, 'cert.pem'), 'c');
  writeFileSync(join(tls, 'key.pem'), 'k');
  writeFileSync(join(d, 'ca.pem'), 'ca');
  writeFileSync(
    join(d, 'bolt-sandbox.env'),
    'RUNTIME_DOCKER_SOCKET=/run/user/997/docker.sock\nRUNTIME_DOCKER_SOCKET_HOST=/run/user/997/docker.sock\nRUNTIME_DOCKER_GID=997\n',
  );
  writeFileSync(
    join(d, 'bolt-deploy.env'),
    'RUNTIME_DOCKER_SOCKET_HOST=/run/user/995/docker.sock\nRUNTIME_DOCKER_GID=995\n',
  );
  writeFileSync(
    cfg,
    (extra.includes('RAKIT_IDP=oidc') ? withoutKey(VALID, 'RAKIT_DEX_ADMIN_PASSWORD_HASH') : VALID) +
      extra +
      `\nRAKIT_TLS_CERT=${join(tls, 'cert.pem')}\nRAKIT_TLS_KEY=${join(tls, 'key.pem')}\n`,
  );

  const out = join(d, 'out');
  const script = `set -euo pipefail; RELEASE=${JSON.stringify(RAKIT_DIR)}; . "$RELEASE/lib/common.sh"; . "$RELEASE/lib/config.sh"; . "$RELEASE/lib/render.sh"; rakit_config ${JSON.stringify(cfg)} > ${JSON.stringify(join(d, 'norm'))}; ${call(join(d, 'norm'), out, RAKIT_DIR)}`;

  const r = spawnSync('/bin/bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: d,
      RAKIT_ETC: join(d, 'etc'),
      RAKIT_HOST_ENV_DIR: d,
      RAKIT_VERSION: '1.2.3',
      RAKIT_VM_DOCKER_GID: '996',
      RAKIT_HOST_SCRIPTS: join(RAKIT_DIR, '../../services/runtime/host'),
      ...env,
    },
  });

  return { r, d, out };
}

function render(extra: string, env: Record<string, string> = {}): Rendered {
  const { r, out } = lib(extra, (n, o, rel) => `rakit_render ${n} ${o} ${rel}`, env);

  return {
    status: r.status ?? -1,
    stderr: r.stderr,
    dir: out,
    file: (n) => readFileSync(join(out, n), 'utf8'),
    exists: (n) => existsSync(join(out, n)),
    mode: (n) => statSync(join(out, n)).mode & 0o777,
  };
}

describe('rakit_render', () => {
  it.each([
    ['acme', ['tls {', 'on_demand'], ['tls internal', '/etc/rakit/tls/cert.pem']],
    ['internal', ['tls internal', 'tls internal {'], ['/etc/rakit/tls/cert.pem']],
    ['provided', ['tls /etc/rakit/tls/cert.pem /etc/rakit/tls/key.pem'], ['on_demand', 'tls internal']],
  ])('Caddyfile for TLS %s', (mode, has, hasNot) => {
    const out = render(`RAKIT_TLS=${mode}\n`);
    expect(out.stderr).toBe('');

    const caddy = out.file('Caddyfile');

    for (const s of has) {
      expect(caddy).toContain(s);
    }

    for (const s of hasNot) {
      expect(caddy).not.toContain(s);
    }

    expect(caddy).not.toContain('@TLS_');
    expect(caddy).not.toContain('# @GLOBAL@');
    expect(caddy).toContain('request_header -X-Auth-*');
    expect(out.mode('Caddyfile')).toBe(0o644);
  });

  it('acme and internal keep the on-demand ask endpoint', () => {
    expect(render('RAKIT_TLS=acme\n').file('Caddyfile')).toContain(
      'ask http://{$RUNTIME_UPSTREAM:runtime:7070}/runtime/tls-ask',
    );
  });

  it('oidc mode points oauth2-proxy at the corporate issuer and turns Dex off', () => {
    const out = render(`${OIDC}\n`);
    expect(out.stderr).toBe('');
    expect(out.file('auth.env')).toContain('OAUTH2_PROXY_OIDC_ISSUER_URL=https://login.corp.example/realms/corp\n');
    expect(out.file('auth.env')).toContain(`OAUTH2_PROXY_CLIENT_SECRET=${'x'.repeat(32)}\n`);
    expect(out.file('auth.env')).toContain('OAUTH2_PROXY_COOKIE_CSRF_PER_REQUEST=true\n');
    expect(out.file('auth.env')).not.toContain('DEX_ADMIN');
    expect(out.file('compose.env')).toContain('COMPOSE_PROFILES=production\n');
    expect(out.exists('dex.yaml')).toBe(false);
  });

  it('dex mode uses the local issuer, the dex profile and the client secret', () => {
    const out = render('');
    expect(out.file('auth.env')).toContain('OAUTH2_PROXY_OIDC_ISSUER_URL=https://rakit.example.com/dex\n');
    expect(out.file('auth.env')).toContain('OAUTH2_PROXY_CLIENT_ID=rakit\n');
    expect(out.file('auth.env')).toContain('OAUTH2_PROXY_COOKIE_CSRF_PER_REQUEST=true\n');
    expect(out.file('auth.env')).toContain(`OAUTH2_PROXY_CLIENT_SECRET=${'4d'.repeat(32)}\n`);
    expect(out.file('dex.env')).toContain('DEX_ADMIN_EMAIL=admin@example.com\n');
    expect(out.file('dex.env')).toContain(`DEX_ADMIN_PASSWORD_HASH=$2a$14$${'a'.repeat(53)}\n`);
    expect(out.file('dex.env')).toContain(`OAUTH2_PROXY_CLIENT_SECRET=${'4d'.repeat(32)}\n`);
    expect(out.file('compose.env')).toMatch(/^RAKIT_CADDY_ROOT_CRT=.*\/out\/caddy-root\.crt$/m);
    expect(out.file('auth.env')).toContain('OAUTH2_PROXY_PROVIDER_CA_FILES=/etc/rakit/caddy-root.crt\n');
    expect(out.file('compose.env')).toContain('COMPOSE_PROFILES=production,dex\n');
    expect(out.exists('dex.yaml')).toBe(true);
  });

  it('dex with LDAP opens the LDAP block, without LDAP it stays commented', () => {
    expect(render(`${LDAP}\n`).file('dex.yaml')).toMatch(/^connectors:\n {2}- type: ldap/m);
    expect(render(`${LDAP}\n`).file('dex.env')).toContain('LDAP_HOST=ldap.corp.example:636\n');
    expect(render('').file('dex.yaml')).not.toMatch(/^connectors:/m);
    expect(render('').file('dex.env')).not.toContain('LDAP_');
  });

  it('kata isolation selects the kata runtime and the VM daemon socket', () => {
    const out = render('RAKIT_ISOLATION=kata\n');
    expect(out.file('runtime.env')).toContain('RUNTIME_OCI_RUNTIME=kata\n');
    expect(out.file('compose.env')).toContain('RUNTIME_DOCKER_SOCKET_HOST=/run/bolt-vm-docker/docker.sock\n');
    expect(out.file('compose.env')).toContain('RUNTIME_DOCKER_GID=996\n');
    expect(out.file('compose.env')).toContain('RUNTIME_DEPLOY_DOCKER_SOCKET_HOST=/run/user/995/docker.sock\n');
  });

  it('runc reads the sandbox daemon facts from /etc/bolt-sandbox.env', () => {
    const out = render('');
    expect(out.file('runtime.env')).toContain('RUNTIME_OCI_RUNTIME=\n');
    expect(out.file('compose.env')).toContain('RUNTIME_DOCKER_SOCKET_HOST=/run/user/997/docker.sock\n');
    expect(out.file('compose.env')).toContain('RUNTIME_DOCKER_GID=997\n');
    expect(out.file('compose.env')).toContain('RUNTIME_DEPLOY_DOCKER_GID=995\n');
    expect(out.file('compose.env')).toContain('RAKIT_VERSION=1.2.3\n');
  });

  it('asks for rakit install first when a host env file is missing', () => {
    const { r } = lib('', (n, o, rel) => `rm "$RAKIT_HOST_ENV_DIR/bolt-deploy.env"; rakit_render ${n} ${o} ${rel}`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('run rakit install first');
  });

  it('secret files are 0600 and the directory 0700', () => {
    const out = render('');

    for (const f of ['app.env', 'runtime.env', 'auth.env', 'dex.env', 'compose.env', 'caddy.env']) {
      expect(out.mode(f)).toBe(0o600);
    }

    expect(statSync(out.dir).mode & 0o777).toBe(0o700);
  });

  it('app.env and runtime.env carry the keys the services read', () => {
    const out = render('RAKIT_NPM_REGISTRY=https://npm.corp.example\nRAKIT_EGRESS_ALLOW=10.20.5.7:5432\n');
    const app = out.file('app.env');

    for (const s of [
      'AUTH_USER_HEADER=X-Auth-User\n',
      'AUTH_PROVIDER=oidc\n',
      'AUTH_LOGOUT_URL=/oauth2/sign_out?rd=%2F\n',
      'ADMIN_USERS=admin@example.com\n',
      'VITE_PUBLIC_APP_URL=https://rakit.example.com\n',
      'ALLOWED_HOSTS=rakit.example.com,app-prod\n',
      'RAKIT_RUNTIME_MODE=remote-only\n',
      'RAKIT_EGRESS_ALLOW=10.20.5.7:5432\n',
      'RAKIT_EGRESS_INTERNET=on\n',
    ]) {
      expect(app).toContain(s);
    }

    expect(app).not.toContain('NODE_EXTRA_CA_CERTS');
    expect(app).not.toContain('RUNTIME_PROXY_SECRET');

    const rt = out.file('runtime.env');

    for (const s of [
      `RUNTIME_PROXY_SECRET=${'2b'.repeat(32)}\n`,
      'RUNTIME_PREVIEW_DOMAIN=rakit.example.com\n',
      'RUNTIME_APPS_DOMAIN=apps.rakit.example.com\n',
      'RUNTIME_IMAGE=bolt-sandbox:site\n',
      'RUNTIME_CPUS=1\n',
      'RUNTIME_MEMORY_MB=1536\n',
      'RUNTIME_PIDS=512\n',
      'RUNTIME_MAX_PER_USER=1\n',
      'RUNTIME_MAX_GLOBAL=3\n',
      'RAKIT_NPM_REGISTRY=https://npm.corp.example\n',
      'RAKIT_PIP_INDEX_URL=\n',
    ]) {
      expect(rt).toContain(s);
    }

    expect(out.file('caddy.env')).toBe(`RUNTIME_PROXY_SECRET=${'2b'.repeat(32)}\n`);
  });

  it('a company CA reaches the app, oauth2-proxy and compose', () => {
    const out = render('');
    expect(out.file('app.env')).not.toContain('NODE_EXTRA_CA_CERTS');
    expect(out.file('compose.env')).toContain('RAKIT_CA_FILE=/dev/null\n');

    const ca = lib(
      '',
      (n, o, rel) =>
        `printf 'RAKIT_CA_FILE=%s\\n' "$RAKIT_ETC/../ca.pem" >> ${JSON.stringify(join(tmpDir(), 'rakit.env'))}; rakit_config ${JSON.stringify(join(tmpDir(), 'rakit.env'))} > ${n}; rakit_render ${n} ${o} ${rel}`,
    );
    expect(ca.r.stderr).toBe('');

    const read = (f: string) => readFileSync(join(ca.out, f), 'utf8');
    expect(read('app.env')).toContain('NODE_EXTRA_CA_CERTS=/etc/rakit/ca.pem\n');

    // compose mounts the checked 0644 copy install made in RAKIT_ETC (backed up), never the admin's original
    expect(read('compose.env')).toContain(`RAKIT_CA_FILE=${join(ca.d, 'etc', 'ca.pem')}\n`);
    expect(read('auth.env')).toContain('OAUTH2_PROXY_PROVIDER_CA_FILES=/etc/rakit/caddy-root.crt,/etc/rakit/ca.pem\n');
    expect(read('auth.env')).toContain('OAUTH2_PROXY_USE_SYSTEM_TRUST_STORE=true\n');
  });

  it('values reach the files literally', () => {
    const out = render(`${OIDC}\nRAKIT_OIDC_SCOPE=openid $(id) \`id\` $HOME\n`);
    expect(out.file('auth.env')).toContain('OAUTH2_PROXY_SCOPE=openid $(id) `id` $HOME\n');
  });

  it('renders the same bytes twice and replaces an earlier render', () => {
    const { r, out } = lib(
      '',
      (n, o, rel) =>
        `rakit_render ${n} ${o} ${rel}; cp -R ${o} ${o}.1; rakit_render ${n} ${o} ${rel}; diff -r ${o} ${o}.1`,
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(existsSync(`${out}.1`)).toBe(true);

    // no temp leftovers
    const ls = spawnSync('ls', ['-A', out], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    expect(ls.sort()).toEqual([
      'Caddyfile',
      'app.env',
      'auth.env',
      'caddy.env',
      'compose.env',
      'dex.env',
      'dex.yaml',
      'runtime.env',
    ]);
  });

  it('a failed render leaves the previous files untouched', () => {
    const { r, out } = lib(
      '',
      (n, o, rel) =>
        `rakit_render ${n} ${o} ${rel}; cp ${o}/app.env ${o}/keep; rm "$RAKIT_HOST_ENV_DIR/bolt-sandbox.env"; rakit_render ${n} ${o} ${rel} || true; cmp ${o}/app.env ${o}/keep`,
    );
    expect(r.status).toBe(0);
    expect(existsSync(join(out, 'app.env'))).toBe(true);
  });
});

describe('rakit_render: the packaged .NET feed', () => {
  const OFF = 'RAKIT_EGRESS_INTERNET=off\nRAKIT_EGRESS_DNS=10.0.0.2\n';
  const PROXY = 'RAKIT_EGRESS_INTERNET=proxy:http://10.0.0.9:3128\nRAKIT_EGRESS_DNS=10.0.0.2\n';
  const MIRROR = 'RAKIT_NUGET_SOURCE=https://nuget.corp.example/v3/index.json\n';
  const FEEDS = 'dotnet 1.0.0\\nsdk sha256:abc\\n';
  const ON_VARS = ['RAKIT_OFFLINE_NUGET=1\n', 'RAKIT_DOTNET_FEED_IMAGE=rakit-feed-dotnet:1.0.0\n'];

  /** Renders a release directory of its own; `feeds` is printf text for its FEEDS file, null for none. */
  function withFeeds(feeds: string | null, extra: string) {
    const { r, out } = lib(extra, (n, o, rel) => {
      const copy = '"$RAKIT_ETC/../rel"';
      const write = feeds === null ? '' : `printf '${feeds}' > ${copy}/FEEDS; `;

      return `mkdir -p ${copy}; cp -R ${rel}/templates ${copy}/; cp ${rel}/../auth/dex.example.yaml ${copy}/templates/dex.yaml; ${write}rakit_render ${n} ${o} ${copy}`;
    });

    return { r, rt: () => readFileSync(join(out, 'runtime.env'), 'utf8'), out };
  }

  it.each([
    ['off', OFF],
    ['off with a client mirror (the runtime prefers the mirror)', OFF + MIRROR],
  ])('internet %s: turns the feed on', (_, extra) => {
    const { r, rt } = withFeeds(FEEDS, extra);
    expect(r.stderr).toBe('');

    for (const v of ON_VARS) {
      expect(rt()).toContain(v);
    }
  });

  it.each([
    ['no FEEDS', null, OFF],
    ['internet empty (on)', FEEDS, ''],
    ['internet on', FEEDS, 'RAKIT_EGRESS_INTERNET=on\n'],
    ['internet through a proxy', FEEDS, PROXY],
  ])('%s: neither variable', (_, feeds, extra) => {
    const { r, rt } = withFeeds(feeds, extra);
    expect(r.stderr).toBe('');
    expect(rt()).not.toContain('RAKIT_OFFLINE_NUGET');
    expect(rt()).not.toContain('RAKIT_DOTNET_FEED_IMAGE');
  });

  it('always hands the client mirror to the runtime', () => {
    expect(withFeeds(null, MIRROR).rt()).toContain(MIRROR);
    expect(withFeeds(null, '').rt()).toContain('RAKIT_NUGET_SOURCE=\n');
  });

  it.each(['sdk sha256:abc\\n', 'dotnet \\n', 'dotnet 1.0\\n', 'dotnet 1.0.0 x\\n', 'dotnet 1.0.0\\ndotnet 2.0.0\\n'])(
    'refuses FEEDS %j',
    (feeds) => {
      const { r, out } = withFeeds(feeds, OFF);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("FEEDS has no valid 'dotnet <version>' line");
      expect(existsSync(join(out, 'runtime.env'))).toBe(false);
    },
  );
});

describe('rakit_render hardening', () => {
  const keys = (f: string) =>
    f
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('=')[0]);

  it('splits secrets: oauth2-proxy gets no DEX or LDAP key, Dex no cookie secret', () => {
    const out = render(`${LDAP}\n`);
    const auth = keys(out.file('auth.env'));
    const dex = keys(out.file('dex.env'));
    expect(auth).toContain('OAUTH2_PROXY_COOKIE_SECRET');
    expect(auth).toContain('OAUTH2_PROXY_CLIENT_SECRET');
    expect(auth.filter((k) => /^(DEX_|LDAP_)/.test(k))).toEqual([]);
    expect(dex.sort()).toEqual(
      [
        'DEX_ADMIN_EMAIL',
        'DEX_ADMIN_PASSWORD_HASH',
        'LDAP_BIND_DN',
        'LDAP_BIND_PW',
        'LDAP_GROUP_BASE_DN',
        'LDAP_HOST',
        'LDAP_USER_BASE_DN',
        'OAUTH2_PROXY_CLIENT_SECRET',
      ].sort(),
    );
  });

  it('mounts only the exported root certificate into oauth2-proxy, /dev/null when not needed', () => {
    expect(render('RAKIT_TLS=acme\n').file('compose.env')).toContain('RAKIT_CADDY_ROOT_CRT=/dev/null\n');
    expect(render(`${OIDC}\n`).file('compose.env')).toContain('RAKIT_CADDY_ROOT_CRT=/dev/null\n');
    expect(render('RAKIT_TLS=acme\n').file('auth.env')).not.toContain('PROVIDER_CA_FILES');
  });

  it('custom CA files add to the system trust store, never replace it', () => {
    // dex + internal sets Caddy's root as a CA file: the system store must stay on too
    expect(render('').file('auth.env')).toContain('OAUTH2_PROXY_USE_SYSTEM_TRUST_STORE=true\n');
    expect(render('RAKIT_TLS=acme\n').file('auth.env')).not.toContain('USE_SYSTEM_TRUST_STORE');
    expect(render(`${OIDC}\n`).file('auth.env')).not.toContain('USE_SYSTEM_TRUST_STORE');
  });

  it('never creates caddy-root.crt and leaves one an installer put there alone', () => {
    expect(render('').exists('caddy-root.crt')).toBe(false);

    const { r, out } = lib(
      '',
      (n, o, rel) =>
        `mkdir -p ${o}; echo CERT > ${o}/caddy-root.crt; rakit_render ${n} ${o} ${rel}; grep -qx CERT ${o}/caddy-root.crt`,
    );
    expect(r.status).toBe(0);
    expect(existsSync(join(out, 'caddy-root.crt'))).toBe(true);
  });

  it('fails inside if with a missing template and keeps the previous output', () => {
    const { r, out } = lib(
      '',
      (n, o, rel) =>
        `rakit_render ${n} ${o} ${rel}; cp ${o}/Caddyfile ${o}/keep; cp -R ${rel} "$RAKIT_ETC/../rel"; rm "$RAKIT_ETC/../rel/templates/Caddyfile"; if rakit_render ${n} ${o} "$RAKIT_ETC/../rel"; then echo SUCCEEDED; fi; cmp ${o}/Caddyfile ${o}/keep`,
    );
    expect(r.stdout).not.toContain('SUCCEEDED');
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('Caddyfile not found');
    expect(readFileSync(join(out, 'Caddyfile'), 'utf8')).toContain('request_header -X-Auth-*');
  });

  it('refuses a proxy secret that could change the Caddyfile structure', () => {
    const r = cfgRun(
      VALID.replace(/RUNTIME_PROXY_SECRET=.*/, `RUNTIME_PROXY_SECRET=abc } respond "x" { ${'0'.repeat(32)}`),
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('RUNTIME_PROXY_SECRET');
  });

  it('refuses TLS and CA paths with characters that reach the Caddyfile or compose.env', () => {
    for (const bad of [
      'RAKIT_TLS_CERT=/etc/a b/cert.pem',
      'RAKIT_TLS_KEY=/etc/a}/key.pem',
      'RAKIT_CA_FILE=/etc/$HOME/ca.pem',
    ]) {
      const r = cfgRun(`${VALID}${bad}\n`, { env: { RAKIT_CONFIG_NOFILES: '1' } });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(bad.split('=')[0]);
    }
  });

  it('refuses a single quote in LDAP values', () => {
    const r = cfgRun(`${VALID}${LDAP.replace('bindpw', "bind'pw")}\n`);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('RAKIT_LDAP_BIND_PW');
  });

  it('the package VERSION file wins over the RAKIT_VERSION environment variable', () => {
    const { r, out } = lib(
      '',
      (n, o, rel) =>
        `cp -R ${rel} "$RAKIT_ETC/../rel"; echo 4.5.6 > "$RAKIT_ETC/../rel/VERSION"; cp ${rel}/../auth/dex.example.yaml "$RAKIT_ETC/../rel/templates/dex.yaml"; rakit_render ${n} ${o} "$RAKIT_ETC/../rel"`,
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(join(out, 'compose.env'), 'utf8')).toContain('RAKIT_VERSION=4.5.6\n');
  });
});

describe('rakit_render_egress', () => {
  it('carries only the three egress keys, 0644', () => {
    const { r, d } = lib(
      'RAKIT_EGRESS_ALLOW=10.20.5.7:5432\n',
      (n) =>
        `rakit_render_egress ${n} "$RAKIT_ETC/../egress.env"; stat -c %a "$RAKIT_ETC/../egress.env" 2>/dev/null || stat -f %Lp "$RAKIT_ETC/../egress.env"`,
    );
    expect(r.stderr).toBe('');
    expect(readFileSync(join(d, 'egress.env'), 'utf8').split('\n').filter(Boolean)).toEqual([
      'RAKIT_EGRESS_ALLOW=10.20.5.7:5432',
      'RAKIT_EGRESS_DNS=',
      'RAKIT_EGRESS_INTERNET=on',
    ]);
    expect(r.stdout.trim()).toBe('644');
  });
});

describe('release compose.yaml', () => {
  const yaml = readFileSync(REPO_COMPOSE, 'utf8');

  it('never builds and pins every image', () => {
    expect(yaml).not.toMatch(/^\s+build:/m);

    for (const img of [
      'caddy:2.10.2-alpine',
      'quay.io/oauth2-proxy/oauth2-proxy:v7.12.0',
      'ghcr.io/dexidp/dex:v2.44.0',
      'rakit/app:${RAKIT_VERSION}',
      'rakit/runtime:${RAKIT_VERSION}',
    ]) {
      expect(yaml).toContain(img);
    }

    expect(yaml.match(/^\s+pull_policy: never$/gm)?.length).toBe(7);
    expect(yaml).toContain('GUARD_MODE=deploy');
  });

  it('feeds services from the generated files and not from the repo .env', () => {
    for (const f of ['app.env', 'runtime.env', 'auth.env', 'dex.env', 'caddy.env']) {
      expect(yaml).toContain(`/etc/rakit/generated/${f}`);
    }

    expect(yaml).not.toMatch(/\.env\.(local|runtime|auth)/);
    expect(yaml).toContain('format: raw');

    // oidc mode renders no dex.env, and Compose may read the env_files of a profile-disabled service
    expect(yaml).toMatch(/- path: \/etc\/rakit\/generated\/dex\.env\n\s+format: raw\n\s+required: false\n/);
    expect(yaml).toContain('/etc/rakit/generated/Caddyfile:/etc/caddy/Caddyfile:ro');
    expect(yaml).toContain('/etc/rakit/generated/dex.yaml:/etc/dex/config.yaml:ro');
    expect(yaml).toContain('${RAKIT_TLS_DIR}:/etc/rakit/tls:ro');
    expect(yaml).toContain('${RAKIT_CA_FILE}:/etc/rakit/ca.pem:ro');
    expect(yaml).toContain('profiles: [dex]');
  });

  it('keeps the guards locked down and the raw sockets out of app and runtime', () => {
    expect(yaml.match(/network_mode: none/g)?.length).toBe(2);
    expect(yaml.match(/read_only: true/g)?.length).toBe(3); // two guards + the read-only root certificate mount
    expect(yaml.match(/no-new-privileges:true/g)?.length).toBe(2);
    expect(yaml.match(/create_host_path: false/g)?.length).toBe(3);
    expect(yaml).not.toContain('/var/run/docker.sock');

    // oauth2-proxy never mounts the volume with Caddy's CA and TLS private keys
    expect(yaml).not.toContain('caddy-data:/caddy-data');

    // long syntax with create_host_path false: a premature `up` fails instead of creating a root-owned directory
    expect(yaml).toMatch(
      /source: '\$\{RAKIT_CADDY_ROOT_CRT\}'\n\s+target: \/etc\/rakit\/caddy-root\.crt\n\s+read_only: true\n\s+bind:\n\s+create_host_path: false/,
    );
  });
});
