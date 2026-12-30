import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const IMAGE = fileURLToPath(new URL('../image/', import.meta.url));
const HOST = fileURLToPath(new URL('../host/', import.meta.url));

const dir = mkdtempSync(join(tmpdir(), 'sbimg-'));
const BIN = join(dir, 'bin');
const CALLS = join(dir, 'calls');
mkdirSync(BIN);

// Fake docker: logs argv (one arg per line) to call0 and copies the build context (last arg) when building.
writeFileSync(
  join(BIN, 'docker'),
  `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done > "$CALLS_DIR/call0"
if [ "$1" = build ]; then
  for a in "$@"; do last=$a; done
  mkdir -p "$CALLS_DIR/ctx" && cp -R "$last"/. "$CALLS_DIR/ctx/"
fi
exit "\${FAKE_DOCKER_STATUS:-0}"
`,
);
chmodSync(join(BIN, 'docker'), 0o755);

const ca = join(dir, 'ca.crt');
const notPem = join(dir, 'bad.crt');
writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
writeFileSync(notPem, 'hello\n');

const run = (script: string, args: string[], env: Record<string, string> = {}) => {
  rmSync(CALLS, { recursive: true, force: true });
  mkdirSync(CALLS);

  return spawnSync('sh', [script, ...args], {
    env: { PATH: `${BIN}:${process.env.PATH}`, CALLS_DIR: CALLS, ...env },
    encoding: 'utf8',
  });
};

const site = (base: string, tag: string, env: Record<string, string>) =>
  run(join(HOST, 'build-site-image.sh'), [base, tag], env);
const check = (image: string, tcs: string, status = '0', ...rest: string[]) =>
  run(join(IMAGE, 'check-image.sh'), [image, tcs, ...rest], { FAKE_DOCKER_STATUS: status });
const lastCall = () => readFileSync(join(CALLS, 'call0'), 'utf8').trimEnd().split('\n');
const builtFile = (n: string) => readFileSync(join(CALLS, 'ctx', n), 'utf8');

describe('sandbox image', () => {
  it('builds a site layer with the CA and mirrors, offline', () => {
    const r = site('bolt-sandbox:0.1.0', 'bolt-sandbox:site', {
      RAKIT_CA_FILE: ca,
      RAKIT_NUGET_SOURCE: 'https://nuget.corp.example/v3/index.json',
      RAKIT_MAVEN_MIRROR: 'https://maven.corp.example/repo',
    });
    expect(r.status).toBe(0);

    const df = builtFile('Dockerfile');
    expect(df.split('\n')[0]).toBe('FROM bolt-sandbox:0.1.0');
    expect(df).toContain('RUN update-ca-certificates');
    expect(df).toContain('NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/rakit-ca.crt');
    expect(df).not.toMatch(/apt-get|curl|wget|pip install|npm install/);

    const nuget = builtFile('NuGet.Config');
    expect(nuget).toContain('https://nuget.corp.example/v3/index.json');
    expect(nuget.indexOf('<clear/>')).toBeLessThan(nuget.indexOf('key="rakit"'));
    expect(builtFile('settings.xml')).toContain('<mirrorOf>*</mirrorOf>');
    expect(builtFile('rakit-ca.crt')).toContain('BEGIN CERTIFICATE');
    expect(lastCall()).toEqual(['build', '-t', 'bolt-sandbox:site', expect.any(String)]);
  });

  it('allows an insecure NuGet connection for an http source only', () => {
    expect(site('b', 't', { RAKIT_NUGET_SOURCE: 'http://nuget.corp.example/v3/index.json' }).status).toBe(0);
    expect(builtFile('NuGet.Config')).toContain('allowInsecureConnections="true"');

    expect(site('b', 't', { RAKIT_NUGET_SOURCE: 'https://nuget.corp.example/v3/index.json' }).status).toBe(0);
    expect(builtFile('NuGet.Config')).not.toContain('allowInsecureConnections');
  });

  it('still tags an empty site layer', () => {
    expect(site('bolt-sandbox:latest', 'bolt-sandbox:site', {}).status).toBe(0);
    expect(builtFile('Dockerfile').trim()).toBe('FROM bolt-sandbox:latest');
  });

  it('refuses a CA file that is not PEM', () => {
    const r = site('b', 't', { RAKIT_CA_FILE: notPem });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('RAKIT_CA_FILE');
  });

  it('checks the required tools and the chosen toolchains', () => {
    const r = check('bolt-sandbox:site', 'node python java');
    expect(r.status).toBe(0);

    const call = lastCall();
    expect(call.slice(0, 5)).toEqual(['run', '--rm', '--network', 'none', 'bolt-sandbox:site']);
    expect(call.slice(5, 7)).toEqual(['sh', '-c']);

    const script = call.slice(7).join('\n');

    for (const tool of ['rg --version', 'ctags --version', 'gitleaks version', 'node -v', 'python3 -V', 'mvn -v']) {
      expect(script).toContain(tool);
    }

    expect(script).not.toContain('dotnet');
    expect(script).toContain('PASS $n');
  });

  it('fails when a tool is missing and rejects unknown toolchains', () => {
    const r = check('i', 'node', '1');
    expect(r.status).toBe(1);
    expect(check('i', 'ruby').status).toBe(2);
  });

  it('checks .NET and PostgreSQL, plus the feed and template when a feed version is given', () => {
    const script = () => lastCall().slice(7).join('\n');

    expect(check('i', 'node dotnet').status).toBe(0);

    for (const name of ['dotnet10', 'postgres', 'initdb']) {
      expect(script()).toContain(`t ${name} `);
    }

    expect(script()).not.toMatch(/t (feed|template) /);

    expect(check('i', 'node dotnet', '0', '1.0.0').status).toBe(0);
    expect(script()).toContain('t feed ');
    expect(script()).toContain('t template dotnet new list microo-api');
    expect(script()).toContain('"$(cat /opt/rakit/feeds/VERSION)" = 1.0.0 ]');
    expect(script()).toContain('[ -d /opt/rakit/feeds/npm/_cacache ]');

    expect(check('i', 'node', '0', '1.0.0').status).toBe(0);
    expect(script()).not.toMatch(/dotnet|feed/);
  });

  it('rejects a feed version that is not a version word', () => {
    for (const bad of ['', '1.0.0; reboot', "1'", '$(id)', 'latest']) {
      expect(check('i', 'node dotnet', '0', bad).status).toBe(2);
    }
  });

  it('takes .NET and the feed from build contexts, not from the network', () => {
    const df = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');

    for (const part of [
      'FROM scratch AS feeds',
      'FROM scratch AS dotnet',
      '--mount=from=dotnet',
      '--mount=from=feeds',
      'postgresql',
      'needs --build-context dotnet=',
      'DOTNET_GENERATE_ASPNET_CERTIFICATE=false',
    ]) {
      expect(df).toContain(part);
    }

    expect(df).not.toMatch(/dotnet-sdk-|packages\.microsoft\.com/);
  });

  it('the sandbox Dockerfile installs the required tools for every toolchain choice', () => {
    const df = readFileSync(join(IMAGE, 'Dockerfile'), 'utf8');

    for (const pkg of ['ripgrep', 'universal-ctags', 'gitleaks']) {
      expect(df).toContain(pkg);
    }

    expect(df).toMatch(/ARG TOOLCHAINS="node python"/);

    for (const w of ['dotnet', 'java', 'go', 'php']) {
      expect(df).toContain(`${w})`);
    }

    expect(df).toMatch(/\*\) echo "unknown toolchain[^\n]*exit 1/);
  });
});
