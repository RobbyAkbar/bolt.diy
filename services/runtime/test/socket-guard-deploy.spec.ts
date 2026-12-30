import http from 'node:http';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DATABASE_IMAGES, EDGE_IMAGE } from '../src/deploy-target.js';
import { createGuard, listenGuard, policyFromEnv, type GuardPolicy } from '../src/socket-guard.js';

const dir = mkdtempSync(join(tmpdir(), 'guardd-'));
let counter = 0;

const deployPolicy: GuardPolicy = { mode: 'deploy', image: 'bolt-sandbox:latest' };

const appHost = (name: string) => ({
  NanoCpus: 5e8,
  Memory: 512 * 1024 * 1024,
  PidsLimit: 256,
  Init: true,
  RestartPolicy: { Name: 'unless-stopped' },
  NetworkMode: `bolt-app-${name}`,
  Mounts: [{ Type: 'volume', Source: `bolt-app-${name}-data`, Target: '/data' }],
});
const appBody = (name: string) => ({
  Image: `bolt-app-${name}:1700000000`,
  Env: ['A=b'],
  Labels: { 'bolt.app': name },
  HostConfig: appHost(name),
});
const dbBody = (name: string, image: string) => ({
  Image: image,
  HostConfig: {
    RestartPolicy: { Name: 'unless-stopped' },
    NetworkMode: `bolt-app-${name}`,
    Mounts: [{ Type: 'volume', Source: `bolt-db-${name}-data`, Target: '/var/lib/postgresql/data' }],
  },
});
const edgeBody = () => ({ Image: EDGE_IMAGE, Cmd: ['sleep', 'infinity'], HostConfig: { Init: true } });

/** Runs `fn` against a guard in front of a fake daemon that answers 201 and counts the bytes it receives. */
async function withGuard<T>(
  policy: GuardPolicy,
  fn: (call: (method: string, path: string, body?: unknown | Buffer) => Promise<number>, received: () => number) => Promise<T>,
) {
  const id = counter++;
  const upstreamPath = join(dir, `u${id}.sock`);
  const guardPath = join(dir, `g${id}.sock`);
  let bytes = 0;
  const upstream = http.createServer((req, res) => {
    req.on('data', (c) => (bytes += c.length));
    req.on('end', () => res.writeHead(201).end('{}'));
  });
  await new Promise<void>((r) => upstream.listen(upstreamPath, r));
  const guard = createGuard(upstreamPath, policy);
  await listenGuard(guard, guardPath);

  const call = (method: string, path: string, body?: unknown) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath: guardPath, method, path, headers: { 'content-type': path.startsWith('/build') ? 'application/x-tar' : 'application/json' } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });

  try {
    return await fn(call, () => bytes);
  } finally {
    guard.closeAllConnections();
    upstream.closeAllConnections();
    await new Promise((r) => guard.close(r));
    await new Promise((r) => upstream.close(r));
  }
}

const guardSays = (method: string, path: string, body: unknown, policy: GuardPolicy) =>
  withGuard(policy, async (call) => ((await call(method, path, body)) === 201 ? 'pass' : 'deny'));

const withHost = (change: object) => ({ ...appBody('todo'), HostConfig: { ...appHost('todo'), ...change } });

