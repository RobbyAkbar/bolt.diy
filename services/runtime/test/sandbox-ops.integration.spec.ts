import { afterAll, beforeAll, describe, expect } from 'vitest';
import { DockerProvider } from '../src/docker-provider.js';
import { createSandboxOps } from '../src/sandbox-ops.js';
import { IMAGE, buildSandboxImage, itDocker, socketPath, until } from './helpers.js';

const id = `o${Date.now().toString(36)}`;

describe.skipIf(!socketPath)('sandboxOps', () => {
  const provider = new DockerProvider(socketPath!);
  const ops = createSandboxOps(provider, id);

  beforeAll(async () => {
    await buildSandboxImage();
    await provider.ensure({
      id,
      owner: 't',
      chatId: 'c',
      image: IMAGE,
      cpus: 1,
      memoryBytes: 512 * 1024 * 1024,
      pidsLimit: 256,
    });
  });

  afterAll(() => provider.destroy(id, { removeVolume: true }));

  itDocker('round-trips binary content', async () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    await ops.writeFile('bin.dat', bytes);

    expect(Buffer.from(await ops.readFile('bin.dat')).equals(Buffer.from(bytes))).toBe(true);
  });

  itDocker('handles names with spaces and quotes', async () => {
    await ops.mkdir('dir', true);
    await ops.writeFile('dir/a b "c".txt', new TextEncoder().encode('x'));

    expect(await ops.readdir('dir')).toEqual([{ name: 'a b "c".txt', type: 'file' }]);
  });

  itDocker('reports ENOENT and refuses paths outside the project', async () => {
    await expect(ops.readFile('missing')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(ops.readFile('../../etc/passwd')).rejects.toThrow(/inside/);
  });

  itDocker('mkdir -p and recursive rm', async () => {
    await ops.mkdir('x/y/z', true);
    await ops.rm('x', { recursive: true });

    expect((await ops.readdir('.')).map((e) => e.name)).not.toContain('x');
  });

  itDocker('watch reports project changes but not node_modules', async () => {
    const events: { type: string; path: string }[] = [];
    const stop = ops.watch((batch) => events.push(...batch));
    await new Promise((r) => setTimeout(r, 1000));

    await ops.mkdir('node_modules', true);
    await ops.writeFile('node_modules/q.js', new TextEncoder().encode('1'));
    await ops.writeFile('w.txt', new TextEncoder().encode('hello'));
    await until(() => events.some((e) => e.path === '/home/project/w.txt'), 3000);
    stop();

    expect(events.some((e) => e.path.includes('node_modules'))).toBe(false);
  });

  itDocker('watchPorts reports a server opening and closing', async () => {
    const seen: string[] = [];
    const stop = ops.watchPorts((port, state) => seen.push(`${port}:${state}`));
    const server = await provider.exec(id, ['python3', '-m', 'http.server', '8123']);
    await until(() => seen.includes('8123:open'), 5000);
    await server.kill();
    await until(() => seen.includes('8123:close'), 5000);
    stop();
  });
});

describe.skipIf(!socketPath)('sandboxOps limits', () => {
  const provider = new DockerProvider(socketPath!);
  const lid = `l${Date.now().toString(36)}`;
  const ops = createSandboxOps(provider, lid, { maxReadBytes: 1024 });

  beforeAll(async () => {
    await buildSandboxImage();
    await provider.ensure({
      id: lid,
      owner: 't',
      chatId: 'c',
      image: IMAGE,
      cpus: 1,
      memoryBytes: 256 * 1024 * 1024,
      pidsLimit: 128,
    });
  });

  afterAll(() => provider.destroy(lid, { removeVolume: true }));

  itDocker('refuses to read past the limit, even through a symlink to /dev/zero', async () => {
    await (
      await provider.exec(lid, ['ln', '-sf', '/dev/zero', '/home/project/z'])
    ).exit;

    await expect(ops.readFile('z')).rejects.toMatchObject({ code: 'EFBIG' });
  });
});
