import http from 'node:http';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGuard, listenGuard, type GuardPolicy } from '../src/socket-guard.js';

const dir = mkdtempSync(join(tmpdir(), 'guardb-'));
let n = 0;
const deploy: GuardPolicy = { mode: 'deploy', image: 'x' };
const sandbox: GuardPolicy = { mode: 'sandbox', image: 'bolt-sandbox:latest', runtime: 'kata' };

afterEach(() => vi.restoreAllMocks());

/** The status the guard gives a request, against a daemon that answers 201 to everything it is asked. */
async function say(policy: GuardPolicy, method: string, path: string, body: string | undefined, ct = 'application/json') {
  const up = join(dir, `u${n}.sock`);
  const gp = join(dir, `g${n++}.sock`);
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(201).end('{}'));
  });
  await new Promise<void>((r) => upstream.listen(up, r));
  const guard = createGuard(up, policy);
  await listenGuard(guard, gp);
  const code = await new Promise<number>((resolve, reject) => {
    const req = http.request({ socketPath: gp, method, path, headers: { 'content-type': ct } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode!));
    });
    req.on('error', reject);
    req.end(body);
  });
  guard.closeAllConnections();
  upstream.closeAllConnections();
  guard.close();
  upstream.close();

  return code;
}

const app = (extra: object, top: object = {}) =>
  JSON.stringify({ Image: 'bolt-app-todo:1', ...top, HostConfig: { NetworkMode: 'bolt-app-todo', ...extra } });
const create = '/containers/create?name=bolt-app-todo-1';
const volume = { Type: 'volume', Source: 'bolt-app-todo-data', Target: '/h' };

describe('upgrade routes never tunnel to the daemon', () => {
  const smuggled =
    'POST /containers/create?name=evil HTTP/1.1\r\nHost: d\r\nContent-Type: application/json\r\nContent-Length: 36\r\n\r\n{"HostConfig":{"Binds":["/:/host"]}}';

  /** Writes `headers` + a pipelined create to the guard; returns what reached a daemon that answers `reply`. */
  async function tunnel(headers: string, reply: string) {
    const up = join(dir, `t${n}.sock`);
    const gp = join(dir, `tg${n++}.sock`);
    let seen = '';
    const daemon = net.createServer((s) => {
      s.on('data', (d) => {
        seen += d.toString();
        s.write(reply);
      });
    });
    await new Promise<void>((r) => daemon.listen(up, r));
    const guard = createGuard(up, deploy);
    await listenGuard(guard, gp);
    const c = net.connect(gp);
    let answered = '';
    c.on('data', (d) => (answered += d));
    c.on('error', () => undefined);
    c.write(headers + smuggled);
    await new Promise((r) => setTimeout(r, 300));
    c.destroy();
    guard.closeAllConnections();
    guard.close();
    daemon.close();

    return { seen, answered };
  }

  const failure = 'HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n';

  it('drops client bytes after a non-101 answer', async () => {
    const { seen } = await tunnel('POST /session HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: h2c\r\nContent-Length: 0\r\n\r\n', failure);

    expect(seen).not.toContain('containers/create');
  });

  it('drops them for an exec start the daemon refuses', async () => {
    const { seen } = await tunnel(
      'POST /exec/nope/start HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n',
      failure,
    );

    expect(seen).not.toContain('containers/create');
  });

  it('refuses a wrong Upgrade value without contacting the daemon', async () => {
    const { seen, answered } = await tunnel('POST /session HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: foo\r\nContent-Length: 0\r\n\r\n', failure);

    expect(seen).toBe('');
    expect(answered).toContain('403');
  });

  it('re-serializes a chunked upgrade request, so the daemon never sees the client framing', async () => {
    const { seen } = await tunnel(
      'POST /exec/abc/start HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
      failure,
    );

    expect(seen.toLowerCase()).not.toContain('transfer-encoding');
    expect(seen.toLowerCase()).toContain('content-length: 0');
    expect(seen).not.toContain('containers/create');
  });
});

