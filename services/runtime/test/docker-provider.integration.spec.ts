import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecSession, SandboxSpec } from '../src/provider.js';
import { IMAGE, buildSandboxImage, docker, itDocker, ociRuntime, sandboxDns, socketPath, testProvider, until } from './helpers.js';
import { readFileSync } from 'node:fs';

const id = `t${Date.now().toString(36)}`;
const spec: SandboxSpec = {
  id,
  owner: 'tester',
  chatId: 'chat-1',
  image: IMAGE,
  cpus: 1,
  memoryBytes: 1536 * 1024 * 1024,
  pidsLimit: 512,
};

async function collect(session: ExecSession) {
  let out = '';
  session.onData((chunk) => (out += Buffer.from(chunk).toString('utf8')));

  const code = await session.exit;

  return { out: () => out, code };
}

describe.skipIf(!socketPath)('DockerProvider', () => {
  const provider = testProvider();

  beforeAll(async () => {
    await buildSandboxImage();
    await provider.ensure(spec);
  });

  afterAll(() => provider.destroy(id, { removeVolume: true }));

  itDocker('creates a labelled, resource-limited container with only the project volume mounted', async () => {
    expect(await provider.list()).toContainEqual({ id, owner: 'tester', chatId: 'chat-1', running: true });

    const info = await docker().getContainer(`bolt-sb-${id}`).inspect();

    expect(info.Config.Labels).toMatchObject({ 'bolt.owner': 'tester', 'bolt.chat': 'chat-1', 'bolt.id': id });
    expect(info.HostConfig.NanoCpus).toBe(1e9);
    expect(info.HostConfig.Memory).toBe(1536 * 1024 * 1024);
    expect(info.HostConfig.PidsLimit).toBe(512);
    expect(info.HostConfig.Privileged).toBe(false);
    // An init process reaps exited shells and tools; `sleep` as PID 1 would leave zombies behind.
    expect(info.HostConfig.Init).toBe(true);
    expect(info.HostConfig.Runtime).toBe(ociRuntime ?? 'runc');
    expect(info.HostConfig.SecurityOpt).toContain('no-new-privileges');
    expect(info.HostConfig.CapDrop).toEqual(expect.arrayContaining(['NET_RAW', 'MKNOD', 'AUDIT_WRITE']));
    expect(info.Mounts.map((m) => [m.Type, m.Name, m.Destination])).toEqual([
      ['volume', `bolt-sb-${id}-home`, '/home/project'],
    ]);
  });

  itDocker('dev tooling still works with the reduced capability set', async () => {
    // apt and pip chown files and switch users; that must keep working after the cap drop.
    const { out, code } = await collect(
      await provider.exec(id, ['sh', '-c', 'touch /tmp/c && chown nobody /tmp/c && su -s /bin/sh nobody -c id']),
    );

    expect(code).toBe(0);
    expect(out()).toContain('nobody');
  });

  it.skipIf(!socketPath || ociRuntime !== 'kata')('runs on its own kernel under Kata', async () => {
    const { out } = await collect(await provider.exec(id, ['uname', '-r']));
    const hostKernel = readFileSync('/proc/sys/kernel/osrelease', 'utf8').trim();

    expect(out().trim()).not.toBe(hostKernel);

    const kvm = await collect(await provider.exec(id, ['sh', '-c', 'test -e /dev/kvm']));
    expect(kvm.code).not.toBe(0);
  });

  itDocker('resolves public names (package registries)', async () => {
    const { out, code } = await collect(await provider.exec(id, ['getent', 'ahostsv4', 'registry.npmjs.org']));

    expect(code).toBe(0);
    expect(out()).toMatch(/\d+\.\d+\.\d+\.\d+/);
  });

  it.runIf(Boolean(socketPath && sandboxDns))('uses only the configured resolvers, without host search domains', async () => {
    const { out } = await collect(await provider.exec(id, ['cat', '/etc/resolv.conf']));

    expect(out()).not.toContain('127.0.0.11');
    expect(out()).not.toContain('search');
    sandboxDns!.forEach((ns) => expect(out()).toContain(`nameserver ${ns}`));
  });

  itDocker('exec merges stdout and stderr and reports the exit code', async () => {
    const { out, code } = await collect(await provider.exec(id, ['sh', '-c', 'echo hi >&2; echo out; exit 3']));

    expect(code).toBe(3);
    expect(out()).toContain('hi');
    expect(out()).toContain('out');
  });

  itDocker('exec forwards stdin and closes it on end()', async () => {
    const session = await provider.exec(id, ['cat'], { stdin: true });
    const result = collect(session);
    session.write('abc');
    session.end();

    const { out, code } = await result;

    expect(code).toBe(0);
    expect(out()).toBe('abc');
  });

  itDocker('tty exec can be resized', async () => {
    const session = await provider.exec(id, ['bash', '-i'], { tty: true, stdin: true, cols: 80, rows: 24 });
    let out = '';
    session.onData((chunk) => (out += Buffer.from(chunk).toString('utf8')));
    await until(() => out.includes('\x1b]654;interactive\x07'));
    await session.resize(100, 40);
    session.write('stty size\n');
    await until(() => out.includes('40 100'));
    session.write('exit\n');

    expect(await session.exit).toBe(0);
  });

  itDocker('leaves no pid files behind for finished execs', async () => {
    for (let i = 0; i < 3; i++) {
      await collect(await provider.exec(id, ['true']));
    }

    const { out } = await collect(await provider.exec(id, ['sh', '-c', 'ls -A /tmp/.bolt-exec 2>/dev/null | wc -l']));

    // Only the pid file of the `ls` exec itself may exist.
    expect(Number(out().trim())).toBeLessThanOrEqual(1);
  });

  itDocker('a git helper shares the project volume, keeps exec env out of its Config, and is removed by remove()', async () => {
    const helper = await provider.helper(id);

    try {
      await collect(await helper.exec(['sh', '-c', 'echo from-helper > /home/project/helper.txt']));
      expect((await collect(await provider.exec(id, ['cat', '/home/project/helper.txt']))).out().trim()).toBe('from-helper');

      expect((await collect(await helper.exec(['sh', '-c', 'echo $T'], { env: { T: 'x' } }))).out().trim()).toBe('x');

      const info = await docker().getContainer(`bolt-sb-${id}-git`).inspect();

      expect(info.Config.Env.some((e: string) => e.startsWith('T='))).toBe(false);
      expect(info.Config.Labels).not.toHaveProperty('bolt.id');
      expect(await provider.list()).toHaveLength(1);
    } finally {
      await helper.remove();
    }

    await expect(docker().getContainer(`bolt-sb-${id}-git`).inspect()).rejects.toMatchObject({ statusCode: 404 });
  });

  itDocker('gives every sandbox its own network', async () => {
    const info = await docker().getContainer(`bolt-sb-${id}`).inspect();

    expect(Object.keys(info.NetworkSettings.Networks)).toEqual([`bolt-sb-${id}`]);
  });

  itDocker('connect() opens a raw TCP stream to a port inside the sandbox', async () => {
    const server = await provider.exec(id, ['python3', '-m', 'http.server', '8125']);
    await new Promise((r) => setTimeout(r, 1500));

    const stream = await provider.connect(id, 8125);
    let response = '';
    stream.on('data', (chunk: Buffer) => (response += chunk.toString('utf8')));
    stream.write('GET / HTTP/1.0\r\n\r\n');
    await until(() => response.includes('HTTP/1.0 200'), 5000);
    stream.destroy();
    await server.kill();
  });

  itDocker('connect() also reaches servers that only listen on ::1 (Vite binds localhost that way)', async () => {
    const server = await provider.exec(id, ['python3', '-m', 'http.server', '8126', '--bind', '::1']);
    await new Promise((r) => setTimeout(r, 1500));

    const stream = await provider.connect(id, 8126);
    let response = '';
    stream.on('data', (chunk: Buffer) => (response += chunk.toString('utf8')));
    stream.write('GET / HTTP/1.0\r\n\r\n');
    await until(() => response.includes('HTTP/1.0 200'), 5000);
    stream.destroy();
    await server.kill();
  });

  itDocker('kill() ends a running process quickly', async () => {
    const session = await provider.exec(id, ['sleep', '100']);
    const started = Date.now();
    await new Promise((r) => setTimeout(r, 300));
    await session.kill();
    await session.exit;

    expect(Date.now() - started).toBeLessThan(5000);
  });

  itDocker('kill() also ends processes that left the tree with setsid or a double fork', async () => {
    const session = await provider.exec(id, ['sh', '-c', 'setsid sleep 301 & (sleep 302 &) ; sleep 100']);
    await new Promise((r) => setTimeout(r, 500));
    await session.kill();
    await session.exit;

    const { code } = await collect(await provider.exec(id, ['sh', '-c', 'pgrep -f "sleep 30[12]"']));
    expect(code).toBe(1);
  });

  itDocker('stop keeps the project volume; ensure restarts the same sandbox', async () => {
    await collect(await provider.exec(id, ['sh', '-c', 'echo kept > /home/project/x']));
    await provider.stop(id);

    const stopped = (await provider.list()).find((s) => s.id === id);
    expect(stopped).toMatchObject({ owner: 'tester', chatId: 'chat-1', running: false });
    // Stop time comes from Docker, so volume GC survives service restarts.
    expect(Math.abs(Date.now() - stopped!.stoppedAt!)).toBeLessThan(60_000);

    await provider.ensure(spec);

    const { out } = await collect(await provider.exec(id, ['cat', '/home/project/x']));

    expect(out()).toBe('kept\n');
  });

  itDocker('ensure reports a fresh volume only once, also after the container is removed without its volume', async () => {
    const fresh = { ...spec, id: `${id}f` };

    try {
      expect(await provider.ensure(fresh)).toEqual({ createdVolume: true });
      expect(await provider.ensure(fresh)).toEqual({ createdVolume: false });

      await provider.destroy(fresh.id);

      expect(await provider.ensure(fresh)).toEqual({ createdVolume: false });
    } finally {
      await provider.destroy(fresh.id, { removeVolume: true });
    }
  });
});

