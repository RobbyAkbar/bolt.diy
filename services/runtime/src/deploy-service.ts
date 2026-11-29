import { PassThrough } from 'node:stream';
import {
  DeployError,
  isDatabaseEngine,
  type AppInfo,
  type DatabaseEngine,
  type DeployTarget,
} from './deploy-target.js';
import { defaultDockerfile } from './dockerfile.js';
import type { SandboxProvider } from './provider.js';
import type { SandboxOps } from './sandbox-ops.js';

const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const MAX_DATABASES = 10;
// SQL Server needs 2 GiB of RAM each.
const MAX_MSSQL = 2;
const RESERVED = new Set(['www', 'api', 'admin', 'bolt', 'app', 'apps', 'mail', 'edge']);

// Secrets stay out of the image: .env files are excluded from the context and only become container env.
const TAR = [
  'd=/tmp/bolt-deploy; rm -rf "$d"; mkdir -p "$d"; set --',
  'if [ -n "$0" ]; then printf %s "$0" > "$d/Dockerfile"; set -- -C "$d" Dockerfile; fi',
  'exec tar -c -f - --exclude=node_modules --exclude=.git --exclude=.env --exclude=".env.*" -C /home/project . "$@" 2>"$d/tar.err"',
].join('\n');

export class DeployRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly logs?: string,
  ) {
    super(message);
  }
}

export function parseDotenv(text: string): Record<string, string> {
  const env: Record<string, string> = {};

  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);

    if (match) {
      env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }

  return env;
}

export type DeployService = ReturnType<typeof createDeployService>;

export function createDeployService(
  target: Pick<DeployTarget, 'deploy' | 'list' | 'remove' | 'connect'>,
  sandbox: { exec: SandboxProvider['exec']; ops: (id: string) => Pick<SandboxOps, 'readdir' | 'readFile'> },
  opts: { appsDomain: string; maxPerUser?: number; maxGlobal?: number },
) {
  const maxPerUser = opts.maxPerUser ?? 5;
  const maxGlobal = opts.maxGlobal ?? 20;
  const inFlight = new Set<string>();

  const text = (ops: Pick<SandboxOps, 'readFile'>, path: string) =>
    ops.readFile(path).then(
      (data) => new TextDecoder().decode(data),
      () => undefined,
    );

  async function deploy(user: string, sandboxId: string, name: string, requested?: DatabaseEngine) {
    if (!APP_NAME.test(name) || RESERVED.has(name)) {
      throw new DeployRequestError(
        400,
        'Use 3-40 lowercase letters, digits or dashes (not at the ends), and not a reserved name',
      );
    }

    if (requested !== undefined && !isDatabaseEngine(requested)) {
      throw new DeployRequestError(400, 'database must be postgres, mariadb or mssql');
    }

    if (inFlight.has(name)) {
      throw new DeployRequestError(409, `A deploy of ${name} is already running`);
    }

    inFlight.add(name);

    try {
      const apps = await target.list();
      const existing = apps.find((a) => a.name === name);

      if (existing && existing.owner !== user) {
        throw new DeployRequestError(409, `${name} is taken by another user`);
      }

      if (!existing && apps.filter((a) => a.owner === user).length >= maxPerUser) {
        throw new DeployRequestError(429, `You can have at most ${maxPerUser} deployed apps; remove one first`);
      }

      if (!existing && apps.length >= maxGlobal) {
        throw new DeployRequestError(429, 'The deploy server is full; remove an app first');
      }

      // Redeploying without naming an engine keeps the app's database.
      const database = requested ?? existing?.database;

      if (existing?.database && database !== existing.database) {
        throw new DeployRequestError(
          409,
          `${name} already has a ${existing.database} database; remove the app to change it`,
        );
      }

      if (database && !existing?.database) {
        if (apps.filter((a) => a.database).length >= MAX_DATABASES) {
          throw new DeployRequestError(429, 'The deploy server has no room for another database');
        }

        if (database === 'mssql' && apps.filter((a) => a.database === 'mssql').length >= MAX_MSSQL) {
          throw new DeployRequestError(429, `At most ${MAX_MSSQL} SQL Server databases fit on the deploy server`);
        }
      }

      const ops = sandbox.ops(sandboxId);
      const files = (await ops.readdir('.')).map((entry) => entry.name);
      let dockerfile = '';

      if (!files.includes('Dockerfile')) {
        const packageJson = await text(ops, 'package.json');
        let scripts;

        try {
          scripts = packageJson ? JSON.parse(packageJson) : undefined;
        } catch {
          throw new DeployRequestError(400, 'package.json is not valid JSON');
        }

        const generated = defaultDockerfile(files, scripts);

        if (!generated) {
          throw new DeployRequestError(400, "Couldn't tell how to run this project; add a Dockerfile to its root");
        }

        dockerfile = generated.dockerfile;
      }

      const env = {
        ...parseDotenv((await text(ops, '.env')) ?? ''),
        ...parseDotenv((await text(ops, '.env.local')) ?? ''),
      };

      // shortcut: tar output is buffered without backpressure (bounded by the target's 200 MiB limit).
      const session = await sandbox.exec(sandboxId, ['sh', '-c', TAR, dockerfile]);
      const context = new PassThrough();
      session.onData((chunk) => context.write(chunk));
      session.exit.then(
        () => context.end(),
        (error) => context.destroy(error),
      );

      const app = await target.deploy({ name, owner: user, context, env, ...(database ? { database } : {}) });

      return {
        url: `https://${name}.${opts.appsDomain}`,
        name,
        port: app.port,
        ...(app.database ? { database: app.database } : {}),
      };
    } catch (error) {
      if (error instanceof DeployError) {
        throw new DeployRequestError(422, error.message, error.logs);
      }

      throw error;
    } finally {
      inFlight.delete(name);
    }
  }

  async function list(user: string) {
    return (await target.list())
      .filter((a) => a.owner === user)
      .map((a) => ({
        name: a.name,
        url: `https://${a.name}.${opts.appsDomain}`,
        port: a.port,
        createdAt: a.createdAt,
        running: a.running,
        ...(a.database ? { database: a.database } : {}),
      }));
  }

  async function remove(user: string, name: string) {
    const app = (await target.list()).find((a: AppInfo) => a.name === name);

    if (!app || app.owner !== user) {
      throw new DeployRequestError(404, 'App not found');
    }

    await target.remove(name);
  }

  const exists = async (name: string) => (await target.list()).some((a) => a.name === name);

  return { deploy, list, remove, exists, connect: (name: string) => target.connect(name) };
}
