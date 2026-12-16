import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../host/check-caddy-routes.sh', import.meta.url));

// Fake curl/docker on PATH log their argv; curl answers 000 so every probe takes its failure branch.
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'caddy-routes-'));
  const log = join(root, 'calls.log');

  for (const bin of ['curl', 'docker']) {
    writeFileSync(join(root, bin), `#!/bin/sh\necho "${bin} $*" >> "${log}"\necho 000\n`);
    chmodSync(join(root, bin), 0o755);
  }

  const run = (env: Record<string, string>) =>
    spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: { PATH: `${root}:${process.env.PATH}`, ...env },
    });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');

  return { run, calls };
}

describe('check-caddy-routes.sh', () => {
  it('refuses to run without its three variables', () => {
    const { run, calls } = setup();
    const r = run({});
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('RAKIT_DOMAIN');
    expect(calls()).toBe('');
  });

  it('refuses when only some are set', () => {
    const { run } = setup();
    expect(run({ RAKIT_DOMAIN: 'rakit.example.com' }).status).toBe(2);
  });

  it('probes the configured hosts only', () => {
    const { run, calls } = setup();
    run({
      RAKIT_DOMAIN: 'rakit.example.com',
      RAKIT_APPS_DOMAIN: 'apps.rakit.example.com',
      RAKIT_CADDY_CONTAINER: 'rakit-caddy-1',
    });
    const seen = calls();
    expect(seen).toContain('https://rakit.example.com/runtime/health');
    expect(seen).toContain('https://evil-check.rakit.example.com/');
    expect(seen).toContain('https://nope-check.apps.rakit.example.com/');
    expect(seen).toContain('domain=nope-check.apps.rakit.example.com');
    expect(seen).toContain('exec rakit-caddy-1');
    expect(seen).not.toMatch(/microo|boltdiy/);
  });
});