describe.skipIf(!socketPath)('DockerProvider isolation between sandboxes', () => {
  const provider = testProvider();
  const a = `ia${Date.now().toString(36)}`;
  const b = `ib${Date.now().toString(36)}`;
  const base = { owner: 'x', chatId: 'c', image: IMAGE, cpus: 1, memoryBytes: 256 * 1024 * 1024, pidsLimit: 128 };

  beforeAll(async () => {
    await buildSandboxImage();
    await provider.ensure({ ...base, id: a });
    await provider.ensure({ ...base, id: b });
  });

  afterAll(async () => {
    await provider.destroy(a, { removeVolume: true });
    await provider.destroy(b, { removeVolume: true });
  });

  itDocker("one sandbox cannot connect to another sandbox's server", async () => {
    const server = await provider.exec(a, ['python3', '-m', 'http.server', '8124']);
    const info = await docker().getContainer(`bolt-sb-${a}`).inspect();
    const ip = Object.values(info.NetworkSettings.Networks)[0].IPAddress;
    await new Promise((r) => setTimeout(r, 1000));

    const { code } = await collect(
      await provider.exec(b, ['python3', '-c', `import socket; socket.create_connection(("${ip}", 8124), timeout=3)`]),
    );
    await server.kill();

    expect(code).not.toBe(0);
  });
});
