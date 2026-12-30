import { randomBytes } from 'node:crypto';
import { PassThrough, Transform, type Duplex } from 'node:stream';
import type Docker from 'dockerode';
import tar from 'tar-stream';
import { openBuildSession } from './buildkit-session.js';
import { createTraceDecoder } from './buildkit-trace.js';
import { execDuplex } from './docker-provider.js';

export interface AppInfo {
  name: string;
  owner: string;
  port: number;
  image: string;
  createdAt: number;
  running: boolean;
  database?: DatabaseEngine;
}

export type DatabaseEngine = keyof typeof DATABASES;

const DB_NAME = 'app';
const DB_READY_TIMEOUT_MS = 120_000;

/** Managed databases: one per app, on the app's network, data in its own volume, password never leaves the server. */
export const DATABASES = {
  postgres: {
    image: 'postgres:16-alpine',
    port: 5432,
    cpus: 0.5,
    memoryMb: 256,
    dataDir: '/var/lib/postgresql/data',
    user: 'app',
    passwordVar: 'POSTGRES_PASSWORD',
    env: (password: string) => ({ POSTGRES_USER: 'app', POSTGRES_PASSWORD: password, POSTGRES_DB: DB_NAME }),
    ready: 'pg_isready -q -h 127.0.0.1 -U app -d app',
    url: (host: string, password: string) => `postgres://app:${password}@${host}:5432/${DB_NAME}`,
  },
  mariadb: {
    image: 'mariadb:11',
    port: 3306,
    cpus: 0.5,
    memoryMb: 384,
    dataDir: '/var/lib/mysql',
    user: 'app',
    passwordVar: 'MARIADB_PASSWORD',
    env: (password: string) => ({
      MARIADB_USER: 'app',
      MARIADB_PASSWORD: password,
      MARIADB_DATABASE: DB_NAME,
      MARIADB_RANDOM_ROOT_PASSWORD: '1',
    }),
    // TCP only answers once the entrypoint's init (socket-only) server has been replaced by the real one.
    ready: 'mariadb -h 127.0.0.1 -u app -p"$MARIADB_PASSWORD" -e "SELECT 1" app',
    url: (host: string, password: string) => `mysql://app:${password}@${host}:3306/${DB_NAME}`,
  },
  mssql: {
    // Express edition: free for production use (10 GB per database).
    image: 'mcr.microsoft.com/mssql/server:2022-latest',
    port: 1433,
    cpus: 1,
    memoryMb: 2048,
    dataDir: '/var/opt/mssql',
    user: 'sa',
    passwordVar: 'MSSQL_SA_PASSWORD',
    env: (password: string) => ({
      ACCEPT_EULA: 'Y',
      MSSQL_PID: 'Express',
      MSSQL_SA_PASSWORD: password,
      MSSQL_MEMORY_LIMIT_MB: '1536',
    }),
    // SQL Server has no "create database on first start" setting; creating it doubles as the readiness check.
    ready: `/opt/mssql-tools18/bin/sqlcmd -C -b -S 127.0.0.1 -U sa -P "$MSSQL_SA_PASSWORD" -Q "IF DB_ID('${DB_NAME}') IS NULL CREATE DATABASE ${DB_NAME}"`,
    url: (host: string, password: string) =>
      `sqlserver://${host}:1433;database=${DB_NAME};user=sa;password=${password};encrypt=true;trustServerCertificate=true`,
  },
} as const;

/** The images the managed databases run (the deploy guard lets the runtime pull exactly these). */
export const DATABASE_IMAGES: readonly string[] = Object.values(DATABASES).map((db) => db.image);

export const isDatabaseEngine = (value: unknown): value is DatabaseEngine =>
  typeof value === 'string' && Object.hasOwn(DATABASES, value);

// URL-safe, and upper + lower + digit satisfies SQL Server's complexity rule.
const newPassword = () => `Aa1${randomBytes(18).toString('base64url').replace(/[-_]/g, 'x')}`;

export class DeployError extends Error {
  constructor(
    message: string,
    readonly logs: string,
  ) {
    super(message);
  }
}

const EDGE = 'bolt-apps-edge';
export const EDGE_IMAGE = 'bolt-apps-edge:1';
export const EDGE_DOCKERFILE = 'FROM alpine:3.20\nRUN apk add --no-cache socat';
const MAX_CONTEXT_BYTES = 200 * 1024 * 1024;
const LOG_LINES = 40;
const CANDIDATE_PORTS = [3000, 8000, 8080, 5000, 80, 4173, 5173, 4321];

