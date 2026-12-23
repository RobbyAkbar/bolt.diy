import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeCert, site } from './fixture';

const NAMES = ['rakit.example.com', '*.rakit.example.com', '*.apps.rakit.example.com'];

function lines(stdout: string): string[] {
  return stdout.split('\n').filter(Boolean);
}

describe('rakit preflight', () => {
  it('prints one PASS line per check, in order, for a good runc server', () => {
    const r = site().run(['preflight']);

    expect(r.status).toBe(0);
    expect(lines(r.stdout)).toEqual(
      ['config', 'os', 'kernel', 'cgroup v2', 'docker', 'rootless', 'packages', 'ports', 'dns', 'disk'].map(
        (c) => `PASS ${c}`,
      ),
    );
  });

  it('checks /dev/kvm and the kata packages only for kata', () => {
    const s = site({ isolation: 'kata' });
    const r = s.run(['preflight']);

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('PASS kvm');
    expect(s.run(['preflight'], { env: { MISSING_PKG: 'zstd' } }).stdout).toContain(
      'FAIL packages: not installed: zstd',
    );
  });

  it('config problems stop it with the config line', () => {
    const r = site({ withConfig: false }).run(['preflight']);

    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL config: no .*rakit\.env \(run rakit init first\)$/m);
  });

  it.each<[string, string, (s: ReturnType<typeof site>) => Record<string, string>]>([
    ['kvm', 'kata', (s) => ({ RAKIT_DEV_KVM: join(s.d, 'nonexistent') })],
    ['cgroup v2', 'runc', (s) => ({ RAKIT_CGROUP_DIR: join(s.d) })],
    [
      'os',
      'runc',
      (s) => {
        writeFileSync(join(s.d, 'centos'), 'ID="centos"\nVERSION_ID="9"\n');

        return { RAKIT_OS_RELEASE: join(s.d, 'centos') };
      },
    ],
    ['kernel', 'runc', () => ({ RAKIT_UNAME_R: '5.4.0-150-generic' })],
    ['docker', 'runc', () => ({ DOCKER_VERSION: '20.10.7' })],
    ['docker', 'runc', () => ({ COMPOSE_VERSION: '2.29.9' })],
    ['packages', 'runc', () => ({ MISSING_PKG: 'nftables' })],
    ['ports', 'runc', () => ({ SS_OUT: 'LISTEN 0 4096 0.0.0.0:443 0.0.0.0:*\n' })],
    ['dns', 'runc', () => ({ DNS_FAIL: 'preflight-' })],
    ['disk', 'runc', () => ({ DF_KB: '1000' })],
  ])('fails %s (%s)', (check, isolation, mk) => {
    const s = site({ isolation });
    const r = s.run(['preflight'], { env: mk(s) });

    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(new RegExp(`^FAIL ${check}`, 'm'));
  });

  it('only warns about disk space once RakIT is installed (its own images and data use the space)', () => {
    const r = site({ installed: true }).run(['preflight'], { env: { DF_KB: '1000' } });

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^WARN disk: less than 50 GB free on: \/var\/lib\/docker \/home/m);
    expect(r.stdout).not.toMatch(/^FAIL/m);
  });

  // The check needs the system PATH for its own tools, so it cannot be hidden on a host that has the real one there.
  const hostHasRootless = ['/usr/bin', '/bin'].some((dir) => existsSync(`${dir}/dockerd-rootless-setuptool.sh`));

  it.skipIf(hostHasRootless)('fails rootless when dockerd-rootless-setuptool.sh is not on PATH', () => {
    // a PATH without the fakes: nothing named dockerd-rootless-setuptool.sh is found
    const r = site().run(['preflight'], {
      fakes: { 'dockerd-rootless-setuptool.sh': 'exit 0' },
      env: { PATH: '/usr/bin:/bin' },
    });

    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL rootless/m);
  });

  it('does not count its own Caddy as a busy port', () => {
    const r = site().run(['preflight'], {
      env: { SS_OUT: 'LISTEN 0 4096 *:80 *:*\nLISTEN 0 4096 *:443 *:*\n', CADDY_RUNNING: 'true' },
    });

    expect(r.stdout).toContain('PASS ports');
  });

  describe('provided TLS', () => {
    const provided = (names: string[], keyNames = names) => {
      const s = site({ cfg: 'RAKIT_TLS=provided\n' });
      const tls = join(s.d, 'tls');
      mkdirSync(tls);

      const c = makeCert(tls, names);
      const other = makeCert(tls, keyNames, 'other');
      const key = keyNames === names ? c.key : other.key;
      writeFileSync(
        join(s.etc, 'rakit.env'),
        `${readFileSync(join(s.etc, 'rakit.env'), 'utf8')}RAKIT_TLS_CERT=${c.cert}\nRAKIT_TLS_KEY=${key}\n`,
      );

      return s;
    };

    it('passes with all three names and a matching key', () => {
      expect(provided(NAMES).run(['preflight']).stdout).toContain('PASS tls');
    });

    it('fails without the apps wildcard', () => {
      const r = provided(NAMES.slice(0, 2)).run(['preflight']);

      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/^FAIL tls: .*\*\.apps\.rakit\.example\.com/m);
    });

    it('fails when the key belongs to another certificate', () => {
      expect(provided(NAMES, ['x.example.com']).run(['preflight']).stdout).toMatch(
        /^FAIL tls: the key does not match/m,
      );
    });
  });

  it('fails os when os-release is missing', () => {
    const s = site();
    rmSync(join(s.d, 'os-release'));

    expect(s.run(['preflight']).stdout).toMatch(/^FAIL os/m);
  });
});
