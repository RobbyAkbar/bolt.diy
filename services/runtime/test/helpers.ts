import Docker from 'dockerode';
import { DockerProvider } from '../src/docker-provider.js';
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
