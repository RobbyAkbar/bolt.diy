import { randomUUID } from 'node:crypto';
import { Duplex, PassThrough } from 'node:stream';
import Docker from 'dockerode';
import type { ExecOptions, ExecSession, HelperSession, SandboxInfo, SandboxProvider, SandboxSpec } from './provider.js';

const WORKDIR = '/home/project';
const PID_DIR = '/tmp/.bolt-exec';

// Records the process id so kill() can end the whole tree later (exec's own Pid is in the daemon's namespace),
// and removes the record when the command finishes on its own.
const WRAPPER = `mkdir -p ${PID_DIR} && echo $$ > ${PID_DIR}/"$0"; "$@"; c=$?; rm -f ${PID_DIR}/"$0"; exit $c`;
const EXIT_WAIT_MS = 10_000;
const EXEC_TAG = 'BOLT_EXEC';

// The tree walk misses processes that left it (setsid, double fork), so also kill everything still carrying the
// exec's tag in its environment. shortcut: a process that clears its environment escapes; container stop catches it.
const KILL_TREE = `t(){ for c in $(pgrep -P "$1"); do t "$c"; done; kill -9 "$1" 2>/dev/null; }; t "$(cat ${PID_DIR}/"$0")"; for p in /proc/[0-9]*; do tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -qx "${EXEC_TAG}=$0" && kill -9 \${p#/proc/} 2>/dev/null; done; rm -f ${PID_DIR}/"$0"`;

const containerName = (id: string) => `bolt-sb-${id}`;
const volumeName = (id: string) => `bolt-sb-${id}-home`;
const networkName = containerName;
const helperName = (id: string) => `${containerName(id)}-git`;
const isNotFound = (error: any) => error?.statusCode === 404;

// Not needed by dev tooling (apt/pip/npm still chown and switch users); raw sockets, device nodes and audit are.
const CAP_DROP = ['NET_RAW', 'MKNOD', 'AUDIT_WRITE', 'SETFCAP', 'SYS_CHROOT'];

export class DockerProvider implements SandboxProvider {
  #docker: Docker;
  #ociRuntime?: string;
  #dns?: string[];
  #env: string[];

  /**
   * `ociRuntime`: e.g. `kata` for a microVM per sandbox; unset = the daemon's default (runc).
   * `dns`: resolvers written to the sandbox's resolv.conf. Kata guests cannot reach Docker's embedded DNS
   * (127.0.0.11 lives in the host-side namespace), and this also keeps host search domains out.
   * `env`: set in every sandbox container (egress proxy variables); exec sessions inherit it.
   */
  constructor(socketPath: string, opts: { ociRuntime?: string; dns?: string[]; env?: Record<string, string> } = {}) {
    this.#docker = new Docker({ socketPath });
    this.#ociRuntime = opts.ociRuntime;
    this.#dns = opts.dns?.length ? opts.dns : undefined;
    this.#env = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
  }

  async ensure(spec: SandboxSpec): Promise<{ createdVolume: boolean }> {
    const container = this.#docker.getContainer(containerName(spec.id));
    let running: boolean;
    let createdVolume = false;

    try {
      running = (await container.inspect()).State.Running;
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }

      // Checked before createContainer, which would create the volume. A container gone while its volume survives
      // (e.g. after an image upgrade) is not a new volume.
      try {
        await this.#docker.getVolume(volumeName(spec.id)).inspect();
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }

        createdVolume = true;
      }

