import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { callOrder, valueOf } from './helpers';
import {
  ALL_PASS,
  backupFile,
  files,
  installed,
  KEY,
  keyFile,
  listOut,
  makeBackup,
  mode,
  outDir,
  put,
  readTarFile,
  stateDir,
  untar,
  withVersion,
} from './ops';

let base = 0;

const joined = () =>
  callOrder()
    .map((c) => c.join(' '))
    .slice(base);

const mark = () => {
  base = callOrder().length;
};

const at = (pred: (c: string) => boolean) => joined().findIndex(pred);

describe('rakit backup', () => {
  beforeEach(() => {
    base = 0;
  });

  it('restarts the stack even when tar fails, says so, and leaves no archive', () => {
    const s = installed();
    const r = s.run(['backup', '--out', outDir(s)], { fakes: { ...ALL_PASS, tar: 'exit 2' } });

    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/backup failed/i);

    const stop = at((c) => c.includes('compose') && c.includes(' stop'));
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(stop).toBeLessThan(at((c) => c.startsWith('tar')));
    expect(at((c) => c.includes('compose') && c.includes(' start'))).toBeGreaterThan(at((c) => c.startsWith('tar')));
    expect(joined().filter((c) => c.includes('start docker')).length).toBe(2);
    expect(joined().filter((c) => c.includes('stop docker')).length).toBe(2);
    expect(listOut(s, /rakit-(backup|masterkey)/)).toEqual([]);
  });

  it('refuses to start when the destination is too small, before stopping anything', () => {
    const s = installed();
    const r = s.run(['backup', '--out', outDir(s)], { fakes: ALL_PASS, env: { DF_KB: '1' } });

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not enough space/i);
    expect(joined().some((c) => c.includes('stop'))).toBe(false);
  });

  it('keeps the master key out of the archive and writes it 0600 beside it', () => {
    const s = installed();
    const { archive, key } = makeBackup(s);
    const env = readTarFile(archive, 'etc/rakit.env');

    expect(valueOf(env, 'SECRETS_ENCRYPTION_KEY')).toBe('');
    expect(env).toContain('RAKIT_DOMAIN=rakit.example.com');
    expect(env).toContain('RUNTIME_PROXY_SECRET=');
    expect(readFileSync(key, 'utf8').trim()).toBe(`SECRETS_ENCRYPTION_KEY=${KEY}`);
    expect(mode(key)).toBe(0o600);
    expect(mode(archive)).toBe(0o600);
    expect(archive).toMatch(/rakit-backup-0\.1\.0-\d{8}T\d{6}Z\.tar\.gz$/);
    expect(key.replace('masterkey', 'backup').replace(/\.txt$/, '.tar.gz')).toBe(archive);
  });

  it('archives the manifest, etc and every volume directory', () => {
    const s = installed();
    const { archive } = makeBackup(s);
    const dir = untar(archive);
    const all = files(dir);

    expect(readFileSync(join(dir, 'MANIFEST'), 'utf8')).toMatch(
      /^version=0\.1\.0\ncreated=\d{8}T\d{6}Z\nisolation=runc\ndomain=rakit\.example\.com\n$/,
    );
    expect(all).toEqual(
      expect.arrayContaining([
        'etc/rakit.env',
        'etc/tls/cert.pem',
        'etc/ca.pem',
        'volumes/compose/bolt-usage-d1/db.sqlite',
        'volumes/compose/bolt-history-r2/obj',
        'volumes/compose/dex-data/dex.db',
        'volumes/compose/caddy-data/caddy/pki/root.key',
        'volumes/sandbox/vol1/_data/f',
        'volumes/deploy/vol2/_data/f',
      ]),
    );
  });

  it('prints both paths and the key warning, never the key', () => {
    const s = installed();
    const r = s.run(['backup', '--out', outDir(s)], { fakes: ALL_PASS });

    expect(r.status).toBe(0);
    expect(r.stdout).toContain(backupFile(s));
    expect(r.stdout).toContain(keyFile(s));
    expect(r.stdout).toContain('Keep the master key file apart from the backup');
    expect(r.stdout + r.stderr).not.toContain(KEY);
  });

  it('stops the rootless daemons through sudo and the Kata daemon through systemctl', () => {
    const runc = installed();
    runc.run(['backup', '--out', outDir(runc)], { fakes: ALL_PASS });
    expect(
      joined().some((c) => /^sudo -u bolt-sandbox env XDG_RUNTIME_DIR=\S+ systemctl --user stop docker$/.test(c)),
    ).toBe(true);
    expect(joined().some((c) => c.startsWith('sudo -u bolt-deploy') && c.endsWith('start docker'))).toBe(true);

    const kata = installed({ isolation: 'kata' });
    kata.run(['backup', '--out', outDir(kata)], { fakes: ALL_PASS });
    expect(joined()).toContain('systemctl stop bolt-vm-docker');
    expect(joined()).toContain('systemctl start bolt-vm-docker');
    expect(joined().some((c) => c.startsWith('sudo -u bolt-sandbox'))).toBe(false);
  });

  it('needs root and a destination it can create', () => {
    const s = installed();

    expect(s.run(['backup', '--out', outDir(s)], { fakes: ALL_PASS, env: { FAKE_UID: '1000' } }).status).toBe(2);
    expect(s.run(['backup', '--bogus'], { fakes: ALL_PASS }).status).toBe(2);
  });

  it('a version-mismatching copy of the archive helper really changes the manifest', () => {
    const s = installed();
    const v = withVersion(makeBackup(s).archive, '0.0.9');

    expect(readTarFile(v, 'MANIFEST')).toContain('version=0.0.9');
  });
});

