import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { site } from './fixture';
import { callOrder } from './helpers';

const BASE = (c: string[]) => c[0].split('/').pop() ?? '';

const ran = (name: string, arg?: string) =>
  callOrder().some((c) => BASE(c) === name && (arg === undefined || c[1] === arg));

function envLine(s: ReturnType<typeof site>, name: string): string {
  return (
    readFileSync(join(s.d, 'calls.env'), 'utf8')
      .split('\n')
      .find((l) => l.startsWith(`${name}|`)) ?? ''
  );
}

describe('rakit verify', () => {
  it('runs the sandbox, deploy, route, image and service checks', () => {
    const s = site({ installed: true });
    const r = s.run(['verify'], { env: { RAKIT_EGRESS_VERIFY: '10.20.5.7:443' } });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('rakit verify: all checks passed');
    expect(ran('verify-sandbox-host.sh', 'bolt-sandbox') && ran('verify-sandbox-host.sh', 'bolt-deploy')).toBe(true);
    expect(ran('verify-kata-host.sh')).toBe(false);
    expect(envLine(s, 'check-caddy-routes.sh')).toContain(
      'DOMAIN=rakit.example.com|APPS=apps.rakit.example.com|CONTAINER=rakit-caddy-1',
    );
    expect(envLine(s, 'verify-sandbox-host.sh|bolt-sandbox')).toContain('EGRESS_VERIFY=10.20.5.7:443');

    const image = callOrder().find((c) => BASE(c) === 'check-image.sh')!;
    expect(image.slice(1)).toEqual(['bolt-sandbox:site', 'node python']);
    expect(envLine(s, 'check-image.sh')).toContain('DOCKER_HOST=unix:///run/user/997/docker.sock');
    expect(r.stdout).toContain('PASS app-prod running');
  });

  it('kata runs the VM-daemon check against the site image and its socket', () => {
    const s = site({ installed: true, isolation: 'kata' });

    expect(s.run(['verify']).status).toBe(0);
    expect(ran('verify-kata-host.sh')).toBe(true);
    expect(ran('verify-sandbox-host.sh', 'bolt-sandbox')).toBe(false);
    expect(ran('verify-sandbox-host.sh', 'bolt-deploy')).toBe(true);
    expect(envLine(s, 'verify-kata-host.sh')).toContain('IMAGE=bolt-sandbox:site');
    expect(envLine(s, 'check-image.sh')).toContain('DOCKER_HOST=unix:///run/bolt-vm-docker/docker.sock');
  });

  it('runs every check and fails when one fails', () => {
    const r = site({ installed: true }).run(['verify'], { env: { FAIL_SCRIPT: 'check-caddy-routes.sh' } });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL caddy routes (exit 1)');

    for (const n of ['verify-sandbox-host.sh', 'check-caddy-routes.sh', 'check-image.sh']) {
      expect(ran(n)).toBe(true);
    }
  });

  it('fails when a service is not running (also in the JSON-array form)', () => {
    const json = JSON.stringify([
      { Service: 'caddy', State: 'running' },
      { Service: 'runtime', State: 'restarting' },
    ]);

    const r = site({ installed: true }).run(['verify'], { env: { PSJSON: json, SERVICES: 'caddy runtime' } });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL runtime is restarting');
    expect(r.stdout).toContain('PASS caddy running');
  });

  it('fails for an exited service, which only `ps -a` lists', () => {
    const psjson = '{"Service":"caddy","State":"running"}\n{"Service":"app-prod","State":"exited"}\n';
    const r = site({ installed: true }).run(['verify'], { env: { PSJSON: psjson } });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL app-prod is exited');
    expect(callOrder().some((c) => c[0] === 'docker' && c.includes('ps') && c.includes('-a'))).toBe(true);
  });

  it('fails for a service that has no container, and for an unhealthy one', () => {
    const s = site({ installed: true });
    const missing = s.run(['verify'], { env: { SERVICES: 'caddy app-prod dex' } });

    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain('FAIL dex has no container');

    const sick = s.run(['verify'], {
      env: {
        PSJSON:
          '{"Service":"caddy","State":"running","Health":"unhealthy"}\n{"Service":"app-prod","State":"running"}\n',
      },
    });
    expect(sick.stdout).toContain('FAIL caddy is unhealthy');
  });

  it('fails when nothing is running', () => {
    const r = site({ installed: true }).run(['verify'], { env: { PSJSON: '' } });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL caddy has no container');
  });
});

describe('rakit verify: the packaged .NET feed', () => {
  function withFeeds(feeds = 'dotnet 1.0.0\nsdk sha256:abc\n') {
    const s = site({ installed: true });
    writeFileSync(join(s.rel, 'FEEDS'), feeds);

    return s;
  }

  const imageArgs = () =>
    callOrder()
      .find((c) => BASE(c) === 'check-image.sh')!
      .slice(1);

  it('checks the sandbox image for that version and the feed image in the deploy daemon', () => {
    const s = withFeeds();
    const r = s.run(['verify']);

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('PASS feed dotnet 1.0.0\n');
    expect(imageArgs()).toEqual(['bolt-sandbox:site', 'node python', '1.0.0']);
    expect(callOrder()).toContainEqual(['docker', 'image', 'inspect', 'rakit-feed-dotnet:1.0.0']);
    expect(readFileSync(join(s.d, 'calls.image'), 'utf8')).toBe('unix:///run/user/998/docker.sock\n');
  });

  it('fails when the deploy daemon has no feed image', () => {
    const r = withFeeds().run(['verify'], { env: { IMAGE_MISSING: '1' } });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      'FAIL feed dotnet 1.0.0 (cannot find image rakit-feed-dotnet:1.0.0, or cannot reach the deploy daemon)',
    );
    expect(r.stdout).not.toContain('PASS feed');
  });

  it('fails on a FEEDS file without a usable version', () => {
    const r = withFeeds('sdk sha256:abc\n').run(['verify']);

    expect(r.status).toBe(1);
    expect(r.stdout).toContain("FEEDS has no valid 'dotnet <version>' line");
    expect(ran('check-image.sh')).toBe(false);
  });

  it('says nothing about a feed without FEEDS', () => {
    const r = site({ installed: true }).run(['verify']);

    expect(r.stdout).not.toContain('feed');
    expect(imageArgs()).toHaveLength(2);
  });
});

