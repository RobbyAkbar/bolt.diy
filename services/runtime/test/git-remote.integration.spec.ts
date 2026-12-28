import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { runGit } from '../src/git-ops.js';
import { runRemote } from '../src/git-remote.js';
import type { ExecSession, SandboxSpec } from '../src/provider.js';
import { IMAGE, buildSandboxImage, docker, itDocker, socketPath, testProvider } from './helpers.js';

const id = `t${Date.now().toString(36)}`;
const spec: SandboxSpec = { id, owner: 'tester', chatId: 'chat-1', image: IMAGE, cpus: 1, memoryBytes: 1536 * 1024 * 1024, pidsLimit: 512 };
const TOKEN = 'glpat-integration-t0ken';
const AUTHOR = { name: 'Ana', email: 'ana@x' };
const serverName = `bolt-sb-${id}-gitsrv`;

async function collect(session: ExecSession) {
  let out = '';
  session.onData((chunk) => (out += Buffer.from(chunk).toString('utf8')));

  return { code: await session.exit, out };
}

describe.skipIf(!socketPath)('remote git through a real helper container', () => {
  const provider = testProvider();
  const d = docker();
  let url = '';

  // The test server runs in a second container of the sandbox image on the sandbox's network (no Docker DNS name: its IP).
  const inServer = async (argv: string[], stdin?: string) => {
    const exec = await d.getContainer(serverName).exec({ Cmd: argv, AttachStdout: true, AttachStderr: true, AttachStdin: stdin !== undefined });
    const stream = await exec.start({ hijack: true, stdin: stdin !== undefined });
    let out = '';

    return new Promise<string>((resolve, reject) => {
      d.modem.demuxStream(stream, { write: (c: Buffer) => (out += c.toString()) } as any, process.stderr);
      stream.on('end', async () => ((await exec.inspect()).ExitCode === 0 ? resolve(out) : reject(new Error(out))));

      if (stdin !== undefined) {
        stream.end(stdin);
      }
    });
  };

  beforeAll(async () => {
    await buildSandboxImage();
    await provider.ensure(spec);

    const server = await d.createContainer({
      name: serverName,
      Image: IMAGE,
      Cmd: ['sleep', '900'],
      HostConfig: { NetworkMode: `bolt-sb-${id}`, Init: true },
    });
    await server.start();
    await inServer(['sh', '-c', 'cat > /tmp/git-http-server.ts'], readFileSync(new URL('./git-http-server.ts', import.meta.url), 'utf8'));
    await inServer(
      ['sh', '-c', 'cat > /tmp/main.ts'],
      `import { startGitServer } from './git-http-server.ts';
const s = await startGitServer({ root: '/srv', user: 'oauth2', token: process.env.TOKEN!, host: '0.0.0.0' });
console.log('LISTENING ' + s.url);
`,
    );
    await inServer([
      'sh', '-c',
      'set -e; git init -q --bare -b main /srv/repo.git; git init -q -b main /tmp/seed; cd /tmp/seed; echo a > a.txt; git add a.txt;' +
        ' git -c user.name=T -c user.email=t@x commit -qm seed; git push -q /srv/repo.git main',
    ]);

    // Not awaited to its end: the server keeps running in this exec.
    const exec = await server.exec({
      Cmd: ['node', '--experimental-strip-types', '/tmp/main.ts'],
      Env: [`TOKEN=${TOKEN}`],
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    const port = await new Promise<string>((resolve) => {
      let out = '';
      d.modem.demuxStream(stream, { write: (c: Buffer) => ((out += c.toString()), /LISTENING http:\/\/[^:]+:(\d+)/.exec(out) && resolve(/:(\d+)\s/.exec(out)![1])) } as any, process.stderr);
    });
    const ip = (await server.inspect()).NetworkSettings.Networks[`bolt-sb-${id}`].IPAddress;
    url = `http://${ip}:${port}/repo.git`;
  }, 600_000);

  afterAll(async () => {
    await d.getContainer(serverName).remove({ force: true }).catch(() => undefined);
    await provider.destroy(id, { removeVolume: true });
  });

  itDocker('clone → commit → push round trip; the token is never in a container Env or on the volume', async () => {
    const remote = { url, authHeader: `Authorization: Basic ${Buffer.from(`oauth2:${TOKEN}`).toString('base64')}` };
    const envs: string[][] = [];
    // Records the helper's own Env while it exists.
    const watched = {
      exec: provider.exec.bind(provider),
      helper: async (sid: string) => {
        const helper = await provider.helper(sid);
        envs.push((await d.getContainer(`bolt-sb-${sid}-git`).inspect()).Config.Env ?? []);
        return helper;
      },
    };

    const cloned = await runRemote(watched, id, { op: 'clone', remote, base: 'main' }).catch((error) => {
      // If the helper cannot reach the server container by bridge IP on this host, this is where it shows.
      throw new Error(`clone against ${url} failed: ${error.message}`);
    });
    expect(cloned).toMatchObject({ op: 'clone' });

    await runGit(provider, id, { op: 'branch', name: 'rakit/demo/1', base: 'main' });
    await collect(await provider.exec(id, ['sh', '-c', 'echo c > /home/project/c.txt']));
    const committed = (await runGit(provider, id, { op: 'commit', message: 'c', author: AUTHOR })) as any;
    const pushed = await runRemote(watched, id, { op: 'push', remote, base: 'main', branch: 'rakit/demo/1' });
    expect(pushed).toEqual({ op: 'push', head: committed.head });
    expect((await inServer(['git', '-C', '/srv/repo.git', 'rev-parse', 'rakit/demo/1'])).trim()).toBe(committed.head);

    const needles = [TOKEN, remote.authHeader.slice('Authorization: Basic '.length)];
    expect(envs).toHaveLength(2);

    for (const env of [...envs, (await d.getContainer(`bolt-sb-${id}`).inspect()).Config.Env ?? []]) {
      expect(needles.some((n) => env.join('\n').includes(n))).toBe(false);
    }

    for (const needle of needles) {
      expect((await collect(await provider.exec(id, ['grep', '-rqF', needle, '/home/project']))).code).toBe(1);
    }

    await expect(d.getContainer(`bolt-sb-${id}-git`).inspect()).rejects.toMatchObject({ statusCode: 404 });
  }, 600_000);
});
