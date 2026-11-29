import type { Duplex } from 'node:stream';
import Docker from 'dockerode';
import tar from 'tar-stream';
import { afterAll, describe, expect, it } from 'vitest';
import { DeployError, DeployTarget, type DatabaseEngine } from '../src/deploy-target.js';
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

// Counts GETs in $DATA_DIR/count and reports whether the database from DB_HOST/DB_PORT accepts TCP.
const DATA_APP = `
import os, socket, http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = os.path.join(os.environ["DATA_DIR"], "count")
        n = int(open(path).read()) + 1 if os.path.exists(path) else 1
        open(path, "w").write(str(n))
        db = "none"
        if os.environ.get("DB_HOST"):
            try:
                socket.create_connection((os.environ["DB_HOST"], int(os.environ["DB_PORT"])), 5).close(); db = "up"
            except OSError as e:
                db = "down " + str(e)
        body = f"count={n} db={db} engine={os.environ.get('DB_ENGINE', '')} url={os.environ.get('DATABASE_URL', '')[:12]}"
        self.send_response(200); self.end_headers(); self.wfile.write(body.encode())
http.server.HTTPServer(("0.0.0.0", int(os.environ["PORT"])), H).serve_forever()
`;

describe.skipIf(!socketPath)('DeployTarget data', () => {
  const docker = new Docker({ socketPath: socketPath! });
  const target = new DeployTarget(docker, { portTimeoutMs: 15_000 });
  const app = `d${Date.now().toString(36)}`;
  const sql = (cmd: string) =>
    docker
      .getContainer(`bolt-db-${app}`)
      .exec({ Cmd: ['sh', '-c', `psql -U app -d app -tAc "${cmd}"`], AttachStdout: true, AttachStderr: true })
      .then(async (exec) => {
        const stream = await exec.start({ hijack: true, stdin: false });
        let out = '';
        stream.on('data', (c: Buffer) => (out += c.subarray(8).toString()));
        await new Promise((r) => stream.on('end', r));

        return out.trim();
      });
  const volumes = async () =>
    ((await docker.listVolumes()).Volumes ?? []).map((v) => v.Name).filter((n) => n.includes(app));

  afterAll(() => target.remove(app));

  it('keeps files in DATA_DIR and a Postgres database across redeploys', async () => {
    const info = await target.deploy({
      name: app,
      owner: 'tester',
      context: python(DATA_APP),
      env: { DB_HOST: 'evil' },
      database: 'postgres',
    });

    expect(info.database).toBe('postgres');
    expect(await get(await target.connect(app))).toContain('count=1 db=up engine=postgres url=postgres://a');
    await sql("CREATE TABLE notes (body text); INSERT INTO notes VALUES ('kept')");

    await target.deploy({ name: app, owner: 'tester', context: python(DATA_APP), env: {}, database: 'postgres' });
    expect(await get(await target.connect(app))).toContain('count=2 db=up');
    expect(await sql('SELECT body FROM notes')).toContain('kept');
    expect((await target.list()).find((a) => a.name === app)?.database).toBe('postgres');
  });

  it('refuses to switch an app to another database engine', async () => {
    await expect(
      target.deploy({ name: app, owner: 'tester', context: python(DATA_APP), env: {}, database: 'mariadb' }),
    ).rejects.toThrow(/already has a postgres database/);
    expect(await get(await target.connect(app))).toContain('db=up');
  });

  it('removes the database and both volumes with the app', async () => {
    expect(await volumes()).toHaveLength(2);
    await target.remove(app);
    expect(await volumes()).toHaveLength(0);
    await expect(docker.getContainer(`bolt-db-${app}`).inspect()).rejects.toMatchObject({ statusCode: 404 });
  });

  const engines: [DatabaseEngine, string][] = [['mariadb', 'mysql://app:']];

  if (process.env.RUN_MSSQL) {
    engines.push(['mssql', 'sqlserver://']);
  }

  it.each(engines)(
    'provisions %s and hands the app a reachable DATABASE_URL',
    async (engine, url) => {
      const name = `${app}-${engine}`;

      try {
        await target.deploy({ name, owner: 'tester', context: python(DATA_APP), env: {}, database: engine });
        expect(await get(await target.connect(name))).toContain(`db=up engine=${engine} url=${url.slice(0, 12)}`);
      } finally {
        await target.remove(name);
      }
    },
    300_000,
  );
});
