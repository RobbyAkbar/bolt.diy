import http from 'node:http';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGuard, listenGuard } from '../src/socket-guard.js';

const dir = mkdtempSync(join(tmpdir(), 'guard-'));
const upstreamPath = join(dir, 'upstream.sock');
const guardPath = join(dir, 'guard.sock');

const sandbox = {
  Image: 'bolt-sandbox:latest',
  HostConfig: {
    Runtime: 'kata',
    Privileged: false,
    SecurityOpt: ['no-new-privileges'],
    CapDrop: ['NET_RAW'],
    Init: true,
    Mounts: [{ Type: 'volume', Source: 'bolt-sb-abc-home', Target: '/home/project' }],
    NetworkMode: 'bolt-sb-abc',
  },
};

function call(method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ socketPath: guardPath, method, path, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe('socket guard', () => {
  let upstream: http.Server;
  let guard: http.Server;
  let seen: { method?: string; url?: string; body: string }[];

  beforeEach(async () => {
    seen = [];
    upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        res.writeHead(201, { 'content-type': 'application/json' }).end('{"Id":"x"}');
      });
    });
    await new Promise<void>((r) => upstream.listen(upstreamPath, r));
    guard = createGuard(upstreamPath, { mode: 'sandbox', image: 'bolt-sandbox:latest', runtime: 'kata' });
    await listenGuard(guard, guardPath);
  });

  afterEach(async () => {
    guard.closeAllConnections();
    upstream.closeAllConnections();
    await new Promise((r) => guard.close(r));
    await new Promise((r) => upstream.close(r));
  });

  it('forwards a well-formed sandbox container unchanged, with or without an API version prefix', async () => {
    const res = await call('POST', '/v1.47/containers/create?name=bolt-sb-abc', sandbox);

    expect(res.status).toBe(201);
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0].body)).toEqual(sandbox);
  });

  it.each([
    ['a privileged container', { HostConfig: { ...sandbox.HostConfig, Privileged: true } }],
    ['a host bind mount', { HostConfig: { ...sandbox.HostConfig, Binds: ['/:/host'] } }],
    ['a bind via Mounts', { HostConfig: { ...sandbox.HostConfig, Mounts: [{ Type: 'bind', Source: '/', Target: '/h' }] } }],
    ['another volume', { HostConfig: { ...sandbox.HostConfig, Mounts: [{ Type: 'volume', Source: 'caddy-data', Target: '/d' }] } }],
    ["another sandbox's volume", { HostConfig: { ...sandbox.HostConfig, Mounts: [{ Type: 'volume', Source: 'bolt-sb-other-home', Target: '/home/project' }] } }],
    ["another sandbox's volume beside its own", { HostConfig: { ...sandbox.HostConfig, Mounts: [sandbox.HostConfig.Mounts[0], { Type: 'volume', Source: 'bolt-sb-other-home', Target: '/x' }] } }],
    ["another sandbox's network", { HostConfig: { ...sandbox.HostConfig, NetworkMode: 'bolt-sb-other' } }],
    ["another sandbox's network via EndpointsConfig", { NetworkingConfig: { EndpointsConfig: { 'bolt-sb-other': {} } } }],
    ['a device', { HostConfig: { ...sandbox.HostConfig, Devices: [{ PathOnHost: '/dev/kvm' }] } }],
    ['added capabilities', { HostConfig: { ...sandbox.HostConfig, CapAdd: ['SYS_ADMIN'] } }],
    ['the host pid namespace', { HostConfig: { ...sandbox.HostConfig, PidMode: 'host' } }],
    ['host networking', { HostConfig: { ...sandbox.HostConfig, NetworkMode: 'host' } }],
    ['runc instead of kata', { HostConfig: { ...sandbox.HostConfig, Runtime: 'runc' } }],
    ['no runtime (daemon default)', { HostConfig: { ...sandbox.HostConfig, Runtime: undefined } }],
    ['seccomp disabled', { HostConfig: { ...sandbox.HostConfig, SecurityOpt: ['seccomp=unconfined'] } }],
    ['published ports', { HostConfig: { ...sandbox.HostConfig, PortBindings: { '22/tcp': [{ HostPort: '2222' }] } } }],
    ['another image', { Image: 'alpine' }],
  ])('refuses %s', async (_, change) => {
    const res = await call('POST', '/containers/create?name=bolt-sb-abc', { ...sandbox, ...change });

    expect(res.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('binds a name to the network and volume of its own id, whatever the id looks like', async () => {
    const create = (name: string, volume: string, network: string) =>
      call('POST', `/containers/create?name=${name}`, {
        ...sandbox,
        HostConfig: { ...sandbox.HostConfig, Mounts: [{ Type: 'volume', Source: volume, Target: '/home/project' }], NetworkMode: network },
      });

    expect((await create('bolt-sb-0123456789abcdef', 'bolt-sb-0123456789abcdef-home', 'bolt-sb-0123456789abcdef')).status).toBe(201);
    expect((await create('bolt-sb-old-id', 'bolt-sb-old-id-home', 'bolt-sb-old-id')).status).toBe(201);
    // A name that merely starts like another sandbox's does not get that sandbox's volume.
    expect((await create('bolt-sb-abc-home', 'bolt-sb-abc-home', 'bolt-sb-abc-home')).status).toBe(403);
    expect((await create('bolt-sb-abcd', 'bolt-sb-abc-home', 'bolt-sb-abcd')).status).toBe(403);
    expect(seen).toHaveLength(2);
  });

  it('refuses containers not named like sandboxes, privileged execs and unknown endpoints', async () => {
    expect((await call('POST', '/containers/create?name=caddy', sandbox)).status).toBe(403);
    expect((await call('POST', '/containers/bolt-sb-abc/exec', { Cmd: ['sh'], Privileged: true })).status).toBe(403);
    expect((await call('POST', '/build')).status).toBe(403);
    expect((await call('POST', '/images/create?fromImage=evil')).status).toBe(403);
    expect((await call('GET', '/containers/bolt-sb-abc/archive?path=/')).status).toBe(403);
    expect((await call('POST', '/networks/create', { Name: 'bolt-sb-abc', Driver: 'macvlan' })).status).toBe(403);
    expect((await call('POST', '/networks/create', { Name: 'evil', Driver: 'bridge' })).status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('passes the calls the provider makes', async () => {
    for (const [method, path, body] of [
      ['GET', '/_ping'],
      ['GET', '/containers/json?all=1'],
      ['GET', '/containers/bolt-sb-abc/json'],
      ['POST', '/containers/bolt-sb-abc/start'],
      ['POST', '/containers/bolt-sb-abc/exec', { Cmd: ['sh'], AttachStdout: true }],
      ['POST', '/exec/123/resize?h=24&w=80'],
      ['GET', '/exec/123/json'],
      ['POST', '/networks/create', { Name: 'bolt-sb-abc', Driver: 'bridge', Labels: { 'bolt.id': 'abc' } }],
      ['DELETE', '/networks/bolt-sb-abc'],
      ['GET', '/volumes/bolt-sb-abc-home'],
      ['DELETE', '/volumes/bolt-sb-abc-home'],
      ['DELETE', '/containers/bolt-sb-abc?force=true'],
      ['GET', '/images/bolt-sandbox:latest/json'],
    ] as const) {
      expect((await call(method, path, body)).status, `${method} ${path}`).toBe(201);
    }
  });

  describe('git helper containers', () => {
    const helper = { ...sandbox, Cmd: ['sleep', '900'] };
    const create = (host: object, name = 'bolt-sb-abc-git') =>
      call('POST', `/containers/create?name=${name}`, { ...helper, HostConfig: { ...sandbox.HostConfig, ...host } });

    it('allows its own network and exactly its own volume', async () => {
      expect((await create({})).status).toBe(201);
    });

    it.each([
      ['another sandbox volume', { Mounts: [{ Type: 'volume', Source: 'bolt-sb-other-home', Target: '/home/project' }] }],
      ['another sandbox network', { NetworkMode: 'bolt-sb-other' }],
      ['two mounts', { Mounts: [sandbox.HostConfig.Mounts[0], { Type: 'volume', Source: 'bolt-sb-abc-x', Target: '/x' }] }],
      ['no mount', { Mounts: [] }],
    ])('refuses %s', async (_, host) => {
      expect((await create(host)).status).toBe(403);
      expect(seen).toHaveLength(0);
    });

    it('logs the reason of a denied exec, never its body', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const res = await call('POST', '/containers/x/exec', { Cmd: ['sh'], Privileged: true, Env: ['T=secret'] });

        expect(res.status).toBe(403);
        expect(warn).toHaveBeenCalled();
        expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
        expect(res.body).not.toContain('secret');
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('relays the raw stream of an exec attach', async () => {
    // A raw upstream, like dockerd after the headers: answer 101, then echo what follows the 27-byte body.
    const rawPath = join(dir, 'raw.sock');
    let request = '';
    const raw = net.createServer((socket) => {
      let buffer = '';
      socket.on('data', (d) => {
        buffer += d;
        const end = buffer.indexOf('\r\n\r\n');

        if (end !== -1 && !request) {
          request = buffer.slice(0, end);
          socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
        }

        if (request && buffer.length > end + 4 + 27) {
          socket.write(`echo:${buffer.slice(end + 4 + 27)}`);
          buffer = buffer.slice(0, end + 4 + 27);
        }
      });
    });
    await new Promise<void>((r) => raw.listen(rawPath, r));
    const rawGuard = createGuard(rawPath, { mode: 'sandbox', image: 'bolt-sandbox:latest', runtime: 'kata' });
    const rawGuardPath = join(dir, 'raw-guard.sock');
    await listenGuard(rawGuard, rawGuardPath);

    const reply = await new Promise<string>((resolve, reject) => {
      const req = http.request({
        socketPath: rawGuardPath,
        method: 'POST',
        path: '/v1.47/exec/123/start',
        headers: { Connection: 'Upgrade', Upgrade: 'tcp', 'content-type': 'application/json', 'content-length': '27' },
      });
      req.on('upgrade', (res, socket) => {
        expect(res.statusCode).toBe(101);
        socket.write('hi');
        socket.once('data', (d) => {
          resolve(d.toString());
          socket.destroy();
        });
      });
      req.on('error', reject);
      req.end('{"Detach":false,"Tty":true}');
    });

    expect(reply).toBe('echo:hi');
    expect(request).toMatch(/^POST \/v1\.47\/exec\/123\/start HTTP\/1\.1/);
    rawGuard.closeAllConnections();
    await new Promise((r) => rawGuard.close(r));
    raw.close();
  });
});
