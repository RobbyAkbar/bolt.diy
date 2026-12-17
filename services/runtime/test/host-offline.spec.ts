import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HOST = fileURLToPath(new URL('../host', import.meta.url));
const KATA_SETUP = join(HOST, 'kata/setup-kata-host.sh');
const SANDBOX_SETUP = join(HOST, 'setup-sandbox-host.sh');

// Fake dpkg/apt-get/docker log their argv; a fake HOST_DIR holds a build-site-image.sh that logs its args.
function setup(installed = '') {
  const root = mkdtempSync(join(tmpdir(), 'host-offline-'));
  const bin = join(root, 'bin');
  const hostDir = join(root, 'host');
  const pkg = join(root, 'pkg');
  mkdirSync(bin);
  mkdirSync(hostDir);

  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };

  const log = (n: string) => join(root, `${n}.log`);
  const logger = (n: string) => `echo "$@" >> "${log(n)}"`;

  fake('dpkg', `case ",${installed}," in *",$2,"*) exit 0;; esac; exit 1`);
  fake('apt-get', logger('apt-get'));

  // DOCKER_IMAGE_MISSING makes `image inspect` fail; DOCKER_PULL_FAIL makes `pull` fail.
  fake(
    'docker',
    `${logger('docker')}; case "$1" in image) [ -z "$DOCKER_IMAGE_MISSING" ] ;; pull) [ -z "$DOCKER_PULL_FAIL" ] ;; esac`,
  );
  writeFileSync(join(hostDir, 'verify-sandbox-host.sh'), readFileSync(join(HOST, 'verify-sandbox-host.sh')));
  writeFileSync(join(hostDir, 'build-site-image.sh'), `#!/bin/sh\n${logger('site')}\n`);

  const fn = (cmd: string, env: Record<string, string> = {}) =>
    spawnSync('sh', ['-c', `HOST_DIR="${hostDir}"; . "${HOST}/lib-offline.sh"; ${cmd}`], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, ...env },
    });
  const calls = (n: string) =>
    existsSync(log(n))
      ? readFileSync(log(n), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => l.split(' '))
      : [];
  const pkgDir = (files: Record<string, string>) => {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(join(pkg, f, '..'), { recursive: true });
      writeFileSync(join(pkg, f), c);
    }
  };

  return { fn, calls, pkgDir, pkg };
}

