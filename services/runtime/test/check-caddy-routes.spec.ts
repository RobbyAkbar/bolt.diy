import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../host/check-caddy-routes.sh', import.meta.url));

// Fake curl/docker on PATH log their argv; curl answers FAKE_CODE (default 000: every probe takes its failure branch).
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'caddy-routes-'));
  const log = join(root, 'calls.log');

  for (const bin of ['curl', 'docker']) {
    writeFileSync(join(root, bin), `#!/bin/sh\necho "${bin} $*" >> "${log}"\necho "\${FAKE_CODE:-000}"\n`);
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

    /*
     * Unknown hosts have no certificate (on-demand TLS refuses them): the request uses the main domain's TLS and asks
     * for the unknown name in Host, so Caddy answers with a real status.
     */
    expect(seen).toMatch(/-H Host: evil-check\.rakit\.example\.com https:\/\/rakit\.example\.com\//);
    expect(seen).toMatch(/-H Host: nope-check\.apps\.rakit\.example\.com https:\/\/rakit\.example\.com\//);
    expect(seen).toContain('domain=nope-check.apps.rakit.example.com');
    expect(seen).toContain('exec rakit-caddy-1');
    expect(seen).not.toMatch(/microo|boltdiy/);
    expect(seen).toContain('-X POST https://rakit.example.com/runtime/internal/sandboxes/0123456789abcdef/git');
  });

  const ENV = {
    RAKIT_DOMAIN: 'rakit.example.com',
    RAKIT_APPS_DOMAIN: 'apps.rakit.example.com',
    RAKIT_CADDY_CONTAINER: 'c',
  };

  it('unknown hosts pass only on a real 404 from Caddy; 000 (TLS or connection failure) is a FAIL', () => {
    const { run } = setup();
    const none = run({ ...ENV, FAKE_CODE: '000' });
    expect(none.stdout).toContain('FAIL unknown host: no answer from Caddy (000)');
    expect(none.stdout).toContain('FAIL unknown apps host: no answer from Caddy (000)');
    expect(none.stdout).not.toContain('PASS no preview served');

    const ok = run({ ...ENV, FAKE_CODE: '404' });
    expect(ok.stdout).toContain('PASS no preview served for unknown host (404)');
    expect(ok.stdout).toContain('PASS no app served for unknown apps host (404)');

    expect(run({ ...ENV, FAKE_CODE: '200' }).stdout).toContain('FAIL unknown host answered 200');
  });

  it('the internal runtime channel passes only on a 404 from Caddy', () => {
    const { run } = setup();
    expect(run({ ...ENV, FAKE_CODE: '404' }).stdout).toContain('PASS internal runtime channel is closed');
    expect(run({ ...ENV, FAKE_CODE: '401' }).stdout).toContain('FAIL internal runtime channel is reachable');
  });
});
