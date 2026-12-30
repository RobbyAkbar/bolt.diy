import { describe, expect, it, vi } from 'vitest';
import { DeployRequestError, createDeployService, parseDotenv } from '../src/deploy-service.js';
import { DeployError, type AppInfo } from '../src/deploy-target.js';

const app = (name: string, owner: string): AppInfo => ({
  name,
  owner,
  port: 80,
  image: 'i',
  createdAt: 1,
  running: true,
});

function setup(opts: { apps?: AppInfo[]; files?: Record<string, string>; deploy?: () => Promise<AppInfo> } = {}) {
  const files = opts.files ?? { 'index.html': '<h1>hi</h1>' };

  const target = {
    list: vi.fn(async () => opts.apps ?? []),
    deploy: vi.fn(opts.deploy ?? (async (spec: any) => ({ ...app(spec.name, spec.owner), port: 80 }))),
    remove: vi.fn(async () => undefined),
    connect: vi.fn(),
  };
  const session = {
    onData: vi.fn((cb: (c: Uint8Array) => void) => cb(new TextEncoder().encode('TAR'))),
    exit: Promise.resolve(0),
    write: vi.fn(),
    end: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  };

  const exec = vi.fn(async () => session);

  const ops = {
    readdir: vi.fn(async () => Object.keys(files).map((name) => ({ name, type: 'file' as const }))),
    readFile: vi.fn(async (p: string) => {
      if (!(p in files)) {
        throw Object.assign(new Error('nope'), { code: 'ENOENT' });
      }

      return new TextEncoder().encode(files[p]);
    }),
  };

  const service = createDeployService(target as any, { exec, ops: () => ops }, { appsDomain: 'apps.microo.dev' });

  return { service, target, exec };
}

const status = (promise: Promise<unknown>) =>
  promise.then(
    () => 0,
    (e: DeployRequestError) => e.status,
  );

describe('deploy service', () => {
  it('deploys a static project with a default Dockerfile, excluding secrets from the context', async () => {
    const { service, target, exec } = setup({
      files: { 'index.html': 'x', '.env': 'API_KEY="s3cret"\n# note\nexport MODE=prod' },
    });

    expect(await service.deploy('robby', 'sb1', 'todo')).toEqual({
      url: 'https://todo.apps.microo.dev',
      name: 'todo',
      port: 80,
    });

    const argv = (exec.mock.calls[0] as unknown as [string, string[]])[1];
    expect(argv.join(' ')).toContain('--exclude=node_modules --exclude=.git --exclude=.env');
    expect(argv.at(-1)).toContain('FROM nginx:alpine');
    expect(target.deploy).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'todo', owner: 'robby', env: { API_KEY: 's3cret', MODE: 'prod' } }),
    );
  });

  it('leaves .dockerignore’d paths out of the context before it leaves the sandbox', async () => {
    const files: Record<string, string> = { Dockerfile: 'FROM scratch', '.dockerignore': 'tests/\n**/bin/\n' };
    const listing = 'f Dockerfile\0d tests\0f tests/a.cs\0d src\0d src/bin\0f src/bin/x.dll\0f src/a.cs\0';
    const written: string[] = [];

    const session = (out: string) => ({
      onData: (cb: (c: Uint8Array) => void) => cb(new TextEncoder().encode(out)),
      exit: Promise.resolve(0),
      write: (data: string | Uint8Array) => void written.push(String(data)),
      end: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
    });

    const exec = vi.fn(async (_id: string, argv: string[]) =>
      session(argv.join(' ').includes('find') ? listing : 'TAR'),
    );

    const ops = {
      readdir: vi.fn(async () => Object.keys(files).map((name) => ({ name, type: 'file' as const }))),
      readFile: vi.fn(async (p: string) => new TextEncoder().encode(files[p])),
    };
    const target = {
      list: vi.fn(async () => []),
      deploy: vi.fn(async (spec: any) => ({ ...app(spec.name, spec.owner), port: 80 })),
      remove: vi.fn(),
      connect: vi.fn(),
    };

    const service = createDeployService(target as any, { exec: exec as any, ops: () => ops }, { appsDomain: 'a.b' });

    await service.deploy('robby', 'sb1', 'todo');

    const tarCall = exec.mock.calls.find(([, argv]) => !argv.join(' ').includes('find'))!;
    expect((tarCall as unknown[])[2]).toEqual({ stdin: true });
    expect(written.join('')).toBe('./tests\n./src/bin\n');
  });

  it('uses the project Dockerfile when there is one', async () => {
    const { service, exec } = setup({ files: { Dockerfile: 'FROM scratch' } });

    await service.deploy('robby', 'sb1', 'todo');
    expect((exec.mock.calls[0] as unknown as [string, string[]])[1].at(-1)).toBe('');
  });

  it('rejects invalid and reserved names', async () => {
    const { service, target } = setup();

    for (const name of ['', 'a', '-x', 'x-', 'Todo', 'a_b', 'x'.repeat(41), 'www', 'admin', 'apps']) {
      expect(await status(service.deploy('robby', 'sb1', name))).toBe(400);
    }

    expect(target.deploy).not.toHaveBeenCalled();
  });

  it("refuses to take over another user's app", async () => {
    const { service, target } = setup({ apps: [app('todo', 'erik')] });

    expect(await status(service.deploy('robby', 'sb1', 'todo'))).toBe(409);
    expect(target.deploy).not.toHaveBeenCalled();
  });

  it('lets the owner redeploy', async () => {
    const { service } = setup({ apps: [app('todo', 'robby')] });

    expect(await status(service.deploy('robby', 'sb1', 'todo'))).toBe(0);
  });

  it('caps apps per user and globally', async () => {
    const mine = Array.from({ length: 5 }, (_, i) => app(`r${i}`, 'robby'));
    expect(await status(setup({ apps: mine }).service.deploy('robby', 'sb1', 'six'))).toBe(429);

    const all = Array.from({ length: 20 }, (_, i) => app(`e${i}`, `u${i}`));
    expect(await status(setup({ apps: all }).service.deploy('robby', 'sb1', 'new'))).toBe(429);
  });

  it('reports an unrecognised stack without a Dockerfile', async () => {
    expect(await status(setup({ files: { 'notes.txt': 'x' } }).service.deploy('robby', 'sb1', 'todo'))).toBe(400);
  });

  it('turns a failed build into 422 with logs', async () => {
    const { service } = setup({
      deploy: async () => {
        throw new DeployError('Build failed', 'npm ERR! missing script');
      },
    });

    await expect(service.deploy('robby', 'sb1', 'todo')).rejects.toMatchObject({
      status: 422,
      logs: 'npm ERR! missing script',
    });
  });

  it('lists and removes only the user’s own apps', async () => {
    const { service, target } = setup({ apps: [app('todo', 'robby'), app('blog', 'erik')] });

    expect((await service.list('robby')).map((a) => a.name)).toEqual(['todo']);
    expect(await status(service.remove('robby', 'blog'))).toBe(404);
    expect(target.remove).not.toHaveBeenCalled();
    await service.remove('robby', 'todo');
    expect(target.remove).toHaveBeenCalledWith('todo');
    expect(await service.exists('blog')).toBe(true);
    expect(await service.exists('nope')).toBe(false);
  });
});

