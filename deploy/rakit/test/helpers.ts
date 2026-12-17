import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Shared by every deploy/rakit spec. Scripts run under /bin/bash (3.2 on macOS) so a bashism fails here, not on a customer VM.
export const RAKIT_DIR = fileURLToPath(new URL('..', import.meta.url));
export const HOST_SCRIPTS = fileURLToPath(new URL('../../../services/runtime/host', import.meta.url));

type Run = { status: number; stdout: string; stderr: string };
type RunOpts = { env?: Record<string, string>; stdin?: string; fakes?: Record<string, string>; release?: string };

let dir = '';

function fresh(): string {
  dir = mkdtempSync(join(tmpdir(), 'rakit-test-'));
  mkdirSync(join(dir, 'etc'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'calls'), '');

  // An unnamed docker must never reach the real one; real openssl stays (init's secret generation relies on it).
  writeFake('docker', 'echo "unexpected docker call" >&2; exit 99');

  return dir;
}

/** A new empty RAKIT_ETC. Also resets the fake binaries and their call log. */
export function tmpEtc(): string {
  return join(fresh(), 'etc');
}

/** The scratch directory behind the current tmpEtc() (RAKIT_ETC is `<dir>/etc`). */
export function tmpDir(): string {
  if (!dir) {
    fresh();
  }

  return dir;
}

// Logs argv as one JSON array line in $CALLS: [name, ...args].
const PRELUDE = String.raw`__j() { local s=$1; s=${'$'}{s//\\/\\\\}; s=${'$'}{s//\"/\\\"}; s=${'$'}{s//$'\n'/\\n}; s=${'$'}{s//$'\t'/\\t}; printf '"%s"' "$s"; }`;

function writeFake(name: string, body: string): void {
  const script = [
    '#!/bin/bash',
    PRELUDE,
    `{ printf '["%s"' ${JSON.stringify(name)}; for a in "$@"; do printf ','; __j "$a"; done; printf ']\\n'; } >> "$CALLS"`,
    body,
    '',
  ].join('\n');

  const path = join(dir, 'bin', name);
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function env(opts: RunOpts): Record<string, string> {
  return {
    PATH: `${join(dir, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: dir,
    RAKIT_ETC: join(dir, 'etc'),
    RAKIT_ROOT: join(dir, 'root'),
    RAKIT_STATE: join(dir, 'state'),
    RAKIT_HOST_SCRIPTS: HOST_SCRIPTS,
    CALLS: join(dir, 'calls'),
    ...opts.env,
  };
}

function exec(cmd: string, args: string[], opts: RunOpts): Run {
  tmpDir();

  for (const [name, body] of Object.entries(opts.fakes ?? {})) {
    writeFake(name, body);
  }

  const r = spawnSync(cmd, args, { env: env(opts), input: opts.stdin ?? '', encoding: 'utf8' });

  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

/** Runs `rakit <args>` with the fakes first in PATH. */
export function runRakit(args: string[], opts: RunOpts = {}): Run {
  return exec('/bin/bash', [join(opts.release ?? RAKIT_DIR, 'rakit'), ...args], opts);
}

/** Runs any script of the repo (e.g. build-package.sh) under bash with the fakes first in PATH. */
export function runScript(script: string, args: string[], opts: RunOpts = {}): Run {
  return exec('/bin/bash', [script, ...args], opts);
}

function runLib(call: string, args: string[], opts: RunOpts): Run {
  const script = `set -euo pipefail; RELEASE=${JSON.stringify(RAKIT_DIR)}; . "$RELEASE/lib/common.sh"; . "$RELEASE/lib/config.sh"; ${call}`;

  return exec('/bin/bash', ['-c', script, 'rakit', ...args], opts);
}

/** Runs `rakit_config` (lib/config.sh) on `content`; stdout is the normalized file. */
export function cfgRun(content: string, opts: RunOpts = {}): Run {
  const file = join(tmpDir(), 'candidate.env');
  writeFileSync(file, content);

  return runLib('rakit_config "$1"', [file], opts);
}

/** `rakit_get <normalized-file> <KEY>` over `content` (a normalized file). */
export function getRun(content: string, key: string): Run {
  const file = join(tmpDir(), 'normalized.env');
  writeFileSync(file, content);

  return runLib('rakit_get "$1" "$2"', [file, key], {});
}

/** Every fake call in order, as [command, ...argv]. */
export function callOrder(): string[][] {
  const text = dir ? readFileSync(join(dir, 'calls'), 'utf8') : '';

  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[]);
}

/** argv (without the command name) of every call to `cmd`, in order. */
export function calls(cmd: string): string[][] {
  return callOrder()
    .filter((c) => c[0] === cmd)
    .map((c) => c.slice(1));
}

// Throwaway test values (not real secrets).
export const SECRETS = [
  `RAKIT_DEX_ADMIN_PASSWORD_HASH=$2a$14$${'a'.repeat(53)}`,
  `RAKIT_INTERNAL_SECRET=${'1a'.repeat(32)}`,
  `RUNTIME_PROXY_SECRET=${'2b'.repeat(32)}`,
  `SECRETS_ENCRYPTION_KEY=${Buffer.alloc(32, 7).toString('base64')}`,
  `RAKIT_OAUTH2_COOKIE_SECRET=${'3c'.repeat(16)}`,
  `RAKIT_OAUTH2_CLIENT_SECRET=${'4d'.repeat(32)}`,
].join('\n');

export const HEAD = 'RAKIT_DOMAIN=rakit.example.com\nRAKIT_ADMIN_EMAIL=admin@example.com\n';
export const VALID = `${HEAD}${SECRETS}\n`;

export function valueOf(env: string, key: string): string {
  const line = env.split('\n').find((l) => l.startsWith(`${key}=`));

  return line === undefined ? '' : line.slice(key.length + 1);
}

export function withoutKey(env: string, key: string): string {
  return env
    .split('\n')
    .filter((l) => !l.startsWith(`${key}=`))
    .join('\n');
}
