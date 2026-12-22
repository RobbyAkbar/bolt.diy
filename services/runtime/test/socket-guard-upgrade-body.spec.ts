import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createGuard, listenGuard, readRawBody, type GuardPolicy } from '../src/socket-guard.js';

/*
 * Node < 24 leaves the body of an upgrade request on the socket; newer Node hands it to `req`. The runtime image
 * and the machines that run these tests have been on different sides of that line, so every case here must pass
 * on both: run this file under the image's Node as well.
 */
const dir = mkdtempSync(join(tmpdir(), 'guardub-'));
let n = 0;
const sandbox: GuardPolicy = { mode: 'sandbox', image: 'bolt-sandbox:latest', runtime: 'kata' };
const OPTIONS = '{"hijack":true,"stdin":true,"Tty":true}';
const HEAD =
  'POST /exec/abc/start HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\n';

/** A daemon that upgrades once it has the whole request, then records what arrives on the raw stream. */
async function exec(send: (client: net.Socket) => void) {
  const up = join(dir, `u${n}.sock`);
  const gp = join(dir, `g${n++}.sock`);
  let request = '';
  let stream = '';
  const daemon = net.createServer((s) => {
    let upgraded = false;
    s.on('data', (d) => {
      if (upgraded) {
        stream += d.toString('latin1');

        return;
      }

      request += d.toString('latin1');

      const end = request.indexOf('\r\n\r\n');
      const length = Number(/content-length: (\d+)/i.exec(request)?.[1] ?? 0);

      if (end >= 0 && request.length >= end + 4 + length) {
        upgraded = true;
        stream = request.slice(end + 4 + length);
        request = request.slice(0, end + 4 + length);
        s.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
      }
    });
  });
  await new Promise<void>((r) => daemon.listen(up, r));

  const guard = createGuard(up, sandbox);
  await listenGuard(guard, gp);

  const client = net.connect(gp);
  let answer = '';
  client.on('data', (d) => (answer += d.toString('latin1')));
  await new Promise<void>((r) => client.once('connect', r));
  send(client);
  await expect.poll(() => answer).toContain('101');
  client.write('typed-after-upgrade');
  await expect.poll(() => stream).toContain('typed-after-upgrade');
  client.destroy();
  guard.close();
  daemon.close();

  return { request, stream };
}

describe('the options of an exec start reach the daemon as the request body, never as stream data', () => {
  it('when they arrive in the same packet as the headers', async () => {
    const { request, stream } = await exec((c) =>
      c.write(`${HEAD}Content-Length: ${OPTIONS.length}\r\n\r\n${OPTIONS}`),
    );

    expect(request).toMatch(new RegExp(`content-length: ${OPTIONS.length}\\r\\n`, 'i'));
    expect(request.endsWith(`\r\n\r\n${OPTIONS}`)).toBe(true);
    expect(stream).toBe('typed-after-upgrade');
  });

  it('when they arrive in a later packet', async () => {
    const { request, stream } = await exec((c) => {
      c.write(`${HEAD}Content-Length: ${OPTIONS.length}\r\n\r\n`);
      setTimeout(() => c.write(OPTIONS), 50);
    });

    expect(request.endsWith(`\r\n\r\n${OPTIONS}`)).toBe(true);
    expect(stream).toBe('typed-after-upgrade');
  });

  it('when they are sent chunked', async () => {
    const { request, stream } = await exec((c) =>
      c.write(`${HEAD}Transfer-Encoding: chunked\r\n\r\n${OPTIONS.length.toString(16)}\r\n${OPTIONS}\r\n0\r\n\r\n`),
    );

    expect(request.toLowerCase()).not.toContain('transfer-encoding');
    expect(request.endsWith(`\r\n\r\n${OPTIONS}`)).toBe(true);
    expect(stream).toBe('typed-after-upgrade');
  });
});

describe('readRawBody (the path taken when Node leaves the body on the socket)', () => {
  const read = (headers: Record<string, string>, head: string, later: string[] = []) => {
    const socket = new PassThrough();
    socket.pause();

    const result = readRawBody(headers, socket, Buffer.from(head, 'latin1'));
    later.forEach((part, i) => setTimeout(() => socket.write(part), 10 * (i + 1)));

    return result.then(({ body, rest }) => ({ body: body.toString('latin1'), rest: rest.toString('latin1') }));
  };

  it('takes exactly Content-Length bytes and hands back what follows', async () => {
    expect(await read({ 'content-length': '5' }, 'helloREST')).toEqual({ body: 'hello', rest: 'REST' });
    expect(await read({ 'content-length': '5' }, 'he', ['ll', 'oX'])).toEqual({ body: 'hello', rest: 'X' });
    expect(await read({}, 'stream')).toEqual({ body: '', rest: 'stream' });
  });

  it('decodes chunks split anywhere', async () => {
    expect(await read({ 'transfer-encoding': 'chunked' }, '3\r\nabc\r\n2\r\nde\r\n0\r\n\r\nREST')).toEqual({
      body: 'abcde',
      rest: 'REST',
    });
    expect(await read({ 'transfer-encoding': 'chunked' }, '3\r', ['\nab', 'c\r\n0\r\n', '\r\n'])).toEqual({
      body: 'abc',
      rest: '',
    });
    expect(await read({ 'transfer-encoding': 'chunked' }, '0\r\n\r\n')).toEqual({ body: '', rest: '' });
  });

  it.each([
    ['a length that is not a number', { 'content-length': '5x' }, 'hello'],
    ['a length above the limit', { 'content-length': String(1024 * 1024 + 1) }, ''],
    ['both a length and chunking', { 'content-length': '3', 'transfer-encoding': 'chunked' }, '0\r\n\r\n'],
    ['an encoding other than chunked', { 'transfer-encoding': 'gzip, chunked' }, '0\r\n\r\n'],
    ['a chunk extension', { 'transfer-encoding': 'chunked' }, '3;x=1\r\nabc\r\n0\r\n\r\n'],
    ['a chunk without its CRLF', { 'transfer-encoding': 'chunked' }, '3\r\nabcXX0\r\n\r\n'],
    ['trailers', { 'transfer-encoding': 'chunked' }, '0\r\nX-T: 1\r\n\r\n'],
    ['a size line that never ends', { 'transfer-encoding': 'chunked' }, 'f'.repeat(32)],
  ])('refuses %s', async (_name, headers, head) => {
    await expect(read(headers as Record<string, string>, head)).rejects.toThrow();
  });

  it('refuses a body the client never finishes', async () => {
    const socket = new PassThrough();
    const result = readRawBody({ 'content-length': '5' }, socket, Buffer.from('he'));
    socket.end();
    await expect(result).rejects.toThrow();
  });
});