describe('socket guard, deploy mode', () => {
  it.each([
    ['POST', '/v1.47/containers/create?name=bolt-app-todo-1700000000', appBody('todo'), 'pass'],
    ['POST', '/containers/create?name=bolt-db-todo', dbBody('todo', 'postgres:16-alpine'), 'pass'],
    ['POST', '/containers/create?name=bolt-apps-edge', edgeBody(), 'pass'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ Privileged: true }), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ Binds: ['/:/host'] }), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ NetworkMode: 'host' }), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ NetworkMode: 'bolt-app-other' }), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ Runtime: 'runc' }), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ PortBindings: { '80/tcp': [{ HostPort: '80' }] } }), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ SecurityOpt: ['seccomp=unconfined'] }), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ Mounts: [{ Type: 'bind', Source: '/', Target: '/h' }] }), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', withHost({ Mounts: [{ Type: 'volume', Source: 'bolt-app-other-data', Target: '/d' }] }), 'deny'],
    ['POST', '/containers/create?name=bolt-sb-x', appBody('todo'), 'deny'],
    ['POST', '/containers/create?name=bolt-app-todo-1', { ...appBody('todo'), Image: 'alpine' }, 'deny'],
    ['POST', '/containers/create?name=bolt-db-todo', dbBody('todo', 'alpine:3'), 'deny'],
    ['POST', '/containers/create?name=bolt-apps-edge', { ...edgeBody(), HostConfig: { NetworkMode: 'host' } }, 'deny'],
    ['POST', '/images/create?fromImage=postgres&tag=16-alpine', undefined, 'pass'],
    ['POST', '/images/create?fromImage=mcr.microsoft.com%2Fmssql%2Fserver&tag=2022-latest', undefined, 'pass'],
    ['POST', '/images/create?fromImage=alpine&tag=latest', undefined, 'deny'],
    ['POST', '/build?t=bolt-app-todo:1700000000&version=2', undefined, 'pass'],
    ['POST', `/build?t=${EDGE_IMAGE}&version=2`, undefined, 'pass'],
    ['POST', '/build?t=evil:1', undefined, 'deny'],
    ['POST', '/build?t=bolt-app-todo:1&networkmode=host', undefined, 'deny'],
    ['POST', '/build?t=bolt-app-todo:1&extrahosts=a:1.2.3.4', undefined, 'deny'],
    ['POST', '/build?t=bolt-app-todo:1&remote=https://example.com/x.git', undefined, 'deny'],
    ['POST', '/networks/create', { Name: 'bolt-app-todo', Driver: 'bridge', Labels: { 'bolt.app': 'todo' } }, 'pass'],
    ['POST', '/networks/create', { Name: 'bolt-sb-todo', Driver: 'bridge' }, 'deny'],
    ['POST', '/networks/create', { Name: 'bolt-app-todo', Driver: 'macvlan' }, 'deny'],
    ['POST', '/networks/bolt-app-todo/connect', { Container: 'bolt-apps-edge' }, 'pass'],
    ['POST', '/networks/bolt-app-todo/disconnect', { Container: 'bolt-apps-edge', Force: true }, 'pass'],
    ['POST', '/networks/abc/connect', { Container: 'bolt-app-todo-1' }, 'deny'],
    ['GET', '/networks/bolt-app-todo', undefined, 'pass'],
    ['DELETE', '/networks/bolt-app-todo', undefined, 'pass'],
    ['POST', '/containers/abc/rename?name=bolt-app-todo.3000', undefined, 'pass'],
    ['POST', '/containers/abc/rename?name=evil', undefined, 'deny'],
    ['POST', '/containers/abc/exec', { Cmd: ['sh'], AttachStdout: true }, 'pass'],
    ['POST', '/containers/abc/exec', { Cmd: ['sh'], Privileged: true }, 'deny'],
    ['GET', '/exec/abc/json', undefined, 'pass'],
    ['GET', '/containers/json?all=1&filters=%7B%7D', undefined, 'pass'],
    ['GET', '/containers/abc/logs?stdout=1&tail=40', undefined, 'pass'],
    ['POST', '/containers/abc/start', undefined, 'pass'],
    ['DELETE', '/containers/abc?force=1', undefined, 'pass'],
    ['GET', '/images/json?filters=%7B%7D', undefined, 'pass'],
    ['GET', '/images/bolt-app-todo:1700000000/json', undefined, 'pass'],
    ['DELETE', '/images/bolt-app-todo:1700000000', undefined, 'pass'],
    ['DELETE', '/images/postgres:16-alpine', undefined, 'deny'],
    ['DELETE', '/volumes/bolt-db-todo-data?force=1', undefined, 'pass'],
    ['DELETE', '/volumes/caddy-data', undefined, 'deny'],
    ['GET', '/volumes/bolt-app-todo-data', undefined, 'pass'],
    ['POST', '/swarm/init', {}, 'deny'],
    ['GET', '/containers/abc/archive?path=/', undefined, 'deny'],
  ])('%s %s → %s', async (method, path, body, expected) => {
    expect(await guardSays(method, path, body, deployPolicy)).toBe(expected);
  });

  it('streams a build context larger than the JSON body limit', async () => {
    const size = 3 * 1024 * 1024;
    const status = await withGuard(deployPolicy, async (call, received) => {
      const code = await call('POST', '/build?t=bolt-app-todo:1&version=2', Buffer.alloc(size, 1));
      expect(received()).toBe(size);

      return code;
    });

    expect(status).toBe(201);
  });

  it('relays the build session upgrade, and refuses upgrades the deploy flow never makes', async () => {
    const rawPath = join(dir, 'raw.sock');
    const raw = net.createServer((socket) => {
      socket.once('data', () => socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n'));
      socket.on('data', (d) => socket.write(`echo:${d}`));
    });
    await new Promise<void>((r) => raw.listen(rawPath, r));
    const guard = createGuard(rawPath, deployPolicy);
    const guardPath = join(dir, 'raw-guard.sock');
    await listenGuard(guard, guardPath);

    const upgrade = (path: string) =>
      new Promise<number>((resolve) => {
        const req = http.request({ socketPath: guardPath, method: 'POST', path, headers: { Connection: 'Upgrade', Upgrade: 'h2c' } });
        req.on('upgrade', (res, socket) => {
          socket.destroy();
          resolve(res.statusCode!);
        });
        req.on('response', (res) => resolve(res.statusCode!));
        req.on('error', () => resolve(0));
        req.end();
      });

    expect(await upgrade('/session')).toBe(101);
    expect(await upgrade('/containers/abc/attach')).not.toBe(101);
    guard.closeAllConnections();
    await new Promise((r) => guard.close(r));
    raw.close();
  });

  it('keeps the sandbox policy unchanged by default', () => {
    expect(policyFromEnv({}).mode).toBe('sandbox');
    expect(policyFromEnv({ GUARD_MODE: 'deploy' }).mode).toBe('deploy');
    expect(() => policyFromEnv({ GUARD_MODE: 'deplo' })).toThrow('GUARD_MODE');
  });

  it('refuses sandbox-only routes in deploy mode and deploy routes in sandbox mode', async () => {
    expect(await guardSays('POST', '/exec/abc/resize', undefined, deployPolicy)).toBe('deny');
    expect(await guardSays('POST', '/build?t=bolt-app-todo:1', undefined, { mode: 'sandbox', image: 'x' })).toBe('deny');
  });

  it('DATABASE_IMAGES lists exactly the managed database images', () => {
    expect([...DATABASE_IMAGES].sort()).toEqual([
      'mariadb:11',
      'mcr.microsoft.com/mssql/server:2022-latest',
      'postgres:16-alpine',
    ]);
  });
});
