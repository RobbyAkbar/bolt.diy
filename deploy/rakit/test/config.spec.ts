import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HEAD,
  RAKIT_DIR,
  SECRETS,
  VALID,
  cfgRun,
  getRun,
  runRakit,
  tmpDir,
  tmpEtc,
  valueOf,
  withoutKey,
} from './helpers';

const cfg = (body: string) => cfgRun(body).stdout;

/** HEAD + `line` as line 3 + every secret except the one `line` sets. */
function with3(line: string): string {
  const key = line.slice(0, line.indexOf('='));

  return `${HEAD}${line}\n${withoutKey(SECRETS, key)}\n`;
}

describe('rakit_config', () => {
  it('fills the defaults', () => {
    tmpEtc();

    const out = cfg(HEAD + SECRETS);
    expect(out).toContain('RAKIT_APPS_DOMAIN=apps.rakit.example.com');
    expect(out).toContain('RAKIT_TLS=internal');
    expect(out).toContain('RAKIT_IDP=dex');
    expect(out).toContain('RAKIT_ISOLATION=runc');
    expect(out).toContain('RAKIT_SANDBOX_MEMORY_MB=1536');
    expect(out).toContain('RAKIT_TLS_CERT=/etc/rakit/tls/cert.pem');
  });

  it('prints the keys in table order, one KEY=value per line', () => {
    const keys = cfg(HEAD + SECRETS)
      .trim()
      .split('\n')
      .map((l) => l.split('=')[0]);
    expect(keys.slice(0, 4)).toEqual(['RAKIT_DOMAIN', 'RAKIT_APPS_DOMAIN', 'RAKIT_ADMIN_EMAIL', 'RAKIT_TLS']);
    expect(keys[keys.length - 1]).toBe('RAKIT_OAUTH2_CLIENT_SECRET');
  });

  it('strips one pair of quotes, comments and blank lines are ignored', () => {
    const out = cfg(
      `# note\n\n${HEAD}RAKIT_NPM_REGISTRY="https://npm.corp.example"\nRAKIT_PIP_INDEX_URL='https://pip.corp.example/simple'\n${SECRETS}\n`,
    );
    expect(out).toContain('RAKIT_NPM_REGISTRY=https://npm.corp.example\n');
    expect(out).toContain('RAKIT_PIP_INDEX_URL=https://pip.corp.example/simple\n');
  });

  it.each([
    ['RAKIT_ISOLATON=kata', 'line 3'],
    ['export RAKIT_TLS=acme', 'line 3'],
    [' RAKIT_TLS=acme', 'line 3'],
    ['PATH=/tmp', 'line 3'],
    ['RAKIT_TLS=internal', 'RAKIT_TLS'], // duplicated below
    ['RAKIT_TLS=selfsigned', 'RAKIT_TLS'],
    ['RAKIT_IDP=ldap', 'RAKIT_IDP'],
    ['RAKIT_DOMAIN=Rakit.Example.com', 'RAKIT_DOMAIN'],
    ['RAKIT_DOMAIN=localhost', 'RAKIT_DOMAIN'],
    ['RAKIT_APPS_DOMAIN=rakit.example.com', 'RAKIT_APPS_DOMAIN'],
    ['RAKIT_ADMIN_EMAIL=Admin@Example.com', 'RAKIT_ADMIN_EMAIL'],
    ['RAKIT_SANDBOX_CPUS=0', 'RAKIT_SANDBOX_CPUS'],
    ['RAKIT_SANDBOX_PIDS=abc', 'RAKIT_SANDBOX_PIDS'],
    ['RAKIT_ISOLATION=gvisor', 'RAKIT_ISOLATION'],
    ['RAKIT_NPM_REGISTRY=npm.corp.example', 'RAKIT_NPM_REGISTRY'],
    ['RAKIT_DOCKER_MIRROR=https://a b', 'RAKIT_DOCKER_MIRROR'],

    // the mirror goes into daemon.json as a JSON string: no quote or backslash may break out of it
    ['RAKIT_DOCKER_MIRROR=https://a"b', 'RAKIT_DOCKER_MIRROR'],
    ['RAKIT_DOCKER_MIRROR=https://a\\b', 'RAKIT_DOCKER_MIRROR'],
    ['RAKIT_DOCKER_MIRROR=https://a\tb', 'RAKIT_DOCKER_MIRROR'],
    ['RAKIT_CA_FILE=relative/ca.pem', 'RAKIT_CA_FILE'],
    ['RAKIT_LDAP_HOST=ldap.corp.example:636', 'RAKIT_LDAP_BIND_DN'],
    ['RAKIT_EGRESS_INTERNET=off', 'RAKIT_EGRESS'],
    ['RAKIT_EGRESS_ALLOW=10.0.0.0/4', 'RAKIT_EGRESS'],
    ['SECRETS_ENCRYPTION_KEY=short', 'SECRETS_ENCRYPTION_KEY'],
    ['RAKIT_INTERNAL_SECRET=short', 'RAKIT_INTERNAL_SECRET'],
    ['RAKIT_OAUTH2_COOKIE_SECRET=abc', 'RAKIT_OAUTH2_COOKIE_SECRET'],
    ['RAKIT_DEX_ADMIN_PASSWORD_HASH=plain', 'RAKIT_DEX_ADMIN_PASSWORD_HASH'],
  ])('%s is refused', (line, mentions) => {
    const body = line === 'RAKIT_TLS=internal' ? `${with3(line)}RAKIT_TLS=acme\n` : with3(line);
    const r = cfgRun(body);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain(mentions);
  });

  it.each(['https://u:s3cret@nuget.corp.example/v3', 'https://u:pa/s3cret@nuget.corp.example/v3'])(
    'refuses user info in the NuGet source without printing it: %s',
    (url) => {
      const r = cfgRun(with3(`RAKIT_NUGET_SOURCE=${url}`));
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('RAKIT_NUGET_SOURCE must not contain a user name or password');
      expect(r.stderr).not.toContain('s3cret');
    },
  );

  it('fails when it cannot make the egress draft, instead of checking nothing', () => {
    const r = cfgRun(with3('RAKIT_EGRESS_INTERNET=off'), { env: { TMPDIR: '/nonexistent-rakit-test-tmp' } });

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('RAKIT_EGRESS');
  });

  it('requires domain, email and every generated secret', () => {
    expect(cfgRun(SECRETS).stderr).toContain('RAKIT_DOMAIN');

    for (const key of [
      'RAKIT_INTERNAL_SECRET',
      'RUNTIME_PROXY_SECRET',
      'SECRETS_ENCRYPTION_KEY',
      'RAKIT_OAUTH2_COOKIE_SECRET',
      'RAKIT_OAUTH2_CLIENT_SECRET',
    ]) {
      const r = cfgRun(HEAD + withoutKey(SECRETS, key));
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(key);
    }
  });

  it('checks the oidc and ldap sets', () => {
    const oidc = `${HEAD}RAKIT_IDP=oidc\n${withoutKey(withoutKey(SECRETS, 'RAKIT_DEX_ADMIN_PASSWORD_HASH'), 'RAKIT_OAUTH2_CLIENT_SECRET')}\n`;
    expect(cfgRun(oidc).stderr).toContain('RAKIT_OIDC_ISSUER');

    const full = `${oidc}RAKIT_OIDC_ISSUER=https://idp.corp.example\nRAKIT_OIDC_CLIENT_ID=rakit\nRAKIT_OIDC_CLIENT_SECRET=s\n`;
    const ok = cfgRun(full);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('RAKIT_OIDC_SCOPE=openid profile email');
    expect(cfgRun(full.replace('https://idp', 'http://idp')).stderr).toContain('RAKIT_OIDC_ISSUER');

    const ldap = [
      'RAKIT_LDAP_HOST=ldap.corp.example:636',
      'RAKIT_LDAP_BIND_DN=cn=svc,dc=corp,dc=example',
      'RAKIT_LDAP_BIND_PW=pw',
      'RAKIT_LDAP_USER_BASE_DN=ou=people,dc=corp,dc=example',
      'RAKIT_LDAP_GROUP_BASE_DN=ou=groups,dc=corp,dc=example',
    ].join('\n');
    expect(cfgRun(`${HEAD}${ldap}\n${SECRETS}\n`).status).toBe(0);
  });

  it('checks the files named by provided TLS and the CA file', () => {
    const base = `${HEAD}RAKIT_TLS=provided\n${SECRETS}\n`;
    const pem = join(tmpDir(), 'cert.pem');
    expect(cfgRun(`${base}RAKIT_TLS_CERT=${pem}\nRAKIT_TLS_KEY=${pem}\n`).stderr).toContain('RAKIT_TLS_CERT');

    writeFileSync(pem, 'x');
    expect(cfgRun(`${base}RAKIT_TLS_CERT=${pem}\nRAKIT_TLS_KEY=${pem}\n`).status).toBe(0);
    expect(
      cfgRun(`${base}RAKIT_TLS_CERT=${pem}\nRAKIT_TLS_KEY=${pem}\nRAKIT_CA_FILE=${pem}.missing\n`).stderr,
    ).toContain('RAKIT_CA_FILE');
  });

  it('accepts a proxy egress mode with its DNS', () => {
    const r = cfgRun(
      with3('RAKIT_EGRESS_INTERNET=proxy:http://10.0.0.9:3128') +
        'RAKIT_EGRESS_DNS=10.20.5.7\nRAKIT_EGRESS_ALLOW=10.20.5.7:443\n',
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('RAKIT_EGRESS_INTERNET=proxy:http://10.0.0.9:3128');
  });

  it('never executes a value', () => {
    const marker = join(tmpDir(), 'pwned');
    const value = `$(touch ${marker}) \`touch ${marker}\``;
    const r = cfgRun(`${HEAD}RAKIT_OIDC_SCOPE=${value}\n${SECRETS}\n`);
    expect(existsSync(marker)).toBe(false);
    expect(r.stdout).toContain(`RAKIT_OIDC_SCOPE=${value}`);
  });

  it('never repeats a value in an error', () => {
    const r = cfgRun(with3('SECRETS_ENCRYPTION_KEY=short-but-secret-looking'));
    expect(r.stderr).not.toContain('short-but-secret-looking');
  });
});

describe('rakit_get', () => {
  it('prints one value, with the dollars of a bcrypt hash intact', () => {
    const normalized = cfg(HEAD + SECRETS);
    const hash = valueOf(normalized, 'RAKIT_DEX_ADMIN_PASSWORD_HASH');
    expect(hash.startsWith('$2a$')).toBe(true);
    expect(getRun(normalized, 'RAKIT_DEX_ADMIN_PASSWORD_HASH').stdout).toBe(`${hash}\n`);
    expect(getRun(normalized, 'RAKIT_TLS').stdout).toBe('internal\n');
    expect(getRun(normalized, 'RAKIT_NPM_REGISTRY').stdout).toBe('\n');
    expect(getRun(normalized, 'NOPE').status).not.toBe(0);
  });
});

describe('rakit validate', () => {
  it('points at rakit init when there is no rakit.env', () => {
    tmpEtc();

    const r = runRakit(['validate']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('rakit init');
  });

  it('says ok without printing any value', () => {
    const etc = tmpEtc();
    writeFileSync(join(etc, 'rakit.env'), VALID);

    const r = runRakit(['validate']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('rakit.env ok\n');
    expect(r.stderr).toBe('');
  });

  it('help lists init and validate; an unknown command exits 2', () => {
    expect(runRakit(['help']).stdout).toContain('init');
    expect(runRakit(['frobnicate']).status).toBe(2);
  });
});

describe('rakit.env.example', () => {
  it('names every key, and only real ones', () => {
    const example = readFileSync(join(RAKIT_DIR, 'rakit.env.example'), 'utf8');
    const named = [...example.matchAll(/^#?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]).sort();

    const real = cfg(HEAD + SECRETS)
      .trim()
      .split('\n')
      .map((l) => l.split('=')[0])
      .sort();
    expect(named).toEqual(real);
  });
});
