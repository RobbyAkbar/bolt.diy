import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { calls, RAKIT_DIR, runScript, tmpDir, tmpEtc } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const SCRIPT = join(RAKIT_DIR, 'build-package.sh');
const KATA = 'fake kata tarball';
const KATA_SHA = createHash('sha256').update(KATA).digest('hex');

const FAKES = {
  git: 'exit 0',

  // `save -o FILE img...` writes a small file; `build ... -` keeps the Dockerfile it was fed; `run` is check-image's probe.
  docker: `case "$1" in
  save) printf 'tar of %s\\n' "\${*:4}" > "$3" ;;
  build) case " $* " in *" - "*) cat > "$CALLS.edge" ;; esac ;;
  run) exit \${CHECK_RC:-0} ;;
esac`,
  curl: `while [ $# -gt 0 ]; do [ "$1" = -o ] && printf '%s' '${KATA}' > "$2"; shift; done`,
};

type Built = { status: number; stderr: string; out: string };

function build(
  version: string,
  args: string[] = [],
  over: Record<string, string> = {},
  env: Record<string, string> = {},
): Built {
  tmpEtc();

  const out = mkdtempSync(join(tmpdir(), 'rakit-out-'));

  const r = runScript(SCRIPT, [version, '--out', out, ...args], {
    fakes: { ...FAKES, ...over },
    env: { RAKIT_BUILD_KATA_SHA256: KATA_SHA, ...env },
  });

  return { status: r.status, stderr: r.stderr, out };
}

const pkg = (b: Built, v: string) => join(b.out, `rakit-${v}.tar.gz`);
const tarList = (f: string) => execFileSync('tar', ['-tzf', f], { encoding: 'utf8' }).split('\n').filter(Boolean);
const tarRead = (f: string, m: string) => execFileSync('tar', ['-xzOf', f, m], { encoding: 'utf8' });

function saved(tar: string): string[] {
  const c = calls('docker').find((a) => a[0] === 'save' && a[2].endsWith(`/${tar}`));

  return c ? c.slice(3) : [];
}