describe('request bodies and options cannot be smuggled', () => {
  it.each([
    ['lower-case HostConfig keys (deploy)', deploy, create, app({ privileged: true, binds: ['/:/host'] })],
    ['a lower-case key beside the exact one', deploy, create, app({ Privileged: false, privileged: true })],
    ['lower-case HostConfig key (sandbox)', sandbox, '/containers/create?name=bolt-sb-a', JSON.stringify({ Image: 'bolt-sandbox:latest', HostConfig: { Runtime: 'kata', NetworkMode: 'bolt-sb-a', privileged: true } })],
    ['a lower-case exec privileged', deploy, '/containers/abc/exec', JSON.stringify({ Cmd: ['sh'], privileged: true })],
    ['a lower-case connect container', deploy, '/networks/x/connect', JSON.stringify({ Container: 'bolt-apps-edge', container: 'bolt-app-todo-1' })],
    ['a bind hidden in VolumeOptions.DriverConfig', deploy, create, app({ Mounts: [{ ...volume, VolumeOptions: { DriverConfig: { Name: 'local', Options: { type: 'none', o: 'bind', device: '/' } } } }] })],
    ['an unknown VolumeOptions key', sandbox, '/containers/create?name=bolt-sb-a', JSON.stringify({ Image: 'bolt-sandbox:latest', HostConfig: { Runtime: 'kata', NetworkMode: 'bolt-sb-a', Mounts: [{ Type: 'volume', Source: 'bolt-sb-a-home', Target: '/h', VolumeOptions: { Subpath: '../x' } }] } })],
    ['BindOptions on a volume mount', deploy, create, app({ Mounts: [{ ...volume, BindOptions: { Propagation: 'shared' } }] })],
    ['TmpfsOptions on a volume mount', deploy, create, app({ Mounts: [{ ...volume, TmpfsOptions: { SizeBytes: 1 } }] })],
    ['an extra network via EndpointsConfig (deploy)', deploy, create, app({}, { NetworkingConfig: { EndpointsConfig: { 'bolt-app-todo': {}, 'bolt-app-other': {} } } })],
    ['an extra network via EndpointsConfig (sandbox)', sandbox, '/containers/create?name=bolt-sb-a', JSON.stringify({ Image: 'bolt-sandbox:latest', HostConfig: { Runtime: 'kata', NetworkMode: 'bolt-sb-a' }, NetworkingConfig: { EndpointsConfig: { 'bolt-sb-b': {} } } })],
    ['another network by NetworkID under its own name (sandbox)', sandbox, '/containers/create?name=bolt-sb-a', JSON.stringify({ Image: 'bolt-sandbox:latest', HostConfig: { Runtime: 'kata', NetworkMode: 'bolt-sb-a' }, NetworkingConfig: { EndpointsConfig: { 'bolt-sb-a': { NetworkID: 'bolt-sb-b' } } } })],
    ['another network by NetworkID under its own name (deploy)', deploy, create, app({}, { NetworkingConfig: { EndpointsConfig: { 'bolt-app-todo': { NetworkID: 'bolt-app-other' } } } })],
    ['endpoint settings of any kind', deploy, create, app({}, { NetworkingConfig: { EndpointsConfig: { 'bolt-app-todo': { Aliases: ['db'] } } } })],
    ['an EndpointsConfig network on the edge', deploy, '/containers/create?name=bolt-apps-edge', JSON.stringify({ Image: 'bolt-apps-edge:1', NetworkingConfig: { EndpointsConfig: { 'bolt-app-todo': {} } } })],
  ] as const)('refuses %s', async (_name, policy, path, body) => {
    expect(await say(policy, 'POST', path, body)).toBe(403);
  });

  it('still passes a plain app create and one naming its own network in EndpointsConfig', async () => {
    expect(await say(deploy, 'POST', create, app({ Mounts: [{ ...volume, VolumeOptions: { NoCopy: true, Labels: { a: 'b' } } }] }))).toBe(201);
    expect(await say(deploy, 'POST', create, app({}, { NetworkingConfig: { EndpointsConfig: { 'bolt-app-todo': {} } } }))).toBe(201);
  });

  it.each([
    ['/build?t=bolt-app-todo:1', 'networkmode=host&remote=https://example.com/c.tar', 'application/x-www-form-urlencoded'],
    ['/build?t=bolt-app-todo:1', '--x\r\n', 'multipart/form-data; boundary=x'],
    ['/build?t=bolt-app-todo:1', '{}', 'application/json'],
    ['/containers/create?name=bolt-app-todo-1', 'name=bolt-evil', 'application/x-www-form-urlencoded'],
    ['/containers/abc/start', 'x=1', 'multipart/form-data; boundary=x'],
  ])('refuses %s with content type %s', async (path, body, ct) => {
    expect(await say(deploy, 'POST', path, body, ct)).toBe(403);
    expect(await say(sandbox, 'POST', '/containers/abc/start', body, ct)).toBe(ct === 'application/json' ? 201 : 403);
  });

  it('passes a build with a tar content type', async () => {
    expect(await say(deploy, 'POST', '/build?t=bolt-app-todo:1', 'x', 'application/x-tar')).toBe(201);
    expect(await say(deploy, 'POST', '/build?t=bolt-app-todo:1', 'x', 'application/tar')).toBe(201);
  });

  it.each([
    '/build?t=bolt-app-todo:1&extrahosts=&extrahosts=a:1.2.3.4',
    '/build?t=bolt-app-todo:1&networkmode=&networkmode=host',
    '/build?t=bolt-app-todo:1&remote=&remote=https://example.com/x.git',
  ])('checks every value of a repeated build param: %s', async (path) => {
    expect(await say(deploy, 'POST', path, undefined, 'application/x-tar')).toBe(403);
  });

  it('logs what it refuses, never the body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await say(deploy, 'POST', '/swarm/init', '{"secret":"hunter2"}');

    expect(warn).toHaveBeenCalledWith('[guard] denied', 'POST', '/swarm/init', expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hunter2');
  });
});
