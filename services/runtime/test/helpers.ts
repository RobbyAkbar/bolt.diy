import Docker from 'dockerode';
import { DockerProvider } from '../src/docker-provider.js';
import { spawn } from 'node:child_process';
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

export const until = async (check: () => boolean, ms = 10_000) => {
  const start = Date.now();

  while (!check()) {
    if (Date.now() - start > ms) {
      throw new Error('timed out');
    }

    await new Promise((r) => setTimeout(r, 50));
  }
};

/** A provider whose `exec` runs the argv on this machine with cwd `dir` (no container), for specs that need real git. */
export const localProvider = (dir: string) =>
  ({
    async exec(_id: string, argv: string[]) {
      const child = spawn(argv[0], argv.slice(1), { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
      const listeners: ((chunk: Uint8Array) => void)[] = [];
      const seen: Uint8Array[] = [];
      const emit = (chunk: Uint8Array) => (seen.push(chunk), listeners.forEach((cb) => cb(chunk)));

      child.stdout.on('data', emit);
      child.stderr.on('data', emit);

      return {
        write: (data: string | Uint8Array) => child.stdin.write(data),
        end: () => child.stdin.end(),
        onData: (cb: (chunk: Uint8Array) => void) => (seen.forEach(cb), listeners.push(cb)),
        exit: new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? 1))),
        resize: async () => undefined,
        kill: async () => void child.kill(),
      };
    },
  }) as any;
