import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DeployTarget } from '../src/deploy-target.js';

/** Just enough of a Docker client for `deploy()` to reach the build. */
function fakeDocker(seen: { build?: any; container?: any } = {}) {
  return {
    getContainer: () => ({ inspect: async () => ({ State: { Running: true } }) }),
    modem: {
      dial: (_opts: unknown, callback: (error: null, socket: PassThrough) => void) => callback(null, new PassThrough()),
      followProgress: (stream: Readable, done: (error: null, output: unknown[]) => void) => {
        const output: unknown[] = [];
        stream.on('data', (line: Buffer) => output.push(JSON.parse(String(line))));
        stream.on('end', () => done(null, output));
      },
    },

    // Like the daemon: consumes the context, and answers "aborted" when the upload breaks off.
    buildImage: async (context: Readable, opts?: unknown) => {
      seen.build = opts;
      const progress = new PassThrough();
      context.on('error', () => progress.end(JSON.stringify({ error: 'aborted' })));
      context.on('end', () => progress.end(JSON.stringify({ aux: { ID: 'sha256:x' } })));
      context.resume();

      return progress;
    },
  };
}

describe('DeployTarget build context limit', () => {
  it('reports an oversized context instead of the daemon’s "aborted"', async () => {
    const chunk = Buffer.alloc(1024 * 1024);

    const context = Readable.from(
      (function* () {
        for (let i = 0; i < 202; i++) {
          yield chunk;
        }
      })(),
    );

    const target = new DeployTarget(fakeDocker() as never);

    const error = await target.deploy({ name: 'todo', owner: 'robby', context, env: {} }).catch((e: Error) => e);

    expect((error as Error).message).toMatch(/larger than 200 MiB/);
    expect((error as Error).message).toMatch(/\.dockerignore/);
  });

  it('passes the proxy env to the build and to the app container, the app’s own values winning elsewhere', async () => {
    const seen: { build?: any; container?: any } = {};
    const docker = {
      ...fakeDocker(seen),
      createNetwork: async () => undefined,
      getNetwork: () => ({ connect: async () => undefined }),
      listContainers: async () => [],
      createContainer: async (cfg: unknown) => {
        seen.container = cfg;
        throw new Error('stop here');
      },
    };

    const target = new DeployTarget(docker as never, { env: { HTTPS_PROXY: 'http://10.0.0.9:3128' } });

    await target
      .deploy({
        name: 'todo',
        owner: 'robby',
        context: Readable.from([Buffer.from('x')]),
        env: { FOO: 'bar', HTTPS_PROXY: 'x' },
      })
      .catch(() => undefined);

    expect(seen.build.buildargs).toEqual({ HTTPS_PROXY: 'http://10.0.0.9:3128' });
    expect(seen.container.Env).toContain('HTTPS_PROXY=http://10.0.0.9:3128');
    expect(seen.container.Env).toContain('FOO=bar');
    expect(seen.container.Env).not.toContain('HTTPS_PROXY=x');
  });
});
