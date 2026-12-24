import Docker from 'dockerode';
import { DockerProvider } from '../src/docker-provider.js';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecOptions } from '../src/provider.js';
import { it } from 'vitest';

export const socketPath = process.env.RUNTIME_DOCKER_SOCKET;

// Integration tests need the rootless sandbox daemon; they are skipped without it.
export const itDocker = it.skipIf(!socketPath);

/** OCI runtime for sandboxes under test (e.g. `kata`); empty = the daemon's default (runc). */
export const ociRuntime = process.env.RUNTIME_OCI_RUNTIME || undefined;

export const docker = () => new Docker({ socketPath: socketPath! });

export const IMAGE = 'bolt-sandbox:latest';

/** Public resolvers for sandboxes under test (Kata guests cannot reach Docker's embedded DNS). */
export const sandboxDns = process.env.RUNTIME_SANDBOX_DNS?.split(',').filter(Boolean);

/** A provider configured like production for the daemon under test (runtime, resolvers). */
export const testProvider = () => new DockerProvider(socketPath!, { ociRuntime, dns: sandboxDns });

export async function buildSandboxImage() {
  const d = docker();

  // The Kata daemon has no build network (setup-kata-host.sh loads the image), and behind the socket guard
  // builds are refused: then the image only has to exist.
  if (ociRuntime) {
    await d.getImage(IMAGE).inspect();
    return;
  }

  let stream: NodeJS.ReadableStream;

  try {
    stream = await d.buildImage(
      { context: new URL('../image', import.meta.url).pathname, src: ['Dockerfile', 'bolt-osc.bashrc'] },
      { t: IMAGE },
    );
  } catch (error: any) {
    if (error?.statusCode !== 403) {
      throw error;
    }

    await d.getImage(IMAGE).inspect();

    return;
  }

  const result = await new Promise<any[]>((resolve, reject) =>
    d.modem.followProgress(stream, (err, res) => (err ? reject(err) : resolve(res))),
  );
  const failure = result.find((r) => r.error);

  if (failure) {
    throw new Error(failure.error);
  }
}

/** Real-git specs skip on a host without git (the runtime image has none). */
export const hasGit = spawnSync('git', ['--version']).status === 0;
export const hasHttpBackend =
  hasGit && existsSync(join(spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim(), 'git-http-backend'));

export const until = async (check: () => boolean, ms = 10_000) => {
  const start = Date.now();

  while (!check()) {
    if (Date.now() - start > ms) {
      throw new Error('timed out');
    }

    await new Promise((r) => setTimeout(r, 50));
  }
};

/** Spawns argv on this machine in `dir` with `env` over this process's environment; a missing binary exits 127. */
function spawnLocal(dir: string, argv: string[], env: Record<string, string>) {
  const child = spawn(argv[0], argv.slice(1), { cwd: dir, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const listeners: ((chunk: Uint8Array) => void)[] = [];
  const seen: Uint8Array[] = [];
  const emit = (chunk: Uint8Array) => (seen.push(chunk), listeners.forEach((cb) => cb(chunk)));

  child.stdout.on('data', emit);
  child.stderr.on('data', emit);

  return {
    write: (data: string | Uint8Array) => child.stdin.write(data),
    end: () => child.stdin.end(),
    onData: (cb: (chunk: Uint8Array) => void) => (seen.forEach(cb), listeners.push(cb)),
    exit: new Promise<number>((resolve) => {
      child.on('error', () => resolve(127));
      child.on('close', (code) => resolve(code ?? 1));
    }),
    resize: async () => undefined,
    kill: async () => void child.kill(),
  };
}

/**
 * A provider whose `exec` runs the argv on this machine with cwd `dir` (no container), for specs that need real git.
 * `helper()` runs in `helperDir` (emptied again by `remove()`, like a fresh container); env `SIDE` tells the two apart.
 */
export const localProvider = (dir: string, helperDir?: string) =>
  ({
    async exec(_id: string, argv: string[], opts?: ExecOptions) {
      return spawnLocal(dir, argv, { ...opts?.env, SIDE: 'sandbox' });
    },
    async helper() {
      return {
        exec: async (argv: string[], opts?: ExecOptions) => spawnLocal(helperDir!, argv, { ...opts?.env, SIDE: 'helper' }),
        remove: async () => {
          rmSync(helperDir!, { recursive: true, force: true });
          mkdirSync(helperDir!);
        },
      };
    },
  }) as any;