describe('build-package.sh', () => {
  it('lays out the package and checksums every file', () => {
    const b = build('0.1.0', ['--toolchains', 'node,python']);
    expect(b.stderr).toBe('');
    expect(b.status).toBe(0);

    const files = tarList(pkg(b, '0.1.0'));

    for (const f of [
      'rakit',
      'lib/install.sh',
      'compose.yaml',
      'rakit.env.example',
      'VERSION',
      'TOOLCHAINS',
      'templates/Caddyfile',
      'templates/dex.yaml',
      'images/host.tar',
      'images/sandbox.tar',
      'images/deploy.tar',
      'kata/kata-static-4.4.0-amd64.tar.zst',
      'host/egress-rules.sh',
      'host/lib-offline.sh',
      'host/check-image.sh',
      'host/check-caddy-routes.sh',
      'host/kata/setup-kata-host.sh',
      'SHA256SUMS',
    ]) {
      expect(files).toContain(`rakit-0.1.0/${f}`);
    }

    expect(files.every((f) => f.startsWith('rakit-0.1.0/'))).toBe(true);
    expect(tarRead(pkg(b, '0.1.0'), 'rakit-0.1.0/VERSION').trim()).toBe('0.1.0');
    expect(tarRead(pkg(b, '0.1.0'), 'rakit-0.1.0/TOOLCHAINS').trim()).toBe('node python');

    // SHA256SUMS lists every other file with the right hash.
    const sums = tarRead(pkg(b, '0.1.0'), 'rakit-0.1.0/SHA256SUMS').trim().split('\n');
    const listed = sums.map((l) => l.split('  ')[1]).sort();
    expect(listed).toEqual(
      files
        .map((f) => f.slice('rakit-0.1.0/'.length))
        .filter((f) => f !== 'SHA256SUMS')
        .sort(),
    );

    for (const l of sums) {
      const [h, f] = l.split('  ');
      const data = execFileSync('tar', ['-xzOf', pkg(b, '0.1.0'), `rakit-0.1.0/${f}`]);
      expect(createHash('sha256').update(data).digest('hex')).toBe(h);
    }
  });

  it('ships no secrets, dotenv files, dev docs or override files', () => {
    const files = tarList(pkg(build('0.1.0'), '0.1.0'));
    const bad = files.filter((f) => /\/\.env|node_modules|superpowers|docker-compose\.override|\.pem$|\.key$/.test(f));
    expect(bad).toEqual([]);
    expect(files).toContain('rakit-0.1.0/rakit.env.example');
  });

  it('saves every image the install needs into the right tar', () => {
    build('0.1.0');
    expect(saved('host.tar').sort()).toEqual(
      [
        'rakit/app:0.1.0',
        'rakit/runtime:0.1.0',
        'caddy:2.10.2-alpine',
        'quay.io/oauth2-proxy/oauth2-proxy:v7.12.0',
        'ghcr.io/dexidp/dex:v2.44.0',
      ].sort(),
    );
    expect(saved('sandbox.tar')).toEqual(['bolt-sandbox:0.1.0']);
    expect(saved('deploy.tar').sort()).toEqual(
      [
        'bolt-apps-edge:1',
        'postgres:16-alpine',
        'mariadb:11',
        'mcr.microsoft.com/mssql/server:2022-latest',
        'node:22-slim',
        'nginx:alpine',
        'python:3.12-slim',
      ].sort(),
    );
  });

  it('builds the sandbox with the toolchains and checks it before saving', () => {
    build('0.1.0', ['--toolchains', 'node,go']);

    const d = calls('docker');
    expect(d.find((a) => a[0] === 'build' && a.includes('bolt-sandbox:0.1.0'))).toEqual(
      expect.arrayContaining(['TOOLCHAINS=node go']),
    );
    expect(d.findIndex((a) => a[0] === 'run')).toBeGreaterThan(-1);
    expect(d.findIndex((a) => a[0] === 'run')).toBeLessThan(d.findIndex((a) => a[0] === 'save'));
  });

  it("builds the edge image from the runtime's own Dockerfile", () => {
    build('0.1.0');
    expect(readFileSync(join(tmpDir(), 'calls.edge'), 'utf8')).toBe('FROM alpine:3.20\nRUN apk add --no-cache socat\n');
  });

  it('produces byte-identical archives for identical inputs', () => {
    const sum = (v: Built) =>
      createHash('sha256')
        .update(readFileSync(pkg(v, '0.1.0')))
        .digest('hex');

    expect(sum(build('0.1.0'))).toBe(sum(build('0.1.0')));
  });

  it.each(['0.1', 'v0.1.0', '0.1.0-rc1'])('refuses version %s', (v) => {
    expect(build(v).status).toBe(2);
    expect(calls('docker')).toEqual([]);
  });

  it('stops when the sandbox image check fails', () => {
    const b = build('0.1.0', [], {}, { CHECK_RC: '1' });
    expect(b.status).not.toBe(0);
    expect(existsSync(pkg(b, '0.1.0'))).toBe(false);
    expect(calls('docker').some((a) => a[0] === 'save')).toBe(false);
  });

  it('refuses a dirty working tree before building', () => {
    const b = build('0.1.0', [], { git: 'echo " M x"' });
    expect(b.status).not.toBe(0);
    expect(b.stderr).toContain('not clean');
    expect(calls('docker')).toEqual([]);
  });

  it('rejects a kata tarball with the wrong checksum', () => {
    const b = build('0.1.0', [], {}, { RAKIT_BUILD_KATA_SHA256: '0'.repeat(64) });
    expect(b.status).not.toBe(0);
    expect(existsSync(pkg(b, '0.1.0'))).toBe(false);
  });

  it('fails when a docker step fails', () => {
    const b = build('0.1.0', [], { docker: 'case "$1" in pull) exit 1 ;; esac' });
    expect(b.status).not.toBe(0);
    expect(existsSync(pkg(b, '0.1.0'))).toBe(false);
  });

  it('fails when the download fails', () => {
    const b = build('0.1.0', [], { curl: 'exit 22' });
    expect(b.status).not.toBe(0);
    expect(existsSync(pkg(b, '0.1.0'))).toBe(false);
  });
});