describe('rakit restore', () => {
  beforeEach(() => {
    base = 0;
  });

  it('refuses another version and a missing key decision', () => {
    const s = installed();
    const { archive, key } = makeBackup(s);
    const old = withVersion(archive, '0.0.9');
    const r = s.run(['restore', old, '--master-key', key], { fakes: ALL_PASS });

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('backup is 0.0.9, this release is 0.1.0: run the restore from the 0.0.9 release');
    expect(s.run(['restore', archive], { fakes: ALL_PASS }).status).toBe(2);
    expect(s.run(['restore', archive, '--master-key', key, '--without-master-key'], { fakes: ALL_PASS }).status).toBe(
      2,
    );
  });

  it('puts the data and the master key back and starts the stack', () => {
    const s = installed();
    const { archive, key } = makeBackup(s);
    const v = join(stateDir(s), 'volumes');

    put(join(v, 'compose', 'bolt-usage-d1', 'db.sqlite'), 'damaged');
    put(join(v, 'compose', 'bolt-usage-d1', 'stray'), 'must disappear');
    put(join(v, 'sandbox', 'vol1', '_data', 'f'), 'damaged');
    writeFileSync(join(s.etc, 'rakit.env'), readFileSync(join(s.etc, 'rakit.env'), 'utf8').replace(KEY, ''));

    const r = s.run(['restore', archive, '--master-key', key], { fakes: ALL_PASS });

    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Restored\. Next: rakit verify\n$/);
    expect(readFileSync(join(v, 'compose', 'bolt-usage-d1', 'db.sqlite'), 'utf8')).toBe('usage-data');
    expect(existsSync(join(v, 'compose', 'bolt-usage-d1', 'stray'))).toBe(false);
    expect(readFileSync(join(v, 'sandbox', 'vol1', '_data', 'f'), 'utf8')).toBe('sandbox-data');
    expect(valueOf(readFileSync(join(s.etc, 'rakit.env'), 'utf8'), 'SECRETS_ENCRYPTION_KEY')).toBe(KEY);
    expect(mode(join(s.etc, 'rakit.env'))).toBe(0o600);
    expect(existsSync(join(s.etc, 'generated', 'Caddyfile'))).toBe(true);
    expect(readFileSync(join(s.root, 'current', 'VERSION'), 'utf8').trim()).toBe('0.1.0');
    expect(readdirSync(s.etc).filter((f) => f.startsWith('.rakit.env'))).toEqual([]);
    expect(r.stdout + r.stderr).not.toContain(KEY);

    const order = joined();
    expect(at((c) => c.includes('compose') && c.includes(' stop'))).toBeLessThan(
      at((c) => c.includes('compose') && c.includes(' up')),
    );
    expect(order.some((c) => c.includes('start docker'))).toBe(true);
  });

  it('without the master key: a new key is made and the user is told the stored API keys are lost', () => {
    const s = installed();
    const { archive } = makeBackup(s);
    const r = s.run(['restore', archive, '--without-master-key'], { fakes: ALL_PASS });

    expect(r.status).toBe(0);
    expect(r.stderr).toContain('stored API keys are unreadable');

    const now = valueOf(readFileSync(join(s.etc, 'rakit.env'), 'utf8'), 'SECRETS_ENCRYPTION_KEY');
    expect(now).not.toBe('');
    expect(now).not.toBe(KEY);
  });

  it('refuses a damaged archive or key file and touches nothing', () => {
    const s = installed();
    const { archive, key } = makeBackup(s);
    const junk = join(s.d, 'junk.tar.gz');
    const badKey = join(s.d, 'bad.txt');
    const db = join(stateDir(s), 'volumes', 'compose', 'bolt-usage-d1', 'db.sqlite');

    writeFileSync(junk, 'not an archive');
    writeFileSync(badKey, 'SECRETS_ENCRYPTION_KEY=$(id)\n');
    writeFileSync(db, 'live');
    mark();

    expect(s.run(['restore', junk, '--master-key', key], { fakes: ALL_PASS }).status).not.toBe(0);
    expect(s.run(['restore', archive, '--master-key', badKey], { fakes: ALL_PASS }).status).not.toBe(0);
    expect(s.run(['restore', join(s.d, 'missing.tar.gz'), '--master-key', key], { fakes: ALL_PASS }).status).not.toBe(
      0,
    );
    expect(readFileSync(db, 'utf8')).toBe('live');
    expect(joined().some((c) => c.includes('stop'))).toBe(false);
  });

  it('fails loudly and leaves the stack stopped when it breaks half way', () => {
    const s = installed();
    const { archive, key } = makeBackup(s);
    mark();

    const r = s.run(['restore', archive, '--master-key', key], { fakes: { ...ALL_PASS, cp: 'exit 1' } });

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/restore did not complete/i);
    expect(joined().some((c) => c.includes('compose') && (c.includes(' up') || c.includes(' start')))).toBe(false);
    expect(joined().filter((c) => c.includes('start docker')).length).toBeGreaterThan(0);
  });
});