// The active version is the container named `bolt-app-<name>.<port>`: labels are immutable after creation, the
// name is not, so the detected port lives there and no state is kept outside Docker.
const base = (name: string) => `bolt-app-${name}`;
const dataVolume = (name: string) => `${base(name)}-data`;
const dbContainer = (name: string) => `bolt-db-${name}`;
const dbVolume = (name: string) => `${dbContainer(name)}-data`;
const ACTIVE = /^\/bolt-app-([a-z0-9-]+)\.(\d+)$/;
const isNotFound = (error: any) => error?.statusCode === 404;
const tail = (text: string) => text.split('\n').filter(Boolean).slice(-LOG_LINES).join('\n');

/** Builds project images and runs them as apps on a (rootless) Docker daemon reached via `docker`. */
export class DeployTarget {
  #docker: Docker;
  #portTimeoutMs: number;
  #env: Record<string, string>;
  #buildArgs: Record<string, string>;

  /**
   * `env`: egress proxy and package mirror variables, given to every build (as build args) and every app container.
   * `buildArgs`: given to app image builds only, never to the edge build or to a container.
   */
  constructor(
    docker: Docker,
    opts: { portTimeoutMs?: number; env?: Record<string, string>; buildArgs?: Record<string, string> } = {},
  ) {
    this.#docker = docker;
    this.#env = opts.env ?? {};
    this.#buildArgs = opts.buildArgs ?? {};
    this.#portTimeoutMs = opts.portTimeoutMs ?? 60_000;
  }

  /** The tunnel container: joins every app network so the service can reach apps through `docker exec socat`. */
  async ensureEdge() {
    const edge = this.#docker.getContainer(EDGE);

    try {
      if (!(await edge.inspect()).State.Running) {
        await edge.start();
      }

      return;
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }

    // Offline installs ship the edge image: build it only when it is missing.
    if (!(await this.#hasImage(EDGE_IMAGE))) {
      const pack = tar.pack();
      pack.entry({ name: 'Dockerfile' }, EDGE_DOCKERFILE);
      pack.finalize();
      await this.#build(EDGE_IMAGE, pack, {}, this.#env);
    }

    await this.#docker.createContainer({
      name: EDGE,
      Image: EDGE_IMAGE,
      Cmd: ['sleep', 'infinity'],
      HostConfig: { Init: true, RestartPolicy: { Name: 'unless-stopped' }, NanoCpus: 5e8, Memory: 128 * 1024 * 1024 },
    });
    await edge.start();

    const networks = await this.#docker.listNetworks({ filters: { label: ['bolt.app'] } });
    await Promise.all(networks.map((n) => this.#joinEdge(n.Name)));
  }

  async deploy(spec: {
    name: string;
    owner: string;
    context: NodeJS.ReadableStream;
    env: Record<string, string>;
    database?: DatabaseEngine;
  }): Promise<AppInfo> {
    const { name, owner } = spec;
    const createdAt = Date.now();
    const image = `${base(name)}:${createdAt}`;

    await this.ensureEdge();
    await this.#build(image, spec.context, { 'bolt.app': name }, { ...this.#env, ...this.#buildArgs });

    try {
      await this.#docker.createNetwork({ Name: base(name), Driver: 'bridge', Labels: { 'bolt.app': name } });
    } catch (error: any) {
      if (error?.statusCode !== 409) {
        throw error;
      }
    }

    await this.#joinEdge(base(name));

    let subnet: string;
    let dbEnv: Record<string, string> = {};

    try {
      subnet = await this.#ipv4Subnet(base(name));
      dbEnv = spec.database ? await this.#ensureDatabase(name, spec.database) : {};
    } catch (error) {
      await this.#docker
        .getImage(image)
        .remove({ force: true })
        .catch(() => undefined);
      throw error;
    }

    // bolt's own variables (proxy included) win over the project's .env.
    const env = {
      ...spec.env,
      ...this.#env,
      DATA_DIR: '/data',

      // Requests reach the app from this network: .NET apps take the identity headers only from it.
      ReverseProxy__KnownNetworks__0: subnet,
      ...dbEnv,
    };

    const candidate = await this.#docker.createContainer({
      name: `${base(name)}-${createdAt}`,
      Image: image,
      Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
      Labels: { 'bolt.app': name, 'bolt.owner': owner, 'bolt.created': String(createdAt) },
      HostConfig: {
        NanoCpus: 5e8,
        Memory: 512 * 1024 * 1024,
        PidsLimit: 256,
        Init: true,
        RestartPolicy: { Name: 'unless-stopped' },
        NetworkMode: base(name),
        // shortcut: the volume is root-owned, so images running as a non-root USER cannot write /data unless the
        // image itself creates /data with that owner (Docker then copies the ownership); chown at deploy if needed.
        Mounts: [{ Type: 'volume', Source: dataVolume(name), Target: '/data' }],
      },
    });

