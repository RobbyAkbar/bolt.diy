import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { vi } from 'vitest';
import { HOST_SCRIPTS, RAKIT_DIR, runRakit, tmpDir, tmpEtc, VALID } from './helpers';

// Each site() copies the release and generates certificates: slow under a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

// A pretend server for preflight/install/verify: fake system commands, fake host scripts, a release copy with a VERSION.

/** A self-signed certificate with the given DNS names; returns the file paths. */
export function makeCert(dir: string, names: string[], name = 'cert'): { cert: string; key: string } {
  const cert = join(dir, `${name}.pem`);
  const key = join(dir, `${name}.key`);

  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2'],
      ...['-subj', '/CN=test', '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`],
      ...['-keyout', key, '-out', cert],
    ],
    { stdio: 'ignore' },
  );

  return { cert, key };
}

export const PS_RUNNING = '{"Service":"caddy","State":"running"}\n{"Service":"app-prod","State":"running"}\n';

const FAKES: Record<string, string> = {
  id: 'echo "${FAKE_UID:-0}"',
  docker: `
case "$1" in
  version) echo "\${DOCKER_VERSION:-27.3.1}"; exit 0 ;;
  inspect) echo "\${CADDY_RUNNING:-false}"; exit 0 ;;
  image) echo "\${DOCKER_HOST-}" >> "$CALLS.image"; [ -z "\${IMAGE_MISSING:-}" ] || exit 1; exit 0 ;;
  compose)
    for a in "$@"; do case "$a" in
      version) echo "v\${COMPOSE_VERSION:-2.30.1}"; exit 0 ;;
      exec) [ -z "\${CADDY_EXEC_FAIL:-}" ] || exit 1; cat "$ROOTCRT"; exit 0 ;;
      config) printf '%s\n' \${SERVICES:-caddy app-prod}; exit 0 ;;
      ps) all=; for b in "$@"; do [ "$b" != -a ] || all=1; done
          # without -a only running containers are listed, as in real compose
          if [ -n "$all" ]; then printf '%s' "$PSJSON"; else printf '%s' "$PSJSON" | grep '"running"'; fi; exit 0 ;;
    esac; done ;;
esac
exit 0`,
  'dockerd-rootless-setuptool.sh': 'exit 0',
  dpkg: '[ "$2" != "${MISSING_PKG:-}" ]',
  ss: 'printf "%s" "${SS_OUT:-}"',
  getent: `
if [ "$1" = group ]; then echo "bolt-vm-docker:x:990:"; exit 0; fi
if [ -n "\${DNS_FAIL:-}" ] && [[ "$2" == *$DNS_FAIL* ]]; then exit 2; fi
echo "10.20.5.7 $2"`,
  df: 'echo "Filesystem 1024-blocks Used Available Capacity Mounted"; echo "fs 1 1 ${DF_KB:-104857600} 1% /"',
};

// Every host script logs its argv to $CALLS and its interesting environment to $CALLS.env; some also act like the real one.
const HOST_LOG = `#!/bin/bash
{ printf '["%s"' "$0"; for a in "$@"; do printf ',"%s"' "$a"; done; echo ']'; } >> "$CALLS"
echo "$(basename "$0")|$*|IMAGES=\${RAKIT_IMAGES_DIR-}|MIRROR=\${RAKIT_DOCKER_MIRROR-}|CA=\${RAKIT_CA_FILE-}|NUGET=\${RAKIT_NUGET_SOURCE-}|MAVEN=\${RAKIT_MAVEN_MIRROR-}|KATA=\${KATA_TARBALL-}|DOCKER_HOST=\${DOCKER_HOST-}|IMAGE=\${IMAGE-}|DOMAIN=\${RAKIT_DOMAIN-}|APPS=\${RAKIT_APPS_DOMAIN-}|CONTAINER=\${RAKIT_CADDY_CONTAINER-}|EGRESS_VERIFY=\${RAKIT_EGRESS_VERIFY-}|EGRESS_FILE=$([ -f "$RAKIT_ETC/egress.env" ] && echo yes || echo no)" >> "$CALLS.env"
[ "\${FAIL_SCRIPT-}" != "$(basename "$0")" ] || exit 1
`;

const HOST_SCRIPT_BODY: Record<string, string> = {
  'setup-sandbox-host.sh': `printf 'RUNTIME_DOCKER_SOCKET_HOST=/run/user/%s/docker.sock\\nRUNTIME_DOCKER_GID=99%s\\n' 997 7 > "$RAKIT_HOST_ENV_DIR/$1.env"`,
  'kata/setup-kata-host.sh': 'exit 0',
  'verify-sandbox-host.sh': 'exit 0',
  'kata/verify-kata-host.sh': 'exit 0',

  // Records the CA bundle verify hands to curl (CURL_CA_BUNDLE) and its contents while it still exists.
  'check-caddy-routes.sh':
    '{ echo "BUNDLE=${CURL_CA_BUNDLE-}"; [ -z "${CURL_CA_BUNDLE-}" ] || cat "$CURL_CA_BUNDLE"; } >> "$CALLS.bundle"',
  'check-image.sh': 'exit 0',
};