      // A bridge per sandbox: Docker isolates bridges from each other, so sandboxes cannot reach one another.
      try {
        await this.#docker.createNetwork({
          Name: networkName(spec.id),
          Driver: 'bridge',
          Labels: { 'bolt.id': spec.id },
        });
      } catch (error: any) {
        if (error?.statusCode !== 409) {
          throw error;
        }
      }

      await this.#docker.createContainer({
        name: containerName(spec.id),
        Image: spec.image,
        WorkingDir: WORKDIR,
        Env: this.#env,
        Labels: { 'bolt.id': spec.id, 'bolt.owner': spec.owner, 'bolt.chat': spec.chatId },
        HostConfig: {
          NanoCpus: Math.round(spec.cpus * 1e9),
          Memory: spec.memoryBytes,
          PidsLimit: spec.pidsLimit,
          Privileged: false,
          SecurityOpt: ['no-new-privileges'],
          CapDrop: CAP_DROP,
          ...(this.#ociRuntime ? { Runtime: this.#ociRuntime } : {}),
          // Reaps exited shells and tools; `sleep` as PID 1 would leave zombies behind.
          Init: true,
          Mounts: [{ Type: 'volume', Source: volumeName(spec.id), Target: WORKDIR }],
          NetworkMode: networkName(spec.id),
        },
      });
      running = false;
    }

    if (!running) {
      try {
        await container.start();
        await this.#writeResolvConf(containerName(spec.id));
      } catch (error) {
        // The volume we just created is still empty: remove it with the container, so a retry sees a new volume again.
        if (createdVolume) {
          await this.destroy(spec.id, { removeVolume: true }).catch(() => undefined);
        }

        throw error;
      }
    }

    return { createdVolume };
  }

  // Docker leaves an edited resolv.conf alone from then on, so this survives restarts too.
  async #writeResolvConf(name: string) {
    if (!this.#dns) {
      return;
    }

    const content = `${this.#dns.map((ns) => `nameserver ${ns}`).join('\n')}\noptions ndots:0\n`;
    const session = await this.#exec(name, ['sh', '-c', 'printf %s "$1" > /etc/resolv.conf', '_', content]);
    session.onData(() => undefined);

    if ((await session.exit) !== 0) {
      throw new Error(`Could not set the resolvers for ${name}`);
    }
  }

  async stop(id: string) {
    try {
      await this.#docker.getContainer(containerName(id)).stop({ t: 2 });
    } catch (error: any) {
      // 304: already stopped.
      if (!isNotFound(error) && error?.statusCode !== 304) {
        throw error;
      }
    }
  }

  async destroy(id: string, opts: { removeVolume?: boolean } = {}) {
    // A helper left behind by a crashed runtime still holds the network and the volume.
    for (const name of [containerName(id), helperName(id)]) {
      try {
        await this.#docker.getContainer(name).remove({ force: true });
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    }

    try {
      await this.#docker.getNetwork(networkName(id)).remove();
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }

    if (opts.removeVolume) {
      try {
        await this.#docker.getVolume(volumeName(id)).remove();
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
      }
    }
  }

  async list(): Promise<SandboxInfo[]> {
    const containers = await this.#docker.listContainers({ all: true, filters: { label: ['bolt.id'] } });

    return Promise.all(
      containers.map(async (c) => {
        const info: SandboxInfo = {
          id: c.Labels['bolt.id'],
          owner: c.Labels['bolt.owner'],
          chatId: c.Labels['bolt.chat'],
          running: c.State === 'running',
        };

        if (!info.running) {
          const finished = Date.parse((await this.#docker.getContainer(c.Id).inspect()).State.FinishedAt);
          info.stoppedAt = finished > 0 ? finished : undefined;
        }

        return info;
      }),
    );
  }

  connect(id: string, port: number): Promise<Duplex> {
    // Dev servers often bind `localhost` as IPv6 ::1 only (Vite on recent Node); fall back to it when IPv4 refuses.
    return execDuplex(this.#docker, containerName(id), [
      'sh',
      '-c',
      'if socat -u /dev/null TCP4:127.0.0.1:"$1",connect-timeout=1 2>/dev/null; then exec socat - TCP4:127.0.0.1:"$1"; else exec socat - TCP6:[::1]:"$1"; fi',
      '_',
      String(port),
    ]);
  }

  exec(id: string, argv: string[], opts: ExecOptions = {}): Promise<ExecSession> {
    return this.#exec(containerName(id), argv, opts);
  }

  async helper(id: string): Promise<HelperSession> {
    const name = helperName(id);
    const container = this.#docker.getContainer(name);
    const remove = () =>
      container.remove({ force: true }).then(
        () => undefined,
        (error) => (isNotFound(error) ? undefined : Promise.reject(error)),
      );
    const image = (await this.#docker.getContainer(containerName(id)).inspect()).Config.Image;

    await remove();
    await this.#docker.createContainer({
      name,
      Image: image,
      Cmd: ['sleep', '900'],
      WorkingDir: WORKDIR,
      Env: this.#env,
      Labels: { 'bolt.helper': id },
      HostConfig: {
        NanoCpus: 1e9,
        Memory: 512 * 1024 * 1024,
        PidsLimit: 256,
        Privileged: false,
        SecurityOpt: ['no-new-privileges'],
        CapDrop: CAP_DROP,
        ...(this.#ociRuntime ? { Runtime: this.#ociRuntime } : {}),
        Init: true,
        Mounts: [{ Type: 'volume', Source: volumeName(id), Target: WORKDIR }],
        NetworkMode: networkName(id),
      },
    });

    try {
      await container.start();
      await this.#writeResolvConf(name);
    } catch (error) {
      await remove().catch(() => undefined);

      throw error;
    }

    return {
      exec: (argv, opts) => this.#exec(name, argv, opts),
      remove: () => remove().catch(() => undefined),
    };
  }

  async #exec(name: string, argv: string[], opts: ExecOptions = {}): Promise<ExecSession> {
    const container = this.#docker.getContainer(name);
    const token = randomUUID();
    const tty = Boolean(opts.tty);

    const exec = await container.exec({
      Cmd: ['sh', '-c', WRAPPER, token, ...argv],
      AttachStdin: Boolean(opts.stdin),
      AttachStdout: true,
      AttachStderr: true,
      Tty: tty,
      WorkingDir: opts.cwd ?? WORKDIR,
      Env: [...Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`), `${EXEC_TAG}=${token}`],
      ...(tty && opts.cols && opts.rows ? { ConsoleSize: [opts.rows, opts.cols] } : {}),
    });
    const stream = await exec.start({ hijack: true, stdin: Boolean(opts.stdin), Tty: tty });

    const pending: Uint8Array[] = [];
    let listener: ((chunk: Uint8Array) => void) | undefined;
    const emit = (chunk: Uint8Array) => (listener ? listener(chunk) : pending.push(chunk));

    if (tty) {
      stream.on('data', emit);
    } else {
      const out = new PassThrough();
      out.on('data', emit);
      this.#docker.modem.demuxStream(stream, out, out);
    }

    const exitCode = new Promise<number>((resolve, reject) => {
      stream.on('end', async () => {
        try {
          // The stream can also end because the daemon connection dropped; don't wait forever then.
          for (const started = Date.now(); Date.now() - started < EXIT_WAIT_MS;) {
            const state = await exec.inspect();

            if (!state.Running) {
              return resolve(state.ExitCode ?? -1);
            }

            await new Promise((r) => setTimeout(r, 50));
          }

          resolve(-1);
        } catch (error) {
          reject(error);
        }
      });
      stream.on('error', reject);
    });

    return {
      write: (data) => stream.write(data),
      end: () => stream.end(),
      onData: (cb) => {
        listener = cb;
        pending.splice(0).forEach(cb);
      },
      exit: exitCode,
      resize: async (cols, rows) => {
        await exec.resize({ w: cols, h: rows });
      },
      kill: async () => {
        const killer = await container.exec({
          Cmd: ['sh', '-c', KILL_TREE, token],
          AttachStdout: true,
          AttachStderr: true,
        });
        const done = await killer.start({ hijack: true, stdin: false });
        done.resume();
        await new Promise((r) => done.on('end', r));
      },
    };
  }
}

/** Runs `cmd` in a container and exposes its stdin/stdout as one stream (a TCP tunnel when `cmd` is socat). */
export async function execDuplex(docker: Docker, container: string, cmd: string[]): Promise<Duplex> {
  const exec = await docker.getContainer(container).exec({
    Cmd: cmd,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: false,
  });
  const stream = await exec.start({ hijack: true, stdin: true });
  const out = new PassThrough();
  docker.modem.demuxStream(stream, out, new PassThrough());

  const duplex = new Duplex({
    // Like a TCP socket: once the far end hangs up the tunnel is over, and it closes.
    allowHalfOpen: false,
    read() {},
    write(chunk, _encoding, done) {
      stream.write(chunk, done);
    },
    final(done) {
      stream.end();
      done();
    },
    destroy(error, done) {
      stream.destroy();
      done(error);
    },
  });
  out.on('data', (chunk) => duplex.push(chunk));
  stream.on('end', () => {
    duplex.push(null);

    // An idle tunnel has no reader to notice the end: without this an HTTP agent keeps it pooled and reuses it dead.
    duplex.read(0);
  });
  stream.on('error', (error: Error) => duplex.destroy(error));

  return duplex;
}
