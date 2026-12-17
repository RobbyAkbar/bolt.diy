import http from 'node:http';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Docker from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openBuildSession } from '../src/buildkit-session.js';
import { createGuard, listenGuard, type GuardPolicy } from '../src/socket-guard.js';

const dir = mkdtempSync(join(tmpdir(), 'guardr2-'));
let n = 0;
const deploy: GuardPolicy = { mode: 'deploy', image: 'x' };
const sandbox: GuardPolicy = { mode: 'sandbox', image: 'bolt-sandbox:latest', runtime: 'kata' };

afterEach(() => vi.restoreAllMocks());

async function say(policy: GuardPolicy, path: string, body: string) {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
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
    const req = http.request({ socketPath: gp, method: 'POST', path, headers: { 'content-type': 'application/json' } }, (res) => {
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

describe('exact duplicate keys (Go merges them, JSON.parse keeps the last)', () => {
  const create = '/containers/create?name=bolt-app-todo-1';
  const base = '"Image":"bolt-app-todo:1"';
  const net_ = '"NetworkMode":"bolt-app-todo"';
  const mount = '"Type":"volume","Source":"bolt-app-todo-data","Target":"/h"';
  const bind = '{"Name":"local","Options":{"type":"none","o":"bind","device":"/"}}';

  it.each([
    ['HostConfig', `{${base},"HostConfig":{"Privileged":true,"Binds":["/:/host"]},"HostConfig":{${net_}}}`],
    ['VolumeOptions', `{${base},"HostConfig":{${net_},"Mounts":[{${mount},"VolumeOptions":{"DriverConfig":${bind}},"VolumeOptions":{}}]}}`],
    ['EndpointsConfig', `{${base},"HostConfig":{${net_}},"NetworkingConfig":{"EndpointsConfig":{"bolt-app-other":{}},"EndpointsConfig":{}}}`],
    ['Labels', `{${base},"Labels":{"a":"1"},"Labels":{"a":"2"},"HostConfig":{${net_}}}`],
    ['a case-folded pair', `{${base},"HostConfig":{${net_},"Privileged":true,"privileged":false}}`],
    ['an escaped spelling', `{${base},"HostConfig":{${net_},"Privileged":true,"\\u0050rivileged":false}}`],
  ])('refuses a repeated %s', async (_name, body) => {
    expect(await say(deploy, create, body)).toBe(403);
  });

  it('refuses them in sandbox mode and in exec bodies', async () => {
    expect(await say(sandbox, '/containers/abc/exec', '{"Cmd":["sh"],"Privileged":true,"Privileged":false}')).toBe(403);
  });

  it('still passes a body whose nested objects reuse key names in different objects', async () => {
    const ok = `{${base},"Labels":{"Image":"x"},"HostConfig":{${net_},"Mounts":[{${mount}}]},"Env":["Image=1"]}`;
    expect(await say(deploy, create, ok)).toBe(201);
  });
});

describe('real dockerode sessions and streams through the guard', () => {
  it('opens the build session exactly as buildkit-session.ts dials it (chunked upgrade)', async () => {
    const up = join(dir, `s${n}.sock`);
    const gp = join(dir, `sg${n++}.sock`);
    let seen = '';
    const daemon = net.createServer((s) =>
      s.on('data', (d) => {
        seen += d;

        if (seen.includes('\r\n\r\n') && !s.writableEnded && !s.destroyed) {
          s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n');
        }
      }),
    );
    await new Promise<void>((r) => daemon.listen(up, r));
    const guard = createGuard(up, deploy);
    await listenGuard(guard, gp);

    const session = await openBuildSession(new Docker({ socketPath: gp }));
    session.close();
    guard.closeAllConnections();
    guard.close();
    daemon.close();

    expect(session.id).toBeTruthy();
    // Re-serialized for the daemon: sized body, no chunked framing.
    expect(seen).toMatch(/^POST \/session HTTP\/1\.1/);
    expect(seen.toLowerCase()).not.toContain('transfer-encoding');
    expect(seen.toLowerCase()).toContain('content-length: 0');
  });

  it('delivers the whole tail of an exec stream the daemon ends, to a slow client', async () => {
    const up = join(dir, `x${n}.sock`);
    const gp = join(dir, `xg${n++}.sock`);
    const size = 32 * 1024 * 1024;
    const daemon = net.createServer((s) =>
      s.once('data', () => {
        s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
        s.end(Buffer.alloc(size, 1));
      }),
    );
    await new Promise<void>((r) => daemon.listen(up, r));
    const guard = createGuard(up, deploy);
    await listenGuard(guard, gp);

    const got = await new Promise<number>((resolve) => {
      const c = net.connect(gp);
      let bytes = 0;
      let buffered = Buffer.alloc(0);
      let headerDone = false;
      c.write('POST /exec/abc/start HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}');
      c.pause();
      setTimeout(() => c.resume(), 500);
      c.on('data', (d: Buffer) => {
        if (headerDone) {
          bytes += d.length;

          return;
        }

        buffered = Buffer.concat([buffered, d]);
        const end = buffered.indexOf('\r\n\r\n');

        if (end >= 0) {
          headerDone = true;
          bytes += buffered.length - end - 4;
        }
      });
      c.on('close', () => resolve(bytes));
    });
    guard.close();
    daemon.close();

    expect(got).toBe(size);
  }, 30_000);
});

describe('upgraded connections do not leak', () => {
  it.each([
    ['end', false],
    ['destroy', false],
    ['end', true],
    ['destroy', true],
  ] as const)('the guard holds no connection after the client %ss (write after the daemon ended: %s)', async (how, writeAfter) => {
    const up = join(dir, `l${n}.sock`);
    const gp = join(dir, `lg${n++}.sock`);
    const daemon = net.createServer((s) =>
      s.once('data', () => {
        s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nbye');
        s.end();
      }),
    );
    await new Promise<void>((r) => daemon.listen(up, r));
    const guard = createGuard(up, deploy);
    await listenGuard(guard, gp);

    const c = net.connect({ path: gp, allowHalfOpen: true });
    c.on('data', () => undefined);
    c.on('error', () => undefined);
    c.write('POST /exec/abc/start HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n');
    await new Promise((r) => setTimeout(r, 150));

    if (writeAfter) {
      c.write('more');
    }

    await new Promise((r) => setTimeout(r, 100));
    c[how]();
    await new Promise((r) => setTimeout(r, 300));
    const open = await new Promise<number>((r) => guard.getConnections((_e, k) => r(k)));
    guard.closeAllConnections();
    guard.close();
    daemon.close();

    expect(open).toBe(0);
  });

  it('delivers a non-101 answer even though the daemon closes right after it', async () => {
    const up = join(dir, `r${n}.sock`);
    const gp = join(dir, `rg${n++}.sock`);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const daemon = net.createServer((s) =>
      s.once('data', () => s.end('HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n')),
    );
    await new Promise<void>((r) => daemon.listen(up, r));
    const guard = createGuard(up, deploy);
    await listenGuard(guard, gp);

    const reply = await new Promise<string>((resolve) => {
      const c = net.connect(gp);
      let text = '';
      c.on('data', (d) => (text += d));
      c.on('close', () => resolve(text));
      c.on('error', () => resolve(text));
      c.write('POST /session HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: h2c\r\nContent-Length: 0\r\n\r\n');
    });
    guard.closeAllConnections();
    guard.close();
    daemon.close();

    expect(reply).toContain('500 Internal Server Error');
  });
});