describe('rakit verify: the CA bundle for the caddy routes check', () => {
  const bundle = (s: ReturnType<typeof site>) => readFileSync(join(s.d, 'calls.bundle'), 'utf8');
  const bundlePath = (s: ReturnType<typeof site>) => bundle(s).split('\n')[0].replace('BUNDLE=', '');

  /** A site with provided TLS (any readable files will do for verify), optionally with RAKIT_CA_FILE. */
  function provided(withCa: boolean) {
    const s = site({ installed: true, cfg: 'RAKIT_TLS=provided\n' });
    const f = join(s.d, 'x.pem');
    writeFileSync(f, 'x');

    const ca = withCa ? `RAKIT_CA_FILE=${f}\n` : '';
    writeFileSync(
      join(s.etc, 'rakit.env'),
      `${readFileSync(join(s.etc, 'rakit.env'), 'utf8')}RAKIT_TLS_CERT=${f}\nRAKIT_TLS_KEY=${f}\n${ca}`,
    );

    return s;
  }

  it("internal: trusts Caddy's root, read inside the container, and removes the temp file afterwards", () => {
    const s = site({ installed: true });
    const r = s.run(['verify']);

    expect(r.status).toBe(0);
    expect(bundlePath(s)).not.toBe('');
    expect(bundle(s)).toContain(readFileSync(s.env.ROOTCRT, 'utf8'));
    expect(existsSync(bundlePath(s))).toBe(false);
  });

  it('internal: no root certificate is a FAIL of that step; the other checks still run', () => {
    const s = site({ installed: true });
    const r = s.run(['verify'], { env: { CADDY_EXEC_FAIL: '1' } });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain("FAIL cannot read Caddy's root certificate");
    expect(r.stdout).toContain('FAIL caddy routes');
    expect(ran('check-image.sh')).toBe(true);
  });

  it('provided with RAKIT_CA_FILE: the system CAs plus the checked copy in /etc/rakit/ca.pem', () => {
    const s = provided(true);
    const sys = join(s.d, 'system.crt');
    writeFileSync(sys, 'SYSTEM CAS\n');
    writeFileSync(join(s.etc, 'ca.pem'), 'COMPANY CA\n');

    expect(s.run(['verify'], { env: { RAKIT_SYSTEM_CA: sys } }).status).toBe(0);
    expect(bundle(s).split('\n').slice(1, 3)).toEqual(['SYSTEM CAS', 'COMPANY CA']);
    expect(existsSync(bundlePath(s))).toBe(false);
  });

  it('provided without RAKIT_CA_FILE, and acme: curl keeps the system trust store', () => {
    const p = provided(false);
    expect(p.run(['verify']).status).toBe(0);
    expect(bundle(p)).toBe('BUNDLE=\n');

    const a = site({ installed: true, cfg: 'RAKIT_TLS=acme\n' });
    expect(a.run(['verify']).status).toBe(0);
    expect(bundle(a)).toBe('BUNDLE=\n');
  });
});

describe('rakit ca', () => {
  const pem = (s: ReturnType<typeof site>) => readFileSync(s.env.ROOTCRT, 'utf8');

  it('prints only the root certificate read inside the Caddy container', () => {
    const s = site({ installed: true });
    const r = s.run(['ca']);

    expect(r.status).toBe(0);
    expect(r.stdout).toBe(pem(s));
    expect(r.stdout).not.toContain('PRIVATE KEY');

    const exec = callOrder().find((c) => c[0] === 'docker' && c.includes('exec'))!;
    expect(exec.slice(-4)).toEqual(['-T', 'caddy', 'cat', '/data/caddy/pki/authorities/local/root.crt']);
  });

  it('writes the certificate to a file when given one', () => {
    const s = site({ installed: true });
    const out = join(s.d, 'ca.crt');

    expect(s.run(['ca', out]).status).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(pem(s));
  });

  it.each(['acme', 'provided'])('says there is no internal CA with TLS %s', (mode) => {
    const s = site({ installed: true, cfg: `RAKIT_TLS=${mode}\n` });

    if (mode === 'provided') {
      const f = join(s.d, 'x.pem');
      writeFileSync(f, 'x');
      writeFileSync(
        join(s.etc, 'rakit.env'),
        `${readFileSync(join(s.etc, 'rakit.env'), 'utf8')}RAKIT_TLS_CERT=${f}\nRAKIT_TLS_KEY=${f}\n`,
      );
    }

    const r = s.run(['ca']);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`TLS mode is ${mode}: no internal CA`);
  });

  it('fails when Caddy is not answering', () => {
    const r = site({ installed: true }).run(['ca'], { env: { CADDY_EXEC_FAIL: '1' } });

    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
  });
});
