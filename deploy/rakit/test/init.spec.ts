import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { VALID, calls, cfgRun, runRakit, tmpEtc, valueOf, withoutKey } from './helpers';

// caddy hash-password reads the password and its confirmation from stdin; the fake answers only when it got both.
const CADDY_HASH_FAKE = String.raw`case "$1" in
  image) exit 0 ;;
  run) in=$(cat); [ "$in" = "$(printf 'S3cret-pass\nS3cret-pass')" ] || exit 1; printf '%s\n' '$2a$14$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ0123456' ;;
esac`;

const ANSWERS = 'rakit.example.com\nadmin@example.com\ninternal\ndex\nS3cret-pass\nS3cret-pass\nrunc\non\n\n\n';

const SECRET_KEYS = [
  'RAKIT_INTERNAL_SECRET',
  'RUNTIME_PROXY_SECRET',
  'SECRETS_ENCRYPTION_KEY',
  'RAKIT_OAUTH2_COOKIE_SECRET',
  'RAKIT_OAUTH2_CLIENT_SECRET',
];

let etc = '';
beforeEach(() => {
  etc = tmpEtc();
});

describe('rakit init', () => {
  it('writes a valid rakit.env with fresh secrets and never prints them', () => {
    const r = runRakit(['init'], { stdin: ANSWERS, fakes: { docker: CADDY_HASH_FAKE } });
    expect(r.status).toBe(0);

    const env = readFileSync(join(etc, 'rakit.env'), 'utf8');
    expect(statSync(join(etc, 'rakit.env')).mode & 0o777).toBe(0o600);
    expect(cfgRun(env).status).toBe(0);
    expect(valueOf(env, 'RAKIT_DEX_ADMIN_PASSWORD_HASH')).toMatch(/^\$2a\$/);

    for (const key of SECRET_KEYS) {
      const value = valueOf(env, key);
      expect(value.length).toBeGreaterThanOrEqual(24);
      expect(r.stdout + r.stderr).not.toContain(value);
    }

    expect(r.stdout + r.stderr).not.toContain('S3cret-pass');
    expect(calls('docker').flat().join(' ')).not.toContain('S3cret-pass'); // password goes through stdin only
  });

  it('uses the stated secret formats', () => {
    runRakit(['init'], { stdin: ANSWERS, fakes: { docker: CADDY_HASH_FAKE } });

    const env = readFileSync(join(etc, 'rakit.env'), 'utf8');
    expect(valueOf(env, 'RAKIT_INTERNAL_SECRET')).toMatch(/^[0-9a-f]{64}$/);
    expect(valueOf(env, 'RUNTIME_PROXY_SECRET')).toMatch(/^[0-9a-f]{64}$/);
    expect(valueOf(env, 'RAKIT_OAUTH2_CLIENT_SECRET')).toMatch(/^[0-9a-f]{64}$/);
    expect(valueOf(env, 'RAKIT_OAUTH2_COOKIE_SECRET')).toMatch(/^[0-9a-f]{32}$/);
    expect(Buffer.from(valueOf(env, 'SECRETS_ENCRYPTION_KEY'), 'base64')).toHaveLength(32);
  });

  it('loads the caddy image from the release when it is missing', () => {
    const missing = CADDY_HASH_FAKE.replace('image) exit 0 ;;', 'image) exit 1 ;;\n  load) exit 0 ;;');
    const r = runRakit(['init'], { stdin: ANSWERS, fakes: { docker: missing } });
    expect(r.status).toBe(0);
    expect(calls('docker').map((c) => c[0])).toEqual(['image', 'load', 'run']);
    expect(calls('docker')[1][1]).toBe('-i');
    expect(calls('docker')[1][2]).toMatch(/images\/host\.tar$/);
  });

  it('tells an air-gapped install to turn internet egress off and name its resolvers', () => {
    const r = runRakit(['init'], { stdin: ANSWERS, fakes: { docker: CADDY_HASH_FAKE } });

    expect(r.stderr).toContain('RAKIT_EGRESS_INTERNET on|off|proxy:http(s)://host:port (air-gapped: off)');
    expect(r.stderr).toContain('RAKIT_EGRESS_DNS resolver IPs (needed with off; empty for host default)');
  });

  it('says Docker is the problem when the password cannot be hashed, and writes nothing', () => {
    // the default docker fake fails every call, as a stopped Docker would
    const r = runRakit(['init'], { stdin: ANSWERS });

    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('cannot hash the password (is Docker running?)');
    expect(r.stderr).not.toContain('HASH is required');
    expect(r.stdout + r.stderr).not.toContain('S3cret-pass');
    expect(() => statSync(join(etc, 'rakit.env'))).toThrow();
  });

  it('does not write anything when an answer is invalid', () => {
    const bad = ANSWERS.replace('internal\n', 'selfsigned\n');
    const r = runRakit(['init'], { stdin: bad, fakes: { docker: CADDY_HASH_FAKE } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('RAKIT_TLS');
    expect(() => statSync(join(etc, 'rakit.env'))).toThrow();
  });

  it('refuses mismatching passwords', () => {
    const r = runRakit(['init'], {
      stdin: ANSWERS.replace('S3cret-pass\nrunc', 'other\nrunc'),
      fakes: { docker: CADDY_HASH_FAKE },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('do not match');
    expect(r.stdout + r.stderr).not.toContain('S3cret-pass');
  });

  it('a second init keeps every existing secret', () => {
    runRakit(['init'], { stdin: ANSWERS, fakes: { docker: CADDY_HASH_FAKE } });

    const before = readFileSync(join(etc, 'rakit.env'), 'utf8');
    const r = runRakit(['init'], { stdin: '' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('nothing to add');
    expect(readFileSync(join(etc, 'rakit.env'), 'utf8')).toBe(before);

    // no draft copy of the secrets stays behind, whichever way init returns
    expect(readdirSync(etc).filter((f) => f.startsWith('.rakit.env.'))).toEqual([]);
  });

  it('a second init adds only a missing secret', () => {
    writeFileSync(join(etc, 'rakit.env'), withoutKey(VALID, 'RUNTIME_PROXY_SECRET'), { mode: 0o600 });

    const r = runRakit(['init'], { stdin: '' });
    expect(r.stdout).toContain('added: RUNTIME_PROXY_SECRET');
    expect(r.stdout).not.toContain(valueOf(readFileSync(join(etc, 'rakit.env'), 'utf8'), 'RUNTIME_PROXY_SECRET'));

    const after = readFileSync(join(etc, 'rakit.env'), 'utf8');
    expect(valueOf(after, 'SECRETS_ENCRYPTION_KEY')).toBe(valueOf(VALID, 'SECRETS_ENCRYPTION_KEY'));
    expect(valueOf(after, 'RUNTIME_PROXY_SECRET')).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(etc, 'rakit.env')).mode & 0o777).toBe(0o600);
    expect(cfgRun(after).status).toBe(0);
  });

  it('keeps a file without a trailing newline intact when it appends', () => {
    writeFileSync(join(etc, 'rakit.env'), withoutKey(VALID, 'RAKIT_OAUTH2_COOKIE_SECRET').replace(/\n+$/, ''), {
      mode: 0o600,
    });
    chmodSync(join(etc, 'rakit.env'), 0o600);
    runRakit(['init'], { stdin: '' });
    expect(cfgRun(readFileSync(join(etc, 'rakit.env'), 'utf8')).status).toBe(0);
  });

  describe('on an existing file, a failure leaves it untouched', () => {
    const put = (content: string) => {
      writeFileSync(join(etc, 'rakit.env'), content, { mode: 0o600 });

      return () => readFileSync(join(etc, 'rakit.env'), 'utf8');
    };

    it('unreadable file', () => {
      const read = put(withoutKey(VALID, 'RUNTIME_PROXY_SECRET'));
      const before = read();
      chmodSync(join(etc, 'rakit.env'), 0o000);

      const r = runRakit(['init'], { stdin: '' });
      chmodSync(join(etc, 'rakit.env'), 0o600);
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain('added');
      expect(read()).toBe(before);
    });

    it('export-prefixed or indented secret line is refused, not duplicated', () => {
      for (const bad of ['export SECRETS_ENCRYPTION_KEY=abc', ' SECRETS_ENCRYPTION_KEY=abc']) {
        const read = put(`${withoutKey(VALID, 'SECRETS_ENCRYPTION_KEY')}${bad}\n`);
        const before = read();
        const r = runRakit(['init'], { stdin: '' });
        expect(r.status).toBe(2);
        expect(r.stderr).toContain('rakit.env line');
        expect(read()).toBe(before);
      }
    });

    it('failing openssl', () => {
      const read = put(withoutKey(VALID, 'RUNTIME_PROXY_SECRET'));
      const before = read();

      const r = runRakit(['init'], { stdin: '', fakes: { openssl: 'exit 1' } });
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain('added');
      expect(read()).toBe(before);
    });

    it('a NUL byte', () => {
      const read = put(VALID);
      writeFileSync(join(etc, 'rakit.env'), `${VALID}\0`);

      const before = read();
      const r = runRakit(['init'], { stdin: '' });
      expect(r.status).not.toBe(0);
      expect(read()).toBe(before);
    });

    it('replaces only an empty secret line and keeps the rest byte for byte', () => {
      const read = put(VALID.replace(/RUNTIME_PROXY_SECRET=.*/, 'RUNTIME_PROXY_SECRET='));

      const r = runRakit(['init'], { stdin: '' });
      expect(r.stdout).toContain('added: RUNTIME_PROXY_SECRET');
      expect(
        read()
          .split('\n')
          .filter((l) => !l.startsWith('RUNTIME_PROXY_SECRET=')),
      ).toEqual(VALID.split('\n').filter((l) => !l.startsWith('RUNTIME_PROXY_SECRET=')));
      expect(valueOf(read(), 'RUNTIME_PROXY_SECRET')).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});
