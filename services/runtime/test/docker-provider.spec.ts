import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const volumes = new Set<string>();
const containers = new Set<string>();
const state = { failStart: false };
const created: any[] = [];
const removed: string[] = [];
const execs: { name: string; cmd: string[] }[] = [];
const notFound = () => Object.assign(new Error('nf'), { statusCode: 404 });

vi.mock('dockerode', () => ({
  default: class {
    getContainer(name: string) {
      return {
        inspect: async () => {
          if (!containers.has(name)) throw notFound();

          return { State: { Running: false }, Config: { Image: 'img' } };
        },
        start: async () => {
          if (state.failStart) {
            state.failStart = false;
            throw new Error('start failed');
          }
        },
        remove: async () => {
          removed.push(name);
          if (!containers.delete(name)) throw notFound();
        },
        exec: async (cfg: any) => {
          execs.push({ name, cmd: cfg.Cmd });

          return {
            start: async () => {
              const stream = new EventEmitter();
              setImmediate(() => stream.emit('end'));

              return stream;
            },
            inspect: async () => ({ Running: false, ExitCode: 0 }),
          };
        },
      };
    }
    modem = { demuxStream: () => undefined };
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

describe('DockerProvider.helper (fake docker)', () => {
  beforeEach(() => {
    volumes.clear();
    containers.clear();
    created.length = 0;
    removed.length = 0;
    execs.length = 0;
  });

  it('creates the git helper with exactly the pinned shape and no bolt.id label', async () => {
    const p = new DockerProvider('/x', { env: { HTTPS_PROXY: 'http://p:3128' } });
    containers.add('bolt-sb-abc');
    await p.helper('abc');

    expect(created).toEqual([
      {
        name: 'bolt-sb-abc-git',
        Image: 'img',
        Cmd: ['sleep', '900'],
        WorkingDir: '/home/project',
        Env: ['HTTPS_PROXY=http://p:3128'],
        Labels: { 'bolt.helper': 'abc' },
        HostConfig: {
          NanoCpus: 1e9,
          Memory: 512 * 1024 * 1024,
          PidsLimit: 256,
          Privileged: false,
          SecurityOpt: ['no-new-privileges'],
          CapDrop: ['NET_RAW', 'MKNOD', 'AUDIT_WRITE', 'SETFCAP', 'SYS_CHROOT'],
          Init: true,
          Mounts: [{ Type: 'volume', Source: 'bolt-sb-abc-home', Target: '/home/project' }],
          NetworkMode: 'bolt-sb-abc',
        },
      },
    ]);
  });

  it('sets the runtime only when the provider has one, and writes the resolver file only with dns', async () => {
    containers.add('bolt-sb-abc');
    await new DockerProvider('/x').helper('abc');
    expect(created[0].HostConfig).not.toHaveProperty('Runtime');
    expect(execs).toEqual([]);

    await new DockerProvider('/x', { ociRuntime: 'kata', dns: ['10.0.0.2'] }).helper('abc');
    expect(created[1].HostConfig.Runtime).toBe('kata');
    expect(execs.map((e) => e.name)).toEqual(['bolt-sb-abc-git']);
    expect(execs[0].cmd.join(' ')).toContain('/etc/resolv.conf');
  });

  it('force-removes a stale helper first, and carries no bolt.id label (the label list() filters on)', async () => {
    containers.add('bolt-sb-abc');
    containers.add('bolt-sb-abc-git');
    await new DockerProvider('/x').helper('abc');

    expect(removed).toEqual(['bolt-sb-abc-git']);
    expect(created[0].Labels).not.toHaveProperty('bolt.id');
  });

  it('destroy force-removes a left-behind helper before the volume, and ignores a missing one', async () => {
    containers.add('bolt-sb-abc');
    containers.add('bolt-sb-abc-git');
    volumes.add('bolt-sb-abc-home');
    await new DockerProvider('/x').destroy('abc', { removeVolume: true });

    expect(removed).toEqual(['bolt-sb-abc', 'bolt-sb-abc-git']);
    expect(containers.has('bolt-sb-abc-git')).toBe(false);
    expect(volumes.has('bolt-sb-abc-home')).toBe(false);
    await expect(new DockerProvider('/x').destroy('abc', { removeVolume: true })).resolves.toBeUndefined();
  });

  it('remove() swallows a 404', async () => {
    containers.add('bolt-sb-abc');
    const helper = await new DockerProvider('/x').helper('abc');
    containers.delete('bolt-sb-abc-git');

    await expect(helper.remove()).resolves.toBeUndefined();
  });
});
