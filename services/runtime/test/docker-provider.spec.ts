import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const volumes = new Set<string>();
const containers = new Set<string>();
const state = { failStart: false };
const created: any[] = [];
const notFound = () => Object.assign(new Error('nf'), { statusCode: 404 });

vi.mock('dockerode', () => ({
  default: class {
    getContainer(name: string) {
      return {
        inspect: async () => {
          if (!containers.has(name)) throw notFound();

          return { State: { Running: false } };
        },
        start: async () => {
          if (state.failStart) {
            state.failStart = false;
            throw new Error('start failed');
          }
        },
        remove: async () => {
          if (!containers.delete(name)) throw notFound();
        },
      };
    }
    getVolume(name: string) {
      return {
        inspect: async () => {
          if (!volumes.has(name)) throw notFound();
        },
        remove: async () => {
          if (!volumes.delete(name)) throw notFound();
        },
      };
    }
    getNetwork() {
      return { remove: async () => undefined };
    }
    async createNetwork() {}
    async createContainer(cfg: any) {
      created.push(cfg);
      containers.add(cfg.name);
      volumes.add(cfg.HostConfig.Mounts[0].Source);
    }
  },
}));

const { DockerProvider, execDuplex } = await import('../src/docker-provider.js');
const spec = { id: 'abc', owner: 'o', chatId: 'c', image: 'img', cpus: 1, memoryBytes: 1, pidsLimit: 1 };

describe('DockerProvider.ensure (fake docker)', () => {
  beforeEach(() => {
    volumes.clear();
    containers.clear();
    state.failStart = false;
  });

  it('reports a new volume once, and again after a start failure that followed the create', async () => {
    const p = new DockerProvider('/x');
    state.failStart = true;

    await expect(p.ensure(spec)).rejects.toThrow('start failed');
    expect(await p.ensure(spec)).toEqual({ createdVolume: true });
    expect(await p.ensure(spec)).toEqual({ createdVolume: false });
  });

  it('gives every sandbox container the configured env (proxy variables)', async () => {
    created.length = 0;
    const p = new DockerProvider('/x', { env: { HTTPS_PROXY: 'http://10.0.0.9:3128' } });

    await p.ensure(spec);

    expect(created[0].Env).toContain('HTTPS_PROXY=http://10.0.0.9:3128');
  });
});

describe('execDuplex', () => {
  it('closes when the far end hangs up, so a keep-alive pool drops it instead of reusing a dead tunnel', async () => {
    const raw = new PassThrough();
    const docker = {
      getContainer: () => ({ exec: async () => ({ start: async () => raw }) }),
      modem: { demuxStream: (stream: PassThrough, out: PassThrough) => stream.on('data', (c) => out.write(c)) },
    };

    // Idle like a pooled socket: nobody is reading it when the app closes the connection.
    const tunnel = await execDuplex(docker as any, 'c', ['socat']);
    const closed = new Promise((resolve) => tunnel.on('close', resolve));
    raw.end();

    await expect(Promise.race([closed, new Promise((r) => setTimeout(r, 200, 'still open'))])).resolves.toBeUndefined();
  });
});
