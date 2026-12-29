import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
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
  build) case " $* " in *" rakit-feed-dotnet:"*) cat > "$CALLS.feed" ;; *" - "*) cat > "$CALLS.edge" ;; esac ;;
  image) case "$*" in *RepoDigests*) printf '%b' "\${DIGESTS-mcr.microsoft.com/dotnet/sdk@sha256:abc123\\n}" ;; *) echo "\${ARCH:-amd64}" ;; esac ;;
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
  script = SCRIPT,
): Built {
  tmpEtc();

  const out = mkdtempSync(join(tmpdir(), 'rakit-out-'));

  const r = runScript(script, [version, '--out', out, ...args], {
    fakes: { ...FAKES, ...over },
    env: { RAKIT_BUILD_TEST: '1', RAKIT_BUILD_KATA_SHA256: KATA_SHA, ...env },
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
      'docs/INSTALL.md',
      'SHA256SUMS',
    ]) {
      expect(files).toContain(`rakit-0.1.0/${f}`);
    }

    expect(files.filter((f) => /FEEDS|feeds\//.test(f))).toEqual([]);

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

  it('pins every build and pull to linux/amd64 and refuses other architectures', () => {
    build('0.1.0');

    const d = calls('docker').filter((c) => c[0] === 'build' || c[0] === 'pull');
    expect(d.length).toBeGreaterThan(10);

    for (const c of d) {
      expect(c.join(' ')).toContain('--platform linux/amd64');
    }

    expect(d.some((c) => c[0] === 'pull' && c.includes('curlimages/curl:8.11.1'))).toBe(true);
    expect(calls('docker').some((c) => c[0] === 'image' && c.includes('curlimages/curl:8.11.1'))).toBe(true);

    const b = build('0.1.0', [], {}, { ARCH: 'arm64' });
    expect(b.status).not.toBe(0);
    expect(b.stderr).toContain('not amd64');
    expect(existsSync(pkg(b, '0.1.0'))).toBe(false);
  });

  it('ignores no test hook outside test mode', () => {
    const b = build('0.1.0', [], {}, { RAKIT_BUILD_TEST: '0' });
    expect(b.status).not.toBe(0);
    expect(b.stderr).toContain('test hook');
  });

  it('lists the offending paths of a dirty tree', () => {
    const b = build('0.1.0', [], { git: 'echo "?? stray.txt"' });
    expect(b.stderr).toContain('stray.txt');
  });

  describe('never ships dotenv files, dev docs or links', () => {
    // A scratch copy of the repo parts the script reads, with forbidden files planted; the script is run from that copy.
    function scratch(): string {
      const repo = mkdtempSync(join(tmpdir(), 'rakit-repo-'));

      const cp = (rel: string) => {
        mkdirSync(join(repo, rel, '..'), { recursive: true });
        cpSync(join(RAKIT_DIR, '../..', rel), join(repo, rel), { recursive: true });
      };

      cp('Dockerfile');
      cp('deploy/auth/dex.example.yaml');
      cp('services/runtime/Dockerfile');
      cp('services/runtime/image');
      cp('services/runtime/src/deploy-target.ts');
      cp('services/runtime/host');

      mkdirSync(join(repo, 'deploy/rakit'), { recursive: true });

      for (const f of readdirSync(RAKIT_DIR).filter((n) => n !== 'test')) {
        cpSync(join(RAKIT_DIR, f), join(repo, 'deploy/rakit', f), { recursive: true });
      }

      mkdirSync(join(repo, 'deploy/rakit/docs/superpowers'), { recursive: true });
      mkdirSync(join(repo, 'deploy/rakit/node_modules'), { recursive: true });
      writeFileSync(join(repo, 'deploy/rakit/docs/superpowers/x.md'), 'x');
      writeFileSync(join(repo, 'deploy/rakit/node_modules/x'), 'x');
      writeFileSync(join(repo, 'deploy/rakit/lib/.env.local'), 'SECRET=1');
      writeFileSync(join(repo, 'services/runtime/host/.env'), 'SECRET=1');
      writeFileSync(join(repo, 'services/runtime/host/docker-compose.override.yml'), 'x');

      return repo;
    }

    const planted = /\/\.env|node_modules|superpowers|docker-compose\.override/;

    it('prunes them', () => {
      const repo = scratch();
      const b = build('0.1.0', [], {}, {}, join(repo, 'deploy/rakit/build-package.sh'));
      expect(b.stderr).toBe('');
      expect(b.status).toBe(0);

      const files = tarList(pkg(b, '0.1.0'));
      expect(files.filter((f) => planted.test(f))).toEqual([]);
      expect(files).toContain('rakit-0.1.0/rakit.env.example');
      expect(files).toContain('rakit-0.1.0/host/egress.env.example');
    });

    it('stops at the final guard when the prune is bypassed', () => {
      const repo = scratch();
      const sp = join(repo, 'deploy/rakit/build-package.sh');
      const src = readFileSync(sp, 'utf8');
      const pruned = src.split('\n').filter((l) => !l.startsWith('find "$S" \\( -name \'.env*\''));
      expect(pruned.length).toBe(src.split('\n').length - 1);
      writeFileSync(sp, pruned.join('\n'));

      const b = build('0.1.0', [], {}, {}, sp);
      expect(b.status).not.toBe(0);
      expect(b.stderr).toContain('forbidden file');
      expect(existsSync(pkg(b, '0.1.0'))).toBe(false);
    });

    it('refuses to build without the docs directory', () => {
      const repo = scratch();
      rmSync(join(repo, 'deploy/rakit/docs'), { recursive: true });

      const b = build('0.1.0', [], {}, {}, join(repo, 'deploy/rakit/build-package.sh'));
      expect(b.status).not.toBe(0);
      expect(b.stderr).toContain('missing input: deploy/rakit/docs');
    });

    it('refuses a symlink in the package', () => {
      const repo = scratch();
      symlinkSync('/etc/hosts', join(repo, 'deploy/rakit/lib/link.sh'));

      const b = build('0.1.0', [], {}, {}, join(repo, 'deploy/rakit/build-package.sh'));
      expect(b.status).not.toBe(0);
      expect(b.stderr).toContain('symlinks');
    });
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

    // verify's probe image runs on both rootless daemons, so each tar carries it.
    expect(saved('sandbox.tar').sort()).toEqual(['bolt-sandbox:0.1.0', 'curlimages/curl:8.11.1'].sort());
    expect(saved('deploy.tar').sort()).toEqual(
      [
        'bolt-apps-edge:1',
        'curlimages/curl:8.11.1',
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
    expect(d.find((a) => a[0] === 'run')!.join('\n')).not.toContain('/opt/rakit/feeds');
  });

  describe('--feed (dotnet toolchain)', () => {
    const SDK = 'mcr.microsoft.com/dotnet/sdk:10.0';
    const ASPNET = 'mcr.microsoft.com/dotnet/aspnet:10.0';
    const DOTNET = ['--toolchains', 'node,python,dotnet'];

    function feedDir(files: Record<string, string> = {}, drop: string[] = []): string {
      const dir = mkdtempSync(join(tmpdir(), 'rakit-feed-'));

      const all = {
        VERSION: '1.0.0\n',
        'templates/Microo.Templates.1.0.0.nupkg': 't',
        'nuget/A.1.0.0.nupkg': 'a',
        'npm/_cacache/index-v5/x': 'n',
        ...files,
      };

      for (const [f, data] of Object.entries(all).filter(([f]) => !drop.includes(f))) {
        mkdirSync(join(dir, f, '..'), { recursive: true });
        writeFileSync(join(dir, f), data);
      }

      return dir;
    }

    it('ships the feed, the base images and FEEDS', () => {
      const dir = feedDir();
      const b = build('0.1.0', [...DOTNET, '--feed', relative(process.cwd(), dir)]);
      expect(b.stderr).toBe('');
      expect(b.status).toBe(0);

      const d = calls('docker');
      const real = realpathSync(dir);
      const sandbox = d.findIndex((a) => a[0] === 'build' && a.includes('bolt-sandbox:0.1.0'));
      expect(d[sandbox].join(' ')).toContain(
        `--build-context feeds=${real} --build-context dotnet=docker-image://mcr.microsoft.com/dotnet/sdk@sha256:abc123`,
      );

      const pulls = d.map((a, i) => (a[0] === 'pull' && a.includes(SDK) ? i : -1)).filter((i) => i >= 0);
      expect(pulls).toHaveLength(1);
      expect(pulls[0]).toBeLessThan(sandbox);
      expect(d.find((a) => a[0] === 'pull' && a.includes(ASPNET))).toContain('linux/amd64');
      expect(d.find((a) => a[0] === 'run')!.join('\n')).toContain('"$(cat /opt/rakit/feeds/VERSION)" = 1.0.0 ]');

      const feed = d.find((a) => a[0] === 'build' && a.includes('rakit-feed-dotnet:1.0.0'));
      expect(feed).toEqual(expect.arrayContaining(['--platform', 'linux/amd64', real]));
      expect(readFileSync(join(tmpDir(), 'calls.feed'), 'utf8')).toBe(
        'FROM scratch\nCOPY nuget /nuget\nCOPY npm /npm\n',
      );

      for (const i of ['rakit-feed-dotnet:1.0.0', SDK, ASPNET]) {
        expect(saved('deploy.tar')).toContain(i);
        expect(d.some((a) => a[0] === 'image' && a.includes(i) && a.includes('{{.Architecture}}'))).toBe(true);
      }

      expect(tarRead(pkg(b, '0.1.0'), 'rakit-0.1.0/FEEDS')).toBe('dotnet 1.0.0\nsdk sha256:abc123\n');
      expect(tarRead(pkg(b, '0.1.0'), 'rakit-0.1.0/SHA256SUMS')).toContain('  FEEDS\n');
    });

    it('needs --feed with dotnet, and dotnet with --feed', () => {
      const a = build('0.1.0', DOTNET);
      expect(a.status).toBe(2);
      expect(a.stderr).toContain(
        'toolchain dotnet needs --feed <dir> (output of Microo-Template eng/offline-feed.sh, then eng/offline-feed-npm.sh)',
      );
      expect(calls('docker')).toEqual([]);

      const b = build('0.1.0', ['--feed', feedDir()]);
      expect(b.status).toBe(2);
      expect(b.stderr).toContain('dotnet toolchain');
      expect(calls('docker')).toEqual([]);
    });

    it.each<[string, () => string, string]>([
      ['no directory', () => '/nonexistent-feed', 'not a directory'],
      ['no VERSION', () => feedDir({}, ['VERSION']), 'VERSION'],
      ['no npm cache', () => feedDir({}, ['npm/_cacache/index-v5/x']), 'eng/offline-feed-npm.sh'],
      ['a two line VERSION', () => feedDir({ VERSION: '1.0.0\nx\n' }), 'VERSION'],
      ['a VERSION docker cannot tag', () => feedDir({ VERSION: '1.0.0+b1\n' }), 'VERSION'],
      ['no template', () => feedDir({}, ['templates/Microo.Templates.1.0.0.nupkg']), 'templates/'],
      ['two templates', () => feedDir({ 'templates/Microo.Templates.0.9.0.nupkg': 't' }), 'templates/'],
      ['no nupkg', () => feedDir({}, ['nuget/A.1.0.0.nupkg']), 'nuget/'],
    ])('refuses a feed with %s before any docker call', (_name, dir, message) => {
      const b = build('0.1.0', [...DOTNET, '--feed', dir()]);
      expect(b.status).toBe(2);
      expect(b.stderr).toContain(message);
      expect(calls('docker')).toEqual([]);
    });

    it('stops when the SDK image has no digest', () => {
      const b = build('0.1.0', [...DOTNET, '--feed', feedDir()], {}, { DIGESTS: '' });
      expect(b.status).not.toBe(0);
      expect(b.stderr).toContain('digest');
      expect(calls('docker').some((a) => a[0] === 'build' && a.includes('bolt-sandbox:0.1.0'))).toBe(false);
    });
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
