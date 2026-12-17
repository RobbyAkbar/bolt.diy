import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VALID } from './helpers';
import { files, installed, listOut, mode, outDir, put, untar } from './ops';

const secretValues = VALID.split('\n')
  .filter((l) => /^[A-Z0-9_]+=/.test(l) && /SECRET|KEY|HASH|PASSWORD/.test(l))
  .map((l) => l.slice(l.indexOf('=') + 1));

const LOGGER = `
for a in "$@"; do case "$a" in
  config) printf 'caddy\\napp-prod\\n'; exit 0 ;;
  logs) echo "GET https://admin:Hunter2Pass@proxy.corp.example:3128/x ok"
        echo "Authorization: Bearer abc123def456ghi789"
        echo "cookie: _oauth2_proxy=zzzzcookievalue1234"
        echo "cfg client_secret=plantedsecret99 password=PlantedPw12345"
        echo "leaked $(grep '^RUNTIME_PROXY_SECRET=' "$RAKIT_ETC/rakit.env" | cut -d= -f2)"
        echo "dl https://tokenonly7788@registry.corp.example/x apikey=ak1234567890 x-api-key: xk1234567890"
        echo '{"apiKey":"jsonkey1234567"}'
        echo "plain log line stays"; exit 0 ;;
  ps) echo "NAME STATUS"; exit 0 ;;
esac; done
exit 0`;

describe('rakit support-bundle', () => {
  it('carries no secret and keeps the diagnostics', () => {
    const s = installed();
    const gen = join(s.etc, 'generated');

    put(join(gen, 'compose.env'), 'RAKIT_VERSION=0.1.0\nRAKIT_DOMAIN=rakit.example.com\n');
    put(join(gen, 'caddy.env'), `${VALID.split('\n').find((l) => l.startsWith('RUNTIME_PROXY_SECRET='))}\n`, 0o600);
    put(
      join(gen, 'dex.env'),
      `OAUTH2_PROXY_CLIENT_SECRET=${'4d'.repeat(32)}\nDEX_ADMIN_PASSWORD_HASH=$2a$14$${'a'.repeat(53)}\nLDAP_BIND_PW='ldap pw 8'\n`,
    );
    put(join(gen, 'auth.env'), `OAUTH2_PROXY_COOKIE_SECRET=${'3c'.repeat(16)}\nOAUTH2_PROXY_SCOPE=openid\n`);
    put(join(gen, 'Caddyfile'), 'rakit.example.com { respond ok }\n');
    put(join(gen, 'caddy-root.crt'), '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
    put(join(gen, 'stray.key'), '-----BEGIN PRIVATE KEY-----\nKEYMATERIAL\n-----END PRIVATE KEY-----\n');
    put(join(s.d, 'state', 'volumes', 'compose', 'caddy-data', 'x'), 'caddy-data-secret');

    const r = s.run(['support-bundle', '--out', outDir(s)], {
      fakes: { docker: LOGGER, journalctl: 'echo "journal line"', sudo: 'exit 0', systemctl: 'exit 0' },
    });

    expect(r.status).toBe(0);

    const [name] = listOut(s, /^rakit-support-\d{8}T\d{6}Z\.tar\.gz$/);
    expect(name).toBeDefined();
    expect(mode(join(outDir(s), name))).toBe(0o600);
    expect(r.stdout).toContain(join(outDir(s), name));

    const dir = untar(join(outDir(s), name));
    const all = files(dir);
    const text = all.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');

    expect(secretValues.length).toBeGreaterThanOrEqual(5);

    for (const v of [
      ...secretValues,
      'ldap pw 8',
      'Hunter2Pass',
      'abc123def456ghi789',
      'zzzzcookievalue1234',
      'plantedsecret99',
      'tokenonly7788',
      'ak1234567890',
      'xk1234567890',
      'jsonkey1234567',
      'PlantedPw12345',
      'KEYMATERIAL',
      'caddy-data-secret',
    ]) {
      expect(text, v).not.toContain(v);
    }

    expect(text).toContain('SECRETS_ENCRYPTION_KEY=***');
    expect(text).toContain('RAKIT_DOMAIN=rakit.example.com');
    expect(text).toContain('plain log line stays');
    expect(text).toContain('journal line');
    expect(all).toEqual(
      expect.arrayContaining([
        'VERSION',
        'uname',
        'os-release',
        'docker-version',
        'docker-info',
        'compose-ps',
        'logs-caddy',
        'logs-app-prod',
        'journal',
        'egress-check',
        'preflight',
        'etc/rakit.env',
        'generated/dex.env',
      ]),
    );
    expect(all.some((f) => /\.(key|crt|pem)$/.test(f))).toBe(false);
    expect(all.some((f) => f.includes('caddy-data'))).toBe(false);
  });

  it('still produces a bundle when a command fails', () => {
    const s = installed();
    const r = s.run(['support-bundle', '--out', outDir(s)], { fakes: { journalctl: 'exit 1', docker: 'exit 1' } });

    expect(r.status).toBe(0);
    expect(listOut(s, /^rakit-support-/).length).toBe(1);
  });
});
