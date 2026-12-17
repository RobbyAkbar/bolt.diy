import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Site, site } from './fixture';
import { SECRETS } from './helpers';

// Shared by backup/restore/upgrade/support specs: an installed fake server with data in the fake volume directories.

export const KEY = SECRETS.split('\n')
  .find((l) => l.startsWith('SECRETS_ENCRYPTION_KEY='))!
  .slice('SECRETS_ENCRYPTION_KEY='.length);

/** Fakes the daemon control commands; the real tar stays real. */
export const ALL_PASS = { sudo: 'exit 0', systemctl: 'exit 0' };

/** A tar that logs its call and then does the real work. */
export const LOGGED_TAR = { tar: '/usr/bin/tar "$@"' };

export const stateDir = (s: Site) => join(s.d, 'state');
export const outDir = (s: Site) => join(s.d, 'out');

export function put(file: string, text: string, mode?: number): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text, mode === undefined ? undefined : { mode });
}

/** An installed server with a little data in every volume directory, plus the files restore must bring back. */
export function installed(opts: Parameters<typeof site>[0] = {}): Site {
  const s = site({ installed: true, ...opts });
  const v = join(stateDir(s), 'volumes');

  put(join(v, 'compose', 'bolt-usage-d1', 'db.sqlite'), 'usage-data');
  put(join(v, 'compose', 'bolt-history-r2', 'obj'), 'history-data');
  put(join(v, 'compose', 'dex-data', 'dex.db'), 'dex-data');
  put(join(v, 'compose', 'caddy-data', 'caddy', 'pki', 'root.key'), 'caddy-data');
  put(join(v, 'sandbox', 'vol1', '_data', 'f'), 'sandbox-data');
  put(join(v, 'deploy', 'vol2', '_data', 'f'), 'deploy-data');
  put(join(s.etc, 'tls', 'cert.pem'), 'tls-cert', 0o600);
  put(join(s.etc, 'ca.pem'), 'company-ca');
  put(join(s.etc, 'egress.env'), 'RAKIT_EGRESS_INTERNET=on\n');
  mkdirSync(join(outDir(s)), { recursive: true });

  return s;
}

export function untar(file: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'rakit-untar-'));

  execFileSync('tar', ['-xzf', file, '-C', dir]);

  return dir;
}

export function readTarFile(file: string, member: string): string {
  return execFileSync('tar', ['-xzOf', file, member], { encoding: 'utf8' });
}

export function files(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
  );
}

export const listOut = (s: Site, re: RegExp) =>
  existsSync(outDir(s)) ? readdirSync(outDir(s)).filter((f) => re.test(f)) : [];
export const backupFile = (s: Site) => join(outDir(s), listOut(s, /^rakit-backup-.*\.tar\.gz$/)[0] ?? 'none');
export const keyFile = (s: Site) => join(outDir(s), listOut(s, /^rakit-masterkey-.*\.txt$/)[0] ?? 'none');
export const mode = (f: string) => statSync(f).mode & 0o777;

/** Runs a real backup and returns the archive path and the key file. */
export function makeBackup(s: Site): { archive: string; key: string } {
  const r = s.run(['backup', '--out', outDir(s)], { fakes: ALL_PASS });

  if (r.status !== 0) {
    throw new Error(`backup failed: ${r.stderr}`);
  }

  return { archive: backupFile(s), key: keyFile(s) };
}

/** The same archive with another MANIFEST version. */
export function withVersion(archive: string, version: string): string {
  const dir = untar(archive);
  const m = readFileSync(join(dir, 'MANIFEST'), 'utf8').replace(/^version=.*$/m, `version=${version}`);
  const out = `${archive}.v${version}.tar.gz`;

  writeFileSync(join(dir, 'MANIFEST'), m);
  execFileSync('tar', ['-czf', out, '-C', dir, 'MANIFEST', 'etc', 'volumes']);
  rmSync(dir, { recursive: true });

  return out;
}

/** A release package rakit-<version>.tar.gz built from the fixture's release, with SHA256SUMS. `tamper` changes a file after summing. */
export function packageOf(s: Site, version: string, tamper = false): string {
  const work = mkdtempSync(join(tmpdir(), 'rakit-pkg-'));
  const dir = join(work, `rakit-${version}`);

  cpSync(s.rel, dir, { recursive: true });
  writeFileSync(join(dir, 'VERSION'), `${version}\n`);
  execFileSync('bash', ['-c', 'find . -type f ! -name SHA256SUMS | sort | xargs shasum -a 256 > SHA256SUMS'], {
    cwd: dir,
  });

  if (tamper) {
    writeFileSync(join(dir, 'images', 'host.tar'), 'tampered');
  }

  const pkg = join(work, `rakit-${version}.tar.gz`);

  execFileSync('tar', ['-czf', pkg, '-C', work, `rakit-${version}`]);

  return pkg;
}
