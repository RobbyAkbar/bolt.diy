import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Docker from 'dockerode';
import { describe, expect, it } from 'vitest';
import { EDGE_IMAGE } from '../src/deploy-target.js';
import { DockerProvider } from '../src/docker-provider.js';
import { createGuard, listenGuard, type GuardPolicy } from '../src/socket-guard.js';

/*
 * The real dockerode client through the guard: docker-modem sends the whole options object as the JSON body, so
 * `createContainer({ name })` and `rename({ name })` carry a lowercase `name` the guard must not refuse.
 */
const dir = mkdtempSync(join(tmpdir(), 'guardk-'));

let counter = 0;

async function withDocker<T>(policy: GuardPolicy, fn: (docker: Docker, seen: string[]) => Promise<T>) {
  const id = counter++;
  const upstreamPath = join(dir, `u${id}.sock`);
  const guardPath = join(dir, `g${id}.sock`);
  const seen: string[] = [];

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(`${req.method} ${(req.url ?? '').split('?')[0]}`);
      res
        .writeHead(req.url?.includes('/rename') ? 204 : req.method === 'GET' ? 200 : 201, {
          'content-type': 'application/json',
        })
        .end(req.url?.includes('/rename') ? undefined : JSON.stringify({ Id: 'abc123' }));
    });
  });
  await new Promise<void>((r) => upstream.listen(upstreamPath, r));

  const guard = createGuard(upstreamPath, policy);
  await listenGuard(guard, guardPath);

  try {
    return await fn(new Docker({ socketPath: guardPath }), seen);
  } finally {
    guard.closeAllConnections();
    upstream.closeAllConnections();
    await new Promise((r) => guard.close(r));
    await new Promise((r) => upstream.close(r));
  }
}

const sandbox: GuardPolicy = { mode: 'sandbox', image: 'bolt-sandbox:1.0.0' };
const deploy: GuardPolicy = { mode: 'deploy', image: 'bolt-sandbox:1.0.0' };