describe('deploy service databases', () => {
  const withDb = (name: string, owner: string, database: AppInfo['database']) => ({ ...app(name, owner), database });

  it('passes the requested engine to the target and reports it', async () => {
    const { service, target } = setup();

    await service.deploy('robby', 'sb1', 'todo', 'postgres');
    expect(target.deploy).toHaveBeenCalledWith(expect.objectContaining({ database: 'postgres' }));
    expect(await status(service.deploy('robby', 'sb1', 'todo', 'oracle' as any))).toBe(400);
  });

  it('refuses to change the engine of an existing app', async () => {
    const { service, target } = setup({ apps: [withDb('todo', 'robby', 'postgres')] });

    expect(await status(service.deploy('robby', 'sb1', 'todo', 'mariadb'))).toBe(409);
    expect(target.deploy).not.toHaveBeenCalled();

    // Redeploying without naming an engine keeps the existing database.
    await service.deploy('robby', 'sb1', 'todo');
    expect(target.deploy).toHaveBeenCalledWith(expect.objectContaining({ database: 'postgres' }));
  });

  it('caps databases globally and SQL Server separately', async () => {
    const pg = Array.from({ length: 10 }, (_, i) => withDb(`p${i}`, `u${i}`, 'postgres'));
    expect(await status(setup({ apps: pg.slice(0, 10) }).service.deploy('robby', 'sb1', 'new', 'postgres'))).toBe(429);

    const ms = [withDb('m1', 'a', 'mssql'), withDb('m2', 'b', 'mssql')];
    expect(await status(setup({ apps: ms }).service.deploy('robby', 'sb1', 'new', 'mssql'))).toBe(429);
    expect(await status(setup({ apps: ms }).service.deploy('robby', 'sb1', 'new', 'postgres'))).toBe(0);
  });
});

describe('ownerOf', () => {
  it('names the owner of an existing app only', async () => {
    const { service } = setup({ apps: [app('todo', 'robby'), app('blog', 'vera')] });

    expect(await service.ownerOf('blog')).toBe('vera');
    expect(await service.ownerOf('nope')).toBeUndefined();
  });
});

describe('parseDotenv', () => {
  it('reads KEY=VALUE lines', () => {
    expect(parseDotenv('A=1\n\n# c\nexport B = two \nC="q x"\nD=\'s\'\nbad line\nE=a=b')).toEqual({
      A: '1',
      B: 'two',
      C: 'q x',
      D: 's',
      E: 'a=b',
    });
  });
});
