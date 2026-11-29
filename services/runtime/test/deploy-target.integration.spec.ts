import type { Duplex } from 'node:stream';
import Docker from 'dockerode';
import tar from 'tar-stream';
import { afterAll, describe, expect, it } from 'vitest';
import { DeployError, DeployTarget } from '../src/deploy-target.js';
import { defaultDockerfile } from '../src/dockerfile.js';

const socketPath = process.env.RUNTIME_DEPLOY_DOCKER_SOCKET;
const name = `t${Date.now().toString(36)}`;

function context(files: Record<string, string>) {
  const pack = tar.pack();

  for (const [path, body] of Object.entries(files)) {
    pack.entry({ name: path }, body);
  }

  pack.finalize();

  return pack;
}

const python = (code: string) => {
  const files = { 'requirements.txt': '', 'app.py': code };

  return context({ ...files, Dockerfile: defaultDockerfile(Object.keys(files))!.dockerfile });
};

const SERVER = `
import os, http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = ("hello " + os.environ.get("GREETING", "?") + " env-file=" + str(os.path.exists("/app/.env"))).encode()
        self.send_response(200); self.end_headers(); self.wfile.write(body)
http.server.HTTPServer(("0.0.0.0", int(os.environ["PORT"])), H).serve_forever()
`;

async function get(stream: Duplex) {
  let out = '';
  stream.on('data', (c) => (out += c.toString()));
  stream.write('GET / HTTP/1.0\r\nHost: x\r\n\r\n');
  await new Promise((resolve, reject) => stream.on('end', resolve).on('error', reject));

  return out;
}

describe.skipIf(!socketPath)('DeployTarget', () => {
  const target = new DeployTarget(new Docker({ socketPath: socketPath! }), { portTimeoutMs: 15_000 });

  afterAll(() => target.remove(name));

  it('builds and runs an app, injects env, and tunnels to it', async () => {
    await target.ensureEdge();

    const info = await target.deploy({ name, owner: 'tester', context: python(SERVER), env: { GREETING: 'hi' } });

    expect(info).toMatchObject({ name, owner: 'tester', port: 8000, running: true });
    expect((await target.list()).filter((a) => a.name === name)).toHaveLength(1);

    const response = await get(await target.connect(name));
    expect(response).toMatch(/^HTTP\/1\.0 200/);
    expect(response).toContain('hello hi env-file=False');
  });

  it('keeps the running version when a new one crashes', async () => {
    const failed = target.deploy({
      name,
      owner: 'tester',
      context: python('import sys\nprint("boom")\nsys.exit(1)'),
      env: {},
    });

    await expect(failed).rejects.toBeInstanceOf(DeployError);
    await expect(failed).rejects.toMatchObject({ logs: expect.stringContaining('boom') });
    expect(await get(await target.connect(name))).toContain('hello hi');
  });

  it('gives up on an app that never listens', async () => {
    const start = Date.now();
    const failed = target.deploy({ name, owner: 'tester', context: python('import time\ntime.sleep(600)'), env: {} });

    await expect(failed).rejects.toThrow(/port/);
    expect(Date.now() - start).toBeLessThan(70_000);
    expect(await get(await target.connect(name))).toContain('hello hi');
  });

  it('removes everything for an app', async () => {
    await target.remove(name);

    expect((await target.list()).filter((a) => a.name === name)).toHaveLength(0);
    await expect(target.connect(name)).rejects.toThrow();
  });
});