export type Site = {
  d: string;
  etc: string;
  root: string;
  rel: string;
  hostEnv: string;
  env: Record<string, string>;
  fakes: Record<string, string>;
  run: (
    args: string[],
    extra?: { env?: Record<string, string>; fakes?: Record<string, string> },
  ) => ReturnType<typeof runRakit>;
};

type SiteOpts = {
  isolation?: string;
  cfg?: string;
  withConfig?: boolean;
  installed?: boolean;
  env?: Record<string, string>;
};

/** `rakit.env` extras go in `cfg`. `installed` also makes <root>/current and generated/compose.env, as after an install. */
export function site(opts: SiteOpts = {}): Site {
  const etc = tmpEtc();
  const d = tmpDir();
  const root = join(d, 'root');
  const rel = join(d, 'rel');
  const host = join(d, 'host');
  const hostEnv = join(d, 'hostenv');

  cpSync(RAKIT_DIR, rel, { recursive: true, filter: (src) => basename(src) !== 'test' });

  // The package ships the Dex template next to the Caddyfile one; in the repo it lives in deploy/auth.
  cpSync(join(RAKIT_DIR, '..', 'auth', 'dex.example.yaml'), join(rel, 'templates', 'dex.yaml'));
  writeFileSync(join(rel, 'VERSION'), '0.1.0\n');
  writeFileSync(join(rel, 'TOOLCHAINS'), 'node python\n');
  mkdirSync(join(rel, 'images'));
  mkdirSync(join(rel, 'kata'));

  for (const f of [
    'images/host.tar',
    'images/sandbox.tar',
    'images/deploy.tar',
    'kata/kata-static-4.4.0-amd64.tar.zst',
  ]) {
    writeFileSync(join(rel, f), 'x');
  }

  mkdirSync(join(host, 'kata'), { recursive: true });
  mkdirSync(hostEnv);
  cpSync(join(HOST_SCRIPTS, 'egress-rules.sh'), join(host, 'egress-rules.sh'));

  for (const [name, body] of Object.entries(HOST_SCRIPT_BODY)) {
    writeFileSync(join(host, name), `${HOST_LOG}${body}\n`);
    chmodSync(join(host, name), 0o755);
  }

  mkdirSync(join(d, 'cg'));
  writeFileSync(join(d, 'cg', 'cgroup.controllers'), 'cpu memory\n');
  writeFileSync(join(d, 'os-release'), 'NAME="Ubuntu"\nVERSION_ID="22.04"\nID=ubuntu\n');
  writeFileSync(join(d, 'kvm'), '');

  const ca = makeCert(d, ['Caddy Local Authority'], 'ca-root');

  if (opts.withConfig !== false) {
    writeFileSync(join(etc, 'rakit.env'), `${VALID}RAKIT_ISOLATION=${opts.isolation ?? 'runc'}\n${opts.cfg ?? ''}`, {
      mode: 0o600,
    });
  }

  if (opts.installed) {
    mkdirSync(join(root, 'releases'), { recursive: true });
    symlinkSync(rel, join(root, 'releases', '0.1.0'));
    symlinkSync(join(root, 'releases', '0.1.0'), join(root, 'current'));
    mkdirSync(join(etc, 'generated'), { recursive: true });
    writeFileSync(join(etc, 'generated', 'compose.env'), 'RAKIT_VERSION=0.1.0\n');
    writeFileSync(
      join(hostEnv, 'bolt-sandbox.env'),
      'RUNTIME_DOCKER_SOCKET_HOST=/run/user/997/docker.sock\nRUNTIME_DOCKER_GID=997\n',
    );
    writeFileSync(
      join(hostEnv, 'bolt-deploy.env'),
      'RUNTIME_DOCKER_SOCKET_HOST=/run/user/998/docker.sock\nRUNTIME_DOCKER_GID=998\n',
    );
  }

  const env: Record<string, string> = {
    RAKIT_HOST_SCRIPTS: host,
    RAKIT_HOST_ENV_DIR: hostEnv,
    RAKIT_OS_RELEASE: join(d, 'os-release'),
    RAKIT_CGROUP_DIR: join(d, 'cg'),
    RAKIT_DEV_KVM: join(d, 'kvm'),
    RAKIT_UNAME_R: '5.15.0-100-generic',
    RAKIT_CA_WAIT: '1',
    ROOTCRT: ca.cert,
    PSJSON: PS_RUNNING,
    ...opts.env,
  };

  const fakes = FAKES;

  return {
    d,
    etc,
    root,
    rel,
    hostEnv,
    env,
    fakes,
    run: (args, extra = {}) =>
      runRakit(args, { env: { ...env, ...extra.env }, fakes: { ...fakes, ...extra.fakes }, release: rel }),
  };
}
