import { Transform, type Duplex } from 'node:stream';
import type Docker from 'dockerode';
import tar from 'tar-stream';
import { execDuplex } from './docker-provider.js';

export interface AppInfo {
  name: string;
  owner: string;
  port: number;
  image: string;
  createdAt: number;
  running: boolean;
}

export class DeployError extends Error {
  constructor(
    message: string,
    readonly logs: string,
  ) {
    super(message);
  }
}

const EDGE = 'bolt-apps-edge';
const EDGE_IMAGE = 'bolt-apps-edge:1';
const MAX_CONTEXT_BYTES = 200 * 1024 * 1024;
const LOG_LINES = 40;
const CANDIDATE_PORTS = [3000, 8000, 8080, 5000, 80, 4173, 5173, 4321];

// The active version is the container named `bolt-app-<name>.<port>`: labels are immutable after creation, the
// name is not, so the detected port lives there and no state is kept outside Docker.
const base = (name: string) => `bolt-app-${name}`;
const ACTIVE = /^\/bolt-app-([a-z0-9-]+)\.(\d+)$/;
const isNotFound = (error: any) => error?.statusCode === 404;
const tail = (text: string) => text.split('\n').filter(Boolean).slice(-LOG_LINES).join('\n');

/** Builds project images and runs them as public apps on a (rootless) Docker daemon reached via `docker`. */
export class DeployTarget {
  #docker: Docker;
  #portTimeoutMs: number;

  constructor(docker: Docker, opts: { portTimeoutMs?: number } = {}) {
    this.#docker = docker;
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

    const pack = tar.pack();
    pack.entry({ name: 'Dockerfile' }, 'FROM alpine:3.20\nRUN apk add --no-cache socat');
    pack.finalize();
    await this.#build(EDGE_IMAGE, pack, {});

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
  }): Promise<AppInfo> {
    const { name, owner } = spec;
    const createdAt = Date.now();
    const image = `${base(name)}:${createdAt}`;

    await this.ensureEdge();
    await this.#build(image, spec.context, { 'bolt.app': name });

    try {
      await this.#docker.createNetwork({ Name: base(name), Driver: 'bridge', Labels: { 'bolt.app': name } });
    } catch (error: any) {
      if (error?.statusCode !== 409) {
        throw error;
      }
    }

    await this.#joinEdge(base(name));

    const candidate = await this.#docker.createContainer({
      name: `${base(name)}-${createdAt}`,
      Image: image,
      Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
      Labels: { 'bolt.app': name, 'bolt.owner': owner, 'bolt.created': String(createdAt) },
      HostConfig: {
        NanoCpus: 5e8,
        Memory: 512 * 1024 * 1024,
        PidsLimit: 256,
        Init: true,
        RestartPolicy: { Name: 'unless-stopped' },
        NetworkMode: base(name),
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

      return { name, owner, port, image, createdAt, running: true };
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

    const images = await this.#docker.listImages({ filters: { label: [`bolt.app=${name}`] } });
    await Promise.all(
      images.map((i) =>
        this.#docker
          .getImage(i.Id)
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

  async #active(name: string) {
    const containers = await this.#docker.listContainers({ all: true, filters: { label: [`bolt.app=${name}`] } });

    for (const c of containers) {
      const match = ACTIVE.exec(c.Names[0] ?? '');

      if (match?.[1] === name) {
        return { id: c.Id, port: Number(match[2]), image: c.ImageID };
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

  async #build(tag: string, context: NodeJS.ReadableStream, labels: Record<string, string>) {
    let size = 0;
    const limited = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        done(size > MAX_CONTEXT_BYTES ? new DeployError('The project is larger than 200 MiB', '') : null, chunk);
      },
    });
    context.on('error', (error) => limited.destroy(error));

    const lines: string[] = [];
    let stream: NodeJS.ReadableStream;

    try {
      stream = await this.#docker.buildImage(context.pipe(limited), { t: tag, labels, forcerm: true });
    } catch (error) {
      throw error instanceof DeployError ? error : new DeployError(`Build failed: ${(error as Error).message}`, '');
    }

    const result = await new Promise<any[]>((resolve, reject) =>
      this.#docker.modem.followProgress(
        stream,
        (error, output) => (error ? reject(error) : resolve(output)),
        (event: any) => event.stream && lines.push(event.stream),
      ),
    ).catch((error: Error) => [{ error: error.message }]);
    const failure = result.find((r) => r.error);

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
