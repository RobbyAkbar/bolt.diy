import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { callOrder, calls, runRakit } from './helpers';
import { ALL_PASS as PASS, LOGGED_TAR, backupFile, installed, keyFile, listOut, outDir, packageOf } from './ops';

const joined = () => callOrder().map((c) => c.join(' '));
const at = (pred: (c: string) => boolean) => joined().findIndex(pred);
const FAIL_ON_LOAD = 'if [ "$1" = load ]; then exit 1; fi\nexit 0';

function setup() {
  const s = installed();
  const env = { RAKIT_BACKUP_DIR: outDir(s) };

  return { s, env, current: () => readlinkSync(join(s.root, 'current')) };
}

const ALL_PASS = { ...PASS, ...LOGGED_TAR };

describe('rakit upgrade', () => {
  it('refuses a tampered or older or equal package and changes nothing', () => {
    const { s, env, current } = setup();
    const before = current();

    for (const pkg of [packageOf(s, '0.2.0', true), packageOf(s, '0.0.9'), packageOf(s, '0.1.0')]) {
      const r = s.run(['upgrade', pkg], { env, fakes: ALL_PASS });

      expect(r.status).not.toBe(0);
      expect(current()).toBe(before);
    }

    expect(existsSync(join(s.root, 'releases', '0.2.0'))).toBe(false);
    expect(listOut(s, /^rakit-backup/)).toEqual([]);
    expect(calls('docker').some((c) => c[0] === 'load')).toBe(false);
  });

  it('refuses to run from a release that is not the installed one', () => {
    const { s, env } = setup();
    const other = join(s.d, 'other');

    execFileSync('cp', ['-R', s.rel, other]);

    const r = runRakit(['upgrade', packageOf(s, '0.2.0')], {
      env: { ...s.env, ...env },
      fakes: { ...s.fakes, ...ALL_PASS },
      release: other,
    });

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('installed release');
  });

  it('says why: checksum and version messages', () => {
    const { s, env } = setup();

    expect(s.run(['upgrade', packageOf(s, '0.2.0', true)], { env, fakes: ALL_PASS }).stderr).toMatch(/checksum/i);
    expect(s.run(['upgrade', packageOf(s, '0.1.0')], { env, fakes: ALL_PASS }).stderr).toContain(
      'is not newer than the installed 0.1.0',
    );
    expect(s.run(['upgrade', packageOf(s, '0.0.9')], { env, fakes: ALL_PASS }).stderr).toContain('is not newer');
    expect(s.run(['upgrade', packageOf(s, '0.10.0')], { env, fakes: ALL_PASS }).stderr).not.toContain('is not newer');
  });

  it('backs up first and keeps current when loading the images fails', () => {
    const { s, env, current } = setup();
    const before = current();
    const r = s.run(['upgrade', packageOf(s, '0.2.0')], { env, fakes: { ...ALL_PASS, docker: FAIL_ON_LOAD } });

    expect(r.status).toBe(1);
    expect(existsSync(backupFile(s))).toBe(true);
    expect(existsSync(keyFile(s))).toBe(true);
    expect(current()).toBe(before);
    expect(existsSync(join(s.root, 'releases', '0.2.0'))).toBe(false);
  });

  it('stops without changes when the backup fails', () => {
    const { s, env, current } = setup();
    const before = current();
    const r = s.run(['upgrade', packageOf(s, '0.2.0')], { env, fakes: { ...ALL_PASS, tar: 'exit 2' } });

    expect(r.status).toBe(1);
    expect(current()).toBe(before);
    expect(existsSync(join(s.root, 'releases', '0.2.0'))).toBe(false);
    expect(calls('docker').some((c) => c[0] === 'load')).toBe(false);
  });

  it('upgrades in order, keeps the secrets and the Caddy root certificate, and runs install --from-upgrade and verify', () => {
    const { s, env, current } = setup();
    const rakitEnv = readFileSync(join(s.etc, 'rakit.env'), 'utf8');
    const crt = join(s.etc, 'generated', 'caddy-root.crt');
    const crtText = readFileSync(s.env.ROOTCRT, 'utf8');

    // a valid root certificate from an earlier install is kept, never fetched again
    writeFileSync(crt, crtText);

    const r = s.run(['upgrade', packageOf(s, '0.2.0')], { env, fakes: ALL_PASS });

    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Upgraded 0\.1\.0 to 0\.2\.0\n$/);
    expect(current()).toBe(join(s.root, 'releases', '0.2.0'));
    expect(existsSync(join(s.root, 'releases', '0.1.0'))).toBe(true);
    expect(readFileSync(join(s.etc, 'rakit.env'), 'utf8')).toBe(rakitEnv);
    expect(readFileSync(crt, 'utf8')).toBe(crtText);

    // exactly one read of the root: verify's, for curl's CA bundle; install did not fetch it again
    expect(joined().filter((c) => c.includes('compose') && c.includes(' exec'))).toHaveLength(1);
    expect(joined().some((c) => c.startsWith('docker version'))).toBe(false);

    const loads = joined().filter((c) => c.startsWith('docker load') || c.includes(' docker load'));
    expect(loads.length).toBeGreaterThanOrEqual(3);

    const tar = at((c) => c.startsWith('tar') && c.includes('rakit-backup'));
    const firstLoad = at((c) => c.includes('docker load') || c.startsWith('docker load'));
    const setupAt = at((c) => c.endsWith('setup-sandbox-host.sh bolt-sandbox'));
    const verifyAt = at((c) => c.endsWith('verify-sandbox-host.sh bolt-sandbox'));

    expect(tar).toBeGreaterThanOrEqual(0);
    expect(tar).toBeLessThan(firstLoad);
    expect(firstLoad).toBeLessThan(setupAt);
    expect(setupAt).toBeLessThan(verifyAt);
  });

  it('prints the way back when the install step fails after current moved', () => {
    const { s, env, current } = setup();

    const r = s.run(['upgrade', packageOf(s, '0.2.0')], {
      env: { ...env, FAIL_SCRIPT: 'setup-sandbox-host.sh' },
      fakes: ALL_PASS,
    });

    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      `Upgrade failed at install. To go back: ${s.root}/releases/0.1.0/rakit restore ${backupFile(s)} --master-key ${keyFile(s)}`,
    );
    expect(current()).toBe(join(s.root, 'releases', '0.2.0'));
    expect(r.stderr).not.toContain('nothing needs doing');
  });

  it('reports a failing verify the same way', () => {
    const { s, env } = setup();

    const r = s.run(['upgrade', packageOf(s, '0.2.0')], {
      env: { ...env, FAIL_SCRIPT: 'verify-sandbox-host.sh' },
      fakes: ALL_PASS,
    });

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Upgrade failed at verify. To go back:');

    // the new version is installed and may work: the restore is only for a broken system
    expect(r.stderr).toContain('If RakIT works anyway, nothing needs doing; restore only a broken system.');
  });
});

describe('rakit install --from-upgrade', () => {
  it('skips preflight and the release copy', () => {
    const s = installed();
    const r = s.run(['install', '--from-upgrade'], { env: { RAKIT_UNAME_R: '4.0.0' }, fakes: ALL_PASS });

    expect(r.stderr).not.toContain('FAIL');
    expect(r.status).toBe(0);
    expect(joined().some((c) => c.startsWith('docker version'))).toBe(false);
    expect(readlinkSync(join(s.root, 'current'))).toBe(join(s.root, 'releases', '0.1.0'));

    // the release copy was skipped: releases/0.1.0 is still the fixture's symlink, not a fresh copy
    expect(lstatSync(join(s.root, 'releases', '0.1.0')).isSymbolicLink()).toBe(true);
  });

  it('does not skip the release copy without the flag', () => {
    const s = installed();

    s.run(['install'], { fakes: ALL_PASS });
    expect(lstatSync(join(s.root, 'releases', '0.1.0')).isSymbolicLink()).toBe(false);
  });
});