describe('lib-offline.sh', () => {
  it('installs nothing when every package is present', () => {
    const { fn, calls } = setup('uidmap,slirp4netns,dbus-user-session');
    expect(fn('need_pkgs uidmap slirp4netns dbus-user-session').status).toBe(0);
    expect(calls('apt-get')).toEqual([]);
  });

  it('installs only the missing packages', () => {
    const { fn, calls } = setup('uidmap');
    fn('need_pkgs uidmap slirp4netns');
    expect(calls('apt-get')).toEqual([['install', '-y', 'slirp4netns']]);
  });

  it('loads the packaged sandbox image instead of building it', () => {
    const { fn, calls, pkgDir, pkg } = setup();
    pkgDir({ VERSION: '0.1.0\n', 'images/sandbox.tar': '' });
    expect(fn(`sandbox_image unix:///x ${pkg}/images`).status).toBe(0);
    expect(calls('docker')).toEqual([['load', '-i', `${pkg}/images/sandbox.tar`]]);
    expect(calls('site')).toEqual([['bolt-sandbox:0.1.0', 'bolt-sandbox:site']]);
  });

  it('builds the image when there is no package directory', () => {
    const { fn, calls } = setup();
    fn('sandbox_image unix:///x ""');
    expect(calls('docker')[0].slice(0, 3)).toEqual(['build', '-q', '-t']);
    expect(calls('docker')[0]).toContain('bolt-sandbox:latest');
    expect(calls('site')).toEqual([['bolt-sandbox:latest', 'bolt-sandbox:site']]);
  });

  it('fails fast when the images dir is not a directory', () => {
    const { fn, calls } = setup();
    const r = fn('sandbox_image unix:///x /nonexistent/images');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('RAKIT_IMAGES_DIR is not a directory: /nonexistent/images');
    expect(calls('docker')).toEqual([]);
    expect(calls('site')).toEqual([]);
  });

  const PROBE = /^PROBE_IMAGE=(.+)$/m.exec(readFileSync(join(HOST, 'verify-sandbox-host.sh'), 'utf8'))?.[1];

  it('online: pulls the verify probe image when the daemon lacks it', () => {
    const { fn, calls } = setup();
    expect(PROBE).toBeTruthy();
    expect(fn('probe_image unix:///x', { DOCKER_IMAGE_MISSING: '1' }).status).toBe(0);
    expect(calls('docker')).toEqual([
      ['image', 'inspect', PROBE],
      ['pull', '-q', PROBE],
    ]);
  });

  it('online: no pull when the probe image is already there', () => {
    const { fn, calls } = setup();
    expect(fn('probe_image unix:///x').status).toBe(0);
    expect(calls('docker')).toEqual([['image', 'inspect', PROBE]]);
  });

  it('a failed pull warns and does not fail the setup (verify reports it)', () => {
    const { fn } = setup();
    const r = fn('probe_image unix:///x', { DOCKER_IMAGE_MISSING: '1', DOCKER_PULL_FAIL: '1' });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(`WARN: could not pull ${PROBE}`);
  });

  it('loads the deploy image only when packaged', () => {
    const { fn, calls, pkgDir, pkg } = setup();
    fn('deploy_images unix:///x ""');
    expect(calls('docker')).toEqual([]);
    pkgDir({ 'images/deploy.tar': '' });
    fn(`deploy_images unix:///x ${pkg}/images`);
    expect(calls('docker')).toEqual([['load', '-i', `${pkg}/images/deploy.tar`]]);
  });

  it('adds a registry mirror only when configured', () => {
    const { fn } = setup();
    expect(JSON.parse(fn('rootless_daemon_json 10.201.0.0/16 ""').stdout)).toEqual({
      'default-address-pools': [{ base: '10.201.0.0/16', size: 24 }],
    });
    expect(
      JSON.parse(fn('rootless_daemon_json 10.201.0.0/16 https://registry.corp.example').stdout)['registry-mirrors'],
    ).toEqual(['https://registry.corp.example']);
  });

  it('keeps the daemon.json text of today when no mirror is set', () => {
    const { fn } = setup();
    expect(fn('rootless_daemon_json 10.200.0.0/16 ""').stdout).toBe(
      '{ "default-address-pools": [{ "base": "10.200.0.0/16", "size": 24 }] }',
    );
  });
});

describe('setup scripts', () => {
  it('setup-kata-host.sh uses KATA_TARBALL instead of downloading', () => {
    expect(readFileSync(KATA_SETUP, 'utf8')).toMatch(/KATA_TARBALL/);
  });

  it('kata builds the site layer only when the base image reached the VM daemon', () => {
    const src = readFileSync(KATA_SETUP, 'utf8');
    const block = src.slice(src.indexOf('if [ -S "$SRC_SOCK" ]'), src.indexOf('Kata sandbox daemon ready'));
    const inner = block.slice(0, block.indexOf('\n  fi'));
    expect(inner).toContain('site_image');
    expect(block.slice(inner.length)).not.toContain('site_image');
  });

  it('sandbox and deploy setup pull the verify probe image only when no package directory is given', () => {
    expect(readFileSync(SANDBOX_SETUP, 'utf8')).toContain(
      '[ -n "${RAKIT_IMAGES_DIR:-}" ] || probe_image "$DOCKER_SOCK_URL"',
    );
  });

  it('both scripts source the library and no longer call apt-get directly', () => {
    for (const f of [KATA_SETUP, SANDBOX_SETUP]) {
      expect(readFileSync(f, 'utf8')).toContain('lib-offline.sh');
    }
    expect(readFileSync(SANDBOX_SETUP, 'utf8')).not.toMatch(/^apt-get/m);
  });
});