describe('guard with the real dockerode client', () => {
  it('sandbox mode: creates the sandbox network and container, never renames', async () => {
    await withDocker(sandbox, async (docker, seen) => {
      await docker.createNetwork({ Name: 'bolt-sb-abc', Driver: 'bridge', Labels: { 'bolt.id': 'abc' } });
      await docker.createContainer({
        name: 'bolt-sb-abc',
        Image: 'bolt-sandbox:1.0.0',
        Labels: { 'bolt.id': 'abc' },
        HostConfig: {
          Privileged: false,
          SecurityOpt: ['no-new-privileges'],
          Init: true,
          Mounts: [{ Type: 'volume', Source: 'bolt-sb-abc-home', Target: '/home/project' }],
          NetworkMode: 'bolt-sb-abc',
        },
      });
      await expect(docker.getContainer('abc123').rename({ name: 'bolt-sb-other' })).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(seen).toEqual(['POST /networks/create', 'POST /containers/create']);
    });
  });

  it('deploy mode: creates the app network, app, database and edge, and renames the app', async () => {
    await withDocker(deploy, async (docker, seen) => {
      await docker.createNetwork({ Name: 'bolt-app-todo', Driver: 'bridge', Labels: { 'bolt.app': 'todo' } });
      await docker.createContainer({
        name: 'bolt-app-todo-1700000000',
        Image: 'bolt-app-todo:1700000000',
        Labels: { 'bolt.app': 'todo' },
        HostConfig: {
          Init: true,
          RestartPolicy: { Name: 'unless-stopped' },
          NetworkMode: 'bolt-app-todo',
          Mounts: [{ Type: 'volume', Source: 'bolt-app-todo-data', Target: '/data' }],
        },
      });
      await docker.createContainer({
        name: 'bolt-db-todo',
        Image: 'postgres:16-alpine',
        HostConfig: {
          RestartPolicy: { Name: 'unless-stopped' },
          NetworkMode: 'bolt-app-todo',
          Mounts: [{ Type: 'volume', Source: 'bolt-db-todo-data', Target: '/var/lib/postgresql/data' }],
        },
      });
      await docker.createContainer({
        name: 'bolt-apps-edge',
        Image: EDGE_IMAGE,
        Cmd: ['sleep', 'infinity'],
        HostConfig: { Init: true, RestartPolicy: { Name: 'unless-stopped' } },
      });
      await docker.getContainer('abc123').rename({ name: 'bolt-app-todo.3000' });
      await docker.getNetwork('bolt-app-todo').inspect();
      expect(seen).toEqual([
        'POST /networks/create',
        'POST /containers/create',
        'POST /containers/create',
        'POST /containers/create',
        'POST /containers/abc123/rename',
        'GET /networks/bolt-app-todo',
      ]);
    });
  });

  it('still checks the query name and refuses other spellings of name', async () => {
    await withDocker(deploy, async (docker) => {
      await expect(docker.getContainer('abc123').rename({ name: 'evil' })).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        docker.createContainer({ NAME: 'bolt-apps-edge', name: 'bolt-apps-edge', Image: EDGE_IMAGE } as never),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        docker.createContainer({
          name: 'bolt-apps-edge',
          Image: EDGE_IMAGE,
          hostconfig: { Privileged: true },
        } as never),
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });
});

describe('the provider itself through the guard', () => {
  it('ensure() and helper() are let through as the provider sends them, for the ids the runtime accepts', async () => {
    const upstreamPath = join(dir, 'pu.sock');
    const guardPath = join(dir, 'pg.sock');
    const created = new Map<string, any>();

    // A daemon that knows only what was created through the guard.
    const upstream = http.createServer((req, res) => {
      let text = '';
      req.on('data', (c) => (text += c));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://d');
        const path = url.pathname.replace(/^\/v\d+\.\d+/, '');
        const json = (status: number, body: unknown) =>
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        const inspect = /^\/containers\/([^/]+)\/json$/.exec(path);

        if (req.method === 'POST' && path === '/containers/create') {
          created.set(url.searchParams.get('name')!, JSON.parse(text));

          return json(201, { Id: url.searchParams.get('name') });
        }

        if (inspect && created.has(inspect[1])) {
          return json(200, { State: { Running: false }, Config: { Image: created.get(inspect[1]).Image } });
        }

        if (req.method === 'GET' || req.method === 'DELETE') {
          return json(404, { message: 'no such thing' });
        }

        return json(req.method === 'POST' && path.endsWith('/start') ? 204 : 201, {});
      });
    });
    await new Promise<void>((r) => upstream.listen(upstreamPath, r));

    const guard = createGuard(upstreamPath, { mode: 'sandbox', image: 'bolt-sandbox:1.0.0', runtime: 'kata' });
    await listenGuard(guard, guardPath);

    try {
      const provider = new DockerProvider(guardPath, { ociRuntime: 'kata', env: { HTTP_PROXY: 'http://p' } });
      const id = '0123456789abcdef';

      await provider.ensure({ id, owner: 'u', chatId: 'c', image: 'bolt-sandbox:1.0.0', cpus: 1, memoryBytes: 2 ** 30, pidsLimit: 256 });
      await (await provider.helper(id)).remove();

      expect([...created.keys()]).toEqual([`bolt-sb-${id}`, `bolt-sb-${id}-git`]);

      for (const body of created.values()) {
        expect(body.HostConfig.NetworkMode).toBe(`bolt-sb-${id}`);
        expect(body.HostConfig.Mounts.map((m: any) => m.Source)).toEqual([`bolt-sb-${id}-home`]);
      }
    } finally {
      guard.closeAllConnections();
      upstream.closeAllConnections();
      await new Promise((r) => guard.close(r));
      await new Promise((r) => upstream.close(r));
    }
  });
});