    try {
      await candidate.start();

      const port = await this.#waitForPort(candidate.id, name, await this.#exposedPorts(image));
      const previous = await this.#active(name);

      // The old version only goes once the new one answers; a failed deploy never takes the app down.
      if (previous) {
        await this.#docker.getContainer(previous.id).remove({ force: true });
      }

      await candidate.rename({ name: `${base(name)}.${port}` });

      if (previous) {
        await this.#docker
          .getImage(previous.image)
          .remove()
          .catch(() => undefined);
      }

      return {
        name,
        owner,
        port,
        image,
        createdAt,
        running: true,
        ...(spec.database ? { database: spec.database } : {}),
      };
    } catch (error) {
      const logs = await this.#logs(candidate.id);
      await candidate.remove({ force: true }).catch(() => undefined);
      await this.#docker
        .getImage(image)
        .remove({ force: true })
        .catch(() => undefined);

      throw error instanceof DeployError ? new DeployError(error.message, logs) : error;
    }
  }

  async list(): Promise<AppInfo[]> {
    const containers = await this.#docker.listContainers({ all: true, filters: { label: ['bolt.app'] } });
    const databases = new Map(
      containers
        .filter((c) => c.Labels['bolt.db'])
        .map((c) => [c.Labels['bolt.app'], c.Labels['bolt.db'] as DatabaseEngine]),
    );

    return containers.flatMap((c) => {
      const match = ACTIVE.exec(c.Names[0] ?? '');

      if (!match || match[1] !== c.Labels['bolt.app']) {
        return [];
      }

      return [
        {
          name: match[1],
          owner: c.Labels['bolt.owner'],
          port: Number(match[2]),
          image: c.Image,
          createdAt: Number(c.Labels['bolt.created']),
          running: c.State === 'running',
          ...(databases.has(match[1]) ? { database: databases.get(match[1]) } : {}),
        },
      ];
    });
  }

  async remove(name: string) {
    const containers = await this.#docker.listContainers({ all: true, filters: { label: [`bolt.app=${name}`] } });
    await Promise.all(containers.map((c) => this.#docker.getContainer(c.Id).remove({ force: true })));

    try {
      await this.#docker.getNetwork(base(name)).disconnect({ Container: EDGE, Force: true });
    } catch {
      // Not connected (or no network).
    }

    try {
      await this.#docker.getNetwork(base(name)).remove();
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }

    for (const volume of [dataVolume(name), dbVolume(name)]) {
      await this.#docker
        .getVolume(volume)
        .remove({ force: true })
        .catch((error) => {
          if (!isNotFound(error)) {
            throw error;
          }
        });
    }

    const images = await this.#docker.listImages({ filters: { label: [`bolt.app=${name}`] } });
    await Promise.all(
      images.map((i) =>
        this.#docker
          .getImage(i.RepoTags?.[0] ?? i.Id)
          .remove({ force: true })
          .catch(() => undefined),
      ),
    );
  }

  async connect(name: string): Promise<Duplex> {
    const app = await this.#active(name);

    if (!app) {
      throw new Error(`no app ${name}`);
    }

    return execDuplex(this.#docker, EDGE, ['socat', '-', `TCP4:${await this.#ip(app.id, name)}:${app.port}`]);
  }

  /** Creates (or starts) the app's database, waits until it accepts queries, and returns the app's env for it. */
  async #ensureDatabase(name: string, engine: DatabaseEngine): Promise<Record<string, string>> {
    const spec = DATABASES[engine];
    const container = this.#docker.getContainer(dbContainer(name));
    let info: Docker.ContainerInspectInfo | undefined;

    try {
      info = await container.inspect();
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }

    if (info && info.Config.Labels['bolt.db'] !== engine) {
      throw new DeployError(
        `${name} already has a ${info.Config.Labels['bolt.db']} database; remove the app to change the engine`,
        '',
      );
    }

    if (!info) {
      await this.#ensureImage(spec.image);
      await this.#docker.createContainer({
        name: dbContainer(name),
        Image: spec.image,
        Env: Object.entries(spec.env(newPassword())).map(([k, v]) => `${k}=${v}`),
        Labels: { 'bolt.app': name, 'bolt.db': engine },
        HostConfig: {
          NanoCpus: spec.cpus * 1e9,
          Memory: spec.memoryMb * 1024 * 1024,
          PidsLimit: 512,
          RestartPolicy: { Name: 'unless-stopped' },
          NetworkMode: base(name),
          Mounts: [{ Type: 'volume', Source: dbVolume(name), Target: spec.dataDir }],
        },
      });
      info = await container.inspect();
    }

    if (!info.State.Running) {
      await container.start();
    }

    const deadline = Date.now() + DB_READY_TIMEOUT_MS;

    while ((await this.#run(dbContainer(name), ['sh', '-c', spec.ready])) !== 0) {
      const state = (await container.inspect()).State;

      if (!state.Running || state.Restarting || Date.now() > deadline) {
        throw new DeployError(
          state.Running ? `The ${engine} database did not become ready in time` : `The ${engine} database exited`,
          await this.#logs(container.id),
        );
      }

      await new Promise((r) => setTimeout(r, 2000));
    }

    const password = (info.Config.Env ?? [])
      .find((e) => e.startsWith(`${spec.passwordVar}=`))!
      .slice(spec.passwordVar.length + 1);
    const host = dbContainer(name);

    return {
      DATABASE_URL: spec.url(host, password),
      DB_ENGINE: engine,
      DB_HOST: host,
      DB_PORT: String(spec.port),
      DB_USER: spec.user,
      DB_PASSWORD: password,
      DB_NAME,
    };
  }

  async #hasImage(image: string) {
    try {
      await this.#docker.getImage(image).inspect();

      return true;
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }

      return false;
    }
  }

  /** A local image wins; the registry is only asked when the image is missing. */
  async #ensureImage(image: string) {
    if (await this.#hasImage(image)) {
      return;
    }

    try {
      const stream = await this.#docker.pull(image);
      await new Promise((resolve, reject) =>
        this.#docker.modem.followProgress(stream, (error, output) => (error ? reject(error) : resolve(output))),
      );
    } catch (error) {
      throw new DeployError(`Could not pull ${image}: ${(error as Error).message}`, '');
    }
  }

  /** Exit code of `cmd` run in a container (output discarded). */
  async #run(container: string, cmd: string[]) {
    const exec = await this.#docker.getContainer(container).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({ hijack: true, stdin: false });
    this.#docker.modem.demuxStream(stream, new PassThrough().resume(), new PassThrough().resume());
    await new Promise((resolve) => stream.on('end', resolve).on('error', resolve));

    return (await exec.inspect()).ExitCode ?? 1;
  }

  async #active(name: string) {
    const containers = await this.#docker.listContainers({ all: true, filters: { label: [`bolt.app=${name}`] } });

    for (const c of containers) {
      const match = ACTIVE.exec(c.Names[0] ?? '');

      if (match?.[1] === name) {
        return { id: c.Id, port: Number(match[2]), image: c.Image };
      }
    }

    return undefined;
  }

  async #ip(containerId: string, name: string) {
    const ip = (await this.#docker.getContainer(containerId).inspect()).NetworkSettings.Networks[base(name)]?.IPAddress;

    if (!ip) {
      throw new Error(`app ${name} has no address`);
    }

    return ip;
  }

  async #ipv4Subnet(network: string) {
    const info = await this.#docker.getNetwork(network).inspect();

    const subnet = (info.IPAM?.Config as { Subnet?: string }[] | undefined)?.find(
      (c) => c.Subnet && !c.Subnet.includes(':'),
    )?.Subnet;

    if (!subnet) {
      throw new DeployError(`The network ${network} has no IPv4 subnet`, '');
    }

    return subnet;
  }

  async #joinEdge(network: string) {
    try {
      await this.#docker.getNetwork(network).connect({ Container: EDGE });
    } catch (error: any) {
      // 403: already connected.
      if (error?.statusCode !== 403 && error?.statusCode !== 409) {
        throw error;
      }
    }
  }

  async #build(
    tag: string,
    context: NodeJS.ReadableStream,
    labels: Record<string, string>,
    buildargs: Record<string, string>,
  ) {
    let size = 0;
    const tooLarge = new DeployError(
      'The build context is larger than 200 MiB. Leave build output and dependencies out with .dockerignore ' +
        '(for example bin/, obj/, dist/, target/).',
      '',
    );
    const limited = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        done(size > MAX_CONTEXT_BYTES ? tooLarge : null, chunk);
      },
    });
    context.on('error', (error) => limited.destroy(error));

    const lines: string[] = [];
    let stream: NodeJS.ReadableStream;
    let session: { id: string; close(): void } | undefined;

    try {
      // BuildKit: Dockerfiles commonly use RUN --mount (secrets, caches), which the classic builder rejects.
      session = await openBuildSession(this.#docker);

      /*
       * `version` is the number 2, not '2': dockerode opens its own session for '2', and that one is dropped by the
       * daemon's health check during a slow upload. The API sees `version=2` either way.
       */
      stream = await this.#docker.buildImage(context.pipe(limited), {
        t: tag,
        labels,
        ...(Object.keys(buildargs).length ? { buildargs } : {}),
        forcerm: true,
        version: 2,
        session: session.id,
      } as unknown as Docker.ImageBuildOptions);
    } catch (error) {
      session?.close();
      throw error instanceof DeployError ? error : new DeployError(`Build failed: ${(error as Error).message}`, '');
    }

    const decode = createTraceDecoder();

    const result = await new Promise<any[]>((resolve, reject) =>
      this.#docker.modem.followProgress(
        stream,
        (error, output) => (error ? reject(error) : resolve(output)),
        (event: any) => {
          if (event.stream) {
            lines.push(event.stream);
          } else if (event.id === 'moby.buildkit.trace' && typeof event.aux === 'string') {
            lines.push(...decode(event.aux).map((line) => `${line}\n`));
          }
        },
      ),
    )
      .catch((error: Error) => [{ error: error.message }])
      .finally(() => session?.close());
    const failure = result.find((r) => r.error);

    // The daemon only sees the upload break off ("aborted"); the reason is ours.
    if (size > MAX_CONTEXT_BYTES) {
      throw tooLarge;
    }

    if (failure) {
      throw new DeployError(`Build failed: ${failure.error}`, tail(lines.join('') + '\n' + failure.error));
    }
  }

  async #exposedPorts(image: string) {
    const exposed = (await this.#docker.getImage(image).inspect()).Config.ExposedPorts ?? {};

    return Object.keys(exposed)
      .filter((p) => p.endsWith('/tcp'))
      .map((p) => Number.parseInt(p, 10));
  }

  async #waitForPort(containerId: string, name: string, hints: number[]) {
    const container = this.#docker.getContainer(containerId);
    const ports = [...new Set([...hints, ...CANDIDATE_PORTS])];
    const deadline = Date.now() + this.#portTimeoutMs;

    while (Date.now() < deadline) {
      const info = await container.inspect();

      if (!info.State.Running || info.RestartCount > 0) {
        throw new DeployError('The app exited during startup', '');
      }

      const found = await this.#probe(await this.#ip(containerId, name), ports);

      if (found) {
        return found;
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    throw new DeployError(
      `The app did not listen on a port within ${this.#portTimeoutMs / 1000}s (tried ${ports.join(', ')}; bind 0.0.0.0)`,
      '',
    );
  }

  /** The first of `ports` accepting TCP connections on `ip`, tried from the edge. */
  async #probe(ip: string, ports: number[]) {
    const script =
      'ip=$1; shift; for p in "$@"; do socat -u /dev/null TCP4:$ip:$p,connect-timeout=1 2>/dev/null && { echo $p; exit 0; }; done; exit 1';
    const stream = await execDuplex(this.#docker, EDGE, ['sh', '-c', script, '_', ip, ...ports.map(String)]);
    let out = '';
    stream.on('data', (chunk) => (out += chunk.toString()));
    stream.end();
    await new Promise((resolve) => stream.on('end', resolve).on('error', resolve));

    const port = Number.parseInt(out, 10);

    return Number.isFinite(port) ? port : undefined;
  }

  async #logs(containerId: string) {
    try {
      const raw = (await this.#docker
        .getContainer(containerId)
        .logs({ stdout: true, stderr: true, tail: LOG_LINES })) as unknown as Buffer;

      // Non-TTY logs are multiplexed: 8-byte header (stream, 0, 0, 0, size BE32) per frame.
      let text = '';

      for (let i = 0; i + 8 <= raw.length;) {
        const size = raw.readUInt32BE(i + 4);
        text += raw.subarray(i + 8, i + 8 + size).toString('utf8');
        i += 8 + size;
      }

      return tail(text);
    } catch {
      return '';
    }
  }
}
