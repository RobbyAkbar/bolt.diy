import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { DeployError, DeployTarget, EDGE_DOCKERFILE, EDGE_IMAGE } from '../src/deploy-target.js';

/** An app network as the daemon reports it. */
const appNetwork = (...subnets: string[]) => ({
  connect: async () => undefined,
  inspect: async () => ({ IPAM: { Config: subnets.map((subnet) => ({ Subnet: subnet })) } }),
});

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
      getNetwork: () => appNetwork('10.201.2.0/24'),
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

describe('DeployTarget build args', () => {
  it('gives them to the app image build, not to the edge build or the app container', async () => {
    const docker = offlineDocker([]);
    const target = new DeployTarget(docker as never, {
      env: { HTTPS_PROXY: 'http://10.0.0.9:3128' },
      buildArgs: { PACKAGE_FEED_IMAGE: 'rakit-feed-dotnet:1.0.0' },
    });
    const context = Readable.from([Buffer.from('x')]);
    docker.createContainer.mockImplementationOnce(async () => undefined as never); // the edge is created

    await target.deploy({ name: 'todo', owner: 'dev', context, env: {} }).catch(() => undefined);

    const [edge, app] = docker.buildImage.mock.calls.map((call: any[]) => call[1].buildargs);
    expect(edge).toEqual({ HTTPS_PROXY: 'http://10.0.0.9:3128' });
    expect(app).toEqual({ HTTPS_PROXY: 'http://10.0.0.9:3128', PACKAGE_FEED_IMAGE: 'rakit-feed-dotnet:1.0.0' });

    // The first container is the edge, the second the app.
    const [, [container]] = docker.createContainer.mock.calls as any[];
    expect(container.Env).toContain('HTTPS_PROXY=http://10.0.0.9:3128');
    expect(container.Env.join()).not.toContain('PACKAGE_FEED_IMAGE');
  });
});

/** A daemon with a given set of local images; containers listed in `containers` exist (stopped), others 404. */
function offlineDocker(images: string[], containers: string[] = []) {
  const notFound = () => Object.assign(new Error('no such'), { statusCode: 404 });
  const stream = new PassThrough();
  const docker = {
    ...fakeDocker(),
    pull: vi.fn(async () => {
      stream.end();

      return stream;
    }),
    buildImage: vi.fn(async () => {
      const progress = new PassThrough();
      progress.end(JSON.stringify({ aux: { ID: 'sha256:x' } }));

      return progress;
    }),
    getImage: (name: string) => ({
      inspect: async () => {
        if (!images.includes(name)) {
          throw notFound();
        }

        return { Config: {} };
      },
      remove: async () => undefined,
    }),
    getContainer: (name: string) => ({
      inspect: async () => {
        if (!containers.includes(name)) {
          throw notFound();
        }

        return { State: { Running: true }, Config: { Labels: {} } };
      },
      start: async () => undefined,
    }),
    createContainer: vi.fn(async () => {
      throw new Error('stop here');
    }),
    createNetwork: async () => undefined,
    getNetwork: () => appNetwork('10.201.2.0/24'),
    listNetworks: async () => [],
    listContainers: async () => [],
  };

  return docker;
}

const deployWithDb = (docker: ReturnType<typeof offlineDocker>) =>
  new DeployTarget(docker as never)
    .deploy({
      name: 'todo',
      owner: 'robby',
      context: Readable.from([Buffer.from('x')]),
      env: {},
      database: 'postgres',
    })
    .catch(() => undefined);

describe('DeployTarget proxy network', () => {
  const deployOn = async (network: object, env: Record<string, string> = {}) => {
    const base = offlineDocker([EDGE_IMAGE], ['bolt-apps-edge']);
    const removeImage = vi.fn(async () => undefined);
    const docker = {
      ...base,
      getImage: (name: string) => ({ ...base.getImage(name), remove: removeImage }),
      getNetwork: () => network,
    };

    const error = await new DeployTarget(docker as never)
      .deploy({ name: 'todo', owner: 'dev', context: Readable.from([Buffer.from('x')]), env })
      .catch((e: Error) => e);

    return { error: error as Error, create: docker.createContainer.mock.calls as any[], removeImage };
  };

  it('tells the app which network the identity headers come from, over its own .env', async () => {
    const { create } = await deployOn(appNetwork('fd00::/64', '10.201.2.0/24'), {
      ReverseProxy__KnownNetworks__0: '0.0.0.0/0',
    });

    expect(create[0][0].Env).toContain('ReverseProxy__KnownNetworks__0=10.201.2.0/24');
    expect(create[0][0].Env).not.toContain('ReverseProxy__KnownNetworks__0=0.0.0.0/0');
  });

  it.each([
    ['only IPv6', appNetwork('fd00::/64')],
    ['no IPAM config', { ...appNetwork(), inspect: async () => ({ IPAM: { Config: null } }) }],
  ])('refuses to deploy on a network without an IPv4 subnet (%s) and removes the image', async (_case, network) => {
    const { error, create, removeImage } = await deployOn(network);

    expect(error).toBeInstanceOf(DeployError);
    expect(error.message).toContain('bolt-app-todo');
    expect(create).toHaveLength(0);
    expect(removeImage).toHaveBeenCalledWith({ force: true });
  });
});

describe('DeployTarget offline images', () => {
  it('uses a managed database image that is already present without pulling', async () => {
    const docker = offlineDocker([EDGE_IMAGE, 'postgres:16-alpine'], [`bolt-apps-edge`]);
    await deployWithDb(docker);
    expect(docker.pull).not.toHaveBeenCalled();
  });

  it('pulls a database image only when it is missing', async () => {
    const docker = offlineDocker([EDGE_IMAGE], ['bolt-apps-edge']);
    await deployWithDb(docker);
    expect(docker.pull).toHaveBeenCalledWith('postgres:16-alpine');
  });

  it('never rebuilds the edge image when it is present', async () => {
    const docker = offlineDocker([EDGE_IMAGE]);
    await new DeployTarget(docker as never).ensureEdge().catch(() => undefined);
    expect(docker.buildImage).not.toHaveBeenCalled();
    expect(docker.createContainer).toHaveBeenCalled();
  });

  it('builds the edge image from EDGE_DOCKERFILE when it is missing', async () => {
    const docker = offlineDocker([]);
    await new DeployTarget(docker as never).ensureEdge().catch(() => undefined);
    expect(docker.buildImage).toHaveBeenCalled();
    expect(EDGE_DOCKERFILE).toBe('FROM alpine:3.20\nRUN apk add --no-cache socat');
  });
});
