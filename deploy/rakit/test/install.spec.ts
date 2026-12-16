import {
  existsSync,
  mkdirSync,
  readdirSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { site } from './fixture';
import { callOrder, calls } from './helpers';

const BASE = (c: string[]) => c[0].split('/').pop() ?? '';
const isUp = (c: string[]) => c[0] === 'docker' && c.includes('up');

/** Lines the fake host scripts logged: name|args|VAR=... */
function envLog(s: ReturnType<typeof site>): string[] {
  const f = join(s.d, 'calls.env');

  return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
}

const fieldOf = (line: string, key: string) =>
  line
    .split('|')
    .find((p) => p.startsWith(`${key}=`))
    ?.slice(key.length + 1);

describe('rakit install', () => {
  it('runs its steps in order and points current at the copied release', () => {
    const s = site();
    const r = s.run(['install']);

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Installed RakIT 0\.1\.0\. Next: rakit verify\n$/);

    const order = callOrder();
    const at = (pred: (c: string[]) => boolean) => order.findIndex(pred);
    const setupAt = at((c) => BASE(c) === 'setup-sandbox-host.sh');
    const deployAt = at((c) => BASE(c) === 'setup-sandbox-host.sh' && c[1] === 'bolt-deploy');
    const firstUp = at(isUp);

    expect(at((c) => c[0] === 'docker' && c[1] === 'load')).toBeLessThan(setupAt);
    expect(order.filter((c) => BASE(c) === 'setup-sandbox-host.sh').map((c) => c[1])).toEqual([
      'bolt-sandbox',
      'bolt-deploy',
    ]);
    expect(envLog(s).every((l) => fieldOf(l, 'EGRESS_FILE') === 'yes')).toBe(true);
    expect(deployAt).toBeLessThan(firstUp);
    expect(order.find(isUp)).toEqual(
      expect.arrayContaining([
        'compose',
        '-p',
        'rakit',
        '--env-file',
        `${s.etc}/generated/compose.env`,
        '-f',
        `${s.root}/current/compose.yaml`,
        'up',
        '-d',
      ]),
    );
    expect(readlinkSync(join(s.root, 'current'))).toBe(join(s.root, 'releases', '0.1.0'));
    expect(existsSync(join(s.root, 'releases', '0.1.0', 'images', 'host.tar'))).toBe(true);
    expect(statSync(join(s.root, 'releases', '0.1.0', 'images')).mode & 0o005).toBe(0o005);
    expect(statSync(join(s.etc, 'egress.env')).mode & 0o777).toBe(0o644);
    expect(existsSync(join(s.etc, 'tls'))).toBe(true);
  });

  it('leaves no draft copy of rakit.env behind, on a first or a second install', () => {
    const s = site();
    const leftovers = () => readdirSync(s.etc).filter((f) => f.startsWith('.rakit.env.'));

    expect(s.run(['install']).status).toBe(0);
    expect(leftovers()).toEqual([]);
    expect(s.run(['install']).status).toBe(0);
    expect(leftovers()).toEqual([]);
    expect(statSync(s.etc).mode & 0o777).toBe(0o711);
    expect(statSync(join(s.etc, 'tls')).mode & 0o777).toBe(0o700);
  });

  it('refuses a company CA file that is not a certificate or holds a private key, and drops a stale ca.pem', () => {
    const s = site();
    const rakitEnv = readFileSync(join(s.etc, 'rakit.env'), 'utf8');
    const bad = join(s.d, 'bad.pem');

    writeFileSync(bad, 'not a cert');
    writeFileSync(join(s.etc, 'rakit.env'), `${rakitEnv}RAKIT_CA_FILE=${bad}\n`);
    expect(s.run(['install']).stderr).toContain('not a PEM certificate');

    writeFileSync(
      bad,
      `${readFileSync(s.env.ROOTCRT, 'utf8')}-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n`,
    );

    const r = s.run(['install']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('private key');
    expect(existsSync(join(s.etc, 'ca.pem'))).toBe(false);

    writeFileSync(join(s.etc, 'ca.pem'), 'stale');
    writeFileSync(join(s.etc, 'rakit.env'), rakitEnv);
    expect(s.run(['install']).status).toBe(0);
    expect(existsSync(join(s.etc, 'ca.pem'))).toBe(false);
  });

  it('refuses a real directory where current should be a symlink', () => {
    const s = site();
    mkdirSync(join(s.root, 'current'), { recursive: true });

    const r = s.run(['install']);

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('not a symlink');
  });

  it('runs the host setup with the images, mirror and company CA', () => {
    const s = site({
      cfg: `RAKIT_DOCKER_MIRROR=http://10.0.0.9:3128\nRAKIT_NUGET_SOURCE=https://nuget.corp.example/v3\nRAKIT_MAVEN_MIRROR=https://maven.corp.example\nRAKIT_CA_FILE=${'/placeholder'}\n`,
    });

    const corp = join(s.d, 'corp.pem');
    writeFileSync(corp, readFileSync(s.env.ROOTCRT));
    writeFileSync(
      join(s.etc, 'rakit.env'),
      readFileSync(join(s.etc, 'rakit.env'), 'utf8').replace('/placeholder', corp),
    );

    expect(s.run(['install']).status).toBe(0);

    const sandbox = envLog(s).find((l) => l.startsWith('setup-sandbox-host.sh|bolt-sandbox'))!;
    expect(fieldOf(sandbox, 'IMAGES')).toBe(join(s.root, 'releases', '0.1.0', 'images'));
    expect(fieldOf(sandbox, 'MIRROR')).toBe('http://10.0.0.9:3128');
    expect(fieldOf(sandbox, 'NUGET')).toBe('https://nuget.corp.example/v3');
    expect(fieldOf(sandbox, 'MAVEN')).toBe('https://maven.corp.example');
    expect(fieldOf(sandbox, 'CA')).toBe(join(s.etc, 'ca.pem'));
    expect(readFileSync(join(s.etc, 'ca.pem'), 'utf8')).toBe(readFileSync(corp, 'utf8'));
    expect(statSync(join(s.etc, 'ca.pem')).mode & 0o777).toBe(0o644);
  });

  it('stops before changing anything when preflight fails', () => {
    const s = site();
    const r = s.run(['install'], { env: { SS_OUT: 'LISTEN 0 4096 0.0.0.0:443 0.0.0.0:*\n' } });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL ports');
    expect(calls('docker').filter((a) => a[0] === 'load' || a.includes('up'))).toEqual([]);
    expect(callOrder().some((c) => BASE(c).includes('setup'))).toBe(false);
    expect(existsSync(join(s.root, 'current'))).toBe(false);
  });

  it('needs root and a rakit.env', () => {
    const notRoot = site().run(['install'], { env: { FAKE_UID: '1000' } });
    expect(notRoot.status).toBe(2);
    expect(notRoot.stderr).toContain('run as root');

    const noConfig = site({ withConfig: false }).run(['install']);
    expect(noConfig.status).toBe(2);
    expect(noConfig.stderr).toContain('run rakit init first');
    expect(callOrder().filter((c) => c[0] === 'docker')).toEqual([]);
  });

  it('kata isolation runs the kata setup with the packaged tarball, then bolt-deploy', () => {
    const s = site({ isolation: 'kata' });

    expect(s.run(['install']).status).toBe(0);

    const names = callOrder().map(BASE);
    const kata = envLog(s).find((l) => l.startsWith('setup-kata-host.sh'))!;
    expect(fieldOf(kata, 'KATA')).toMatch(/releases\/0\.1\.0\/kata\/kata-static-4\.4\.0-amd64\.tar\.zst$/);
    expect(callOrder().some((c) => BASE(c) === 'setup-sandbox-host.sh' && c[1] === 'bolt-sandbox')).toBe(false);
    expect(names.indexOf('setup-kata-host.sh')).toBeLessThan(names.indexOf('setup-sandbox-host.sh'));

    // kata writes no bolt-sandbox.env and render must not need it
    expect(existsSync(join(s.etc, 'generated', 'compose.env'))).toBe(true);
    expect(readFileSync(join(s.etc, 'generated', 'compose.env'), 'utf8')).toContain('RUNTIME_DOCKER_GID=990\n');
  });

  it('a second install keeps the secrets and the exported root certificate', () => {
    const s = site();
    expect(s.run(['install']).status).toBe(0);

    const before = readFileSync(join(s.etc, 'rakit.env'), 'utf8');
    const crt = readFileSync(join(s.etc, 'generated', 'caddy-root.crt'), 'utf8');
    const execs = () => callOrder().filter((c) => c[0] === 'docker' && c.includes('exec')).length;
    expect(execs()).toBe(1);

    const again = s.run(['install'], { env: { CADDY_EXEC_FAIL: '1' } });

    expect(again.status).toBe(0);
    expect(readFileSync(join(s.etc, 'rakit.env'), 'utf8')).toBe(before);
    expect(readFileSync(join(s.etc, 'generated', 'caddy-root.crt'), 'utf8')).toBe(crt);
    expect(execs()).toBe(1);
    expect(lstatSync(join(s.root, 'current')).isSymbolicLink()).toBe(true);
    expect(
      callOrder()
        .filter((c) => BASE(c) === 'setup-sandbox-host.sh')
        .map((c) => c[1]),
    ).toEqual(['bolt-sandbox', 'bolt-deploy', 'bolt-sandbox', 'bolt-deploy']);
  });

  it('with internal TLS and Dex it starts only Caddy, exports its root certificate (0644), then starts the rest', () => {
    const s = site();
    expect(s.run(['install']).status).toBe(0);

    const order = callOrder();
    const ups = order.map((c, i) => (isUp(c) ? i : -1)).filter((i) => i >= 0);
    const exec = order.findIndex((c) => c[0] === 'docker' && c.includes('exec'));
    const crt = join(s.etc, 'generated', 'caddy-root.crt');

    expect(ups).toHaveLength(2);
    expect(order[ups[0]].slice(-3)).toEqual(['up', '-d', 'caddy']);
    expect(order[ups[1]]).toContain('--remove-orphans');
    expect(ups[0]).toBeLessThan(exec);
    expect(exec).toBeLessThan(ups[1]);
    expect(order[exec].slice(-3)).toEqual(['caddy', 'cat', '/data/caddy/pki/authorities/local/root.crt']);
    expect(order[exec]).toContain('-T');
    expect(readFileSync(crt, 'utf8')).toContain('BEGIN CERTIFICATE');
    expect(statSync(crt).mode & 0o777).toBe(0o644);
  });

  it('does not touch Caddy first when no internal CA is needed', () => {
    const s = site({ cfg: 'RAKIT_TLS=acme\n' });
    expect(s.run(['install']).status).toBe(0);

    expect(
      calls('docker')
        .filter((a) => a.includes('up'))
        .map((a) => a.slice(-2)),
    ).toEqual([['-d', '--remove-orphans']]);
    expect(callOrder().some((c) => c.includes('exec'))).toBe(false);
  });

  it('fails clearly, and starts nothing else, when Caddy never creates its root certificate', () => {
    const s = site();
    const r = s.run(['install'], { env: { CADDY_EXEC_FAIL: '1' } });

    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Caddy did not create its root certificate/);
    expect(callOrder().filter(isUp)).toHaveLength(1);
    expect(existsSync(join(s.etc, 'generated', 'caddy-root.crt'))).toBe(false);
  });

  it('refuses an incomplete release', () => {
    const s = site();
    writeFileSync(join(s.rel, 'VERSION'), 'next\n');

    expect(s.run(['install']).status).toBe(2);
    expect(callOrder().filter((c) => c[0] === 'docker')).toEqual([]);
  });

  it.each(['images/host.tar', 'images/sandbox.tar', 'images/deploy.tar'])('refuses a release without %s', (f) => {
    const s = site();
    rmSync(join(s.rel, f));

    const r = s.run(['install']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`release is incomplete: no ${f}`);
    expect(callOrder().filter((c) => c[0] === 'docker')).toEqual([]);
  });
});
