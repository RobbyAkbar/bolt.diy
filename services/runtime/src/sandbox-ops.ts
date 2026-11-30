import { StringDecoder } from 'node:string_decoder';
import {
  parseInotifyLine,
  parseListeningPorts,
  parseReaddir,
  resolveProjectPath,
  WORKDIR,
  type WatchEventType,
} from './parse.js';
import type { SandboxProvider } from './provider.js';

export type WatchEvent = { type: WatchEventType; path: string };

export type SandboxOps = {
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  mkdir(path: string, recursive: boolean): Promise<void>;
  rm(path: string, opts: { recursive?: boolean; force?: boolean }): Promise<void>;
  readdir(path: string): Promise<{ name: string; type: 'file' | 'dir' }[]>;
  watch(cb: (events: WatchEvent[]) => void): () => void;
  watchPorts(cb: (port: number, state: 'open' | 'close') => void): () => void;
  runStatus(): Promise<unknown | undefined>;
  watchRun(cb: (status: unknown) => void, intervalMs?: number): () => void;
};

class FsError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const DEFAULT_MAX_READ_BYTES = 50 * 1024 * 1024;

export function createSandboxOps(
  provider: SandboxProvider,
  id: string,
  { maxReadBytes = DEFAULT_MAX_READ_BYTES }: { maxReadBytes?: number } = {},
): SandboxOps {
  // Every command is argv, never an interpolated shell string, so file names cannot inject commands.
  async function run(argv: string[], input?: Uint8Array): Promise<Buffer> {
    const session = await provider.exec(id, argv, { stdin: input !== undefined });
    const chunks: Uint8Array[] = [];
    session.onData((chunk) => chunks.push(chunk));

    if (input !== undefined) {
      session.write(input);
      session.end();
    }

    const code = await session.exit;
    const out = Buffer.concat(chunks);

    if (code !== 0) {
      const message = out.toString('utf8').trim() || `${argv[0]} exited with ${code}`;
      throw new FsError(message, /No such file or directory/.test(message) ? 'ENOENT' : undefined);
    }

    return out;
  }

  // undefined = no usable status (runner missing, failing, or garbled); never throws.
  async function runStatus(): Promise<unknown | undefined> {
    try {
      const out = (await run(['rakit-run', 'status', '--json'])).toString('utf8').trim();

      return JSON.parse(out.split('\n').at(-1)!);
    } catch {
      return undefined;
    }
  }

  return {
    // Bounded: a symlink to /dev/zero (or a huge file) must not grow the service's memory without limit.
    readFile: async (p) => {
      const out = await run(['head', '-c', String(maxReadBytes + 1), '--', resolveProjectPath(p)]);

      if (out.length > maxReadBytes) {
        throw new FsError(`File is larger than ${maxReadBytes} bytes`, 'EFBIG');
      }

      return new Uint8Array(out);
    },

    writeFile: async (p, data) => {
      await run(['sh', '-c', 'cat > "$1"', '_', resolveProjectPath(p)], data);
    },

    mkdir: async (p, recursive) => {
      await run(recursive ? ['mkdir', '-p', '--', resolveProjectPath(p)] : ['mkdir', '--', resolveProjectPath(p)]);
    },

    rm: async (p, { recursive, force }) => {
      const flags = `${recursive ? 'r' : ''}${force ? 'f' : ''}`;
      await run(['rm', ...(flags ? [`-${flags}`] : []), '--', resolveProjectPath(p)]);
    },

    readdir: async (p) =>
      parseReaddir(
        (
          await run(['find', resolveProjectPath(p), '-mindepth', '1', '-maxdepth', '1', '-printf', '%y %f\\0'])
        ).toString('utf8'),
      ),

    watch: (cb) => {
      let stopped = false;
      let pending: WatchEvent[] = [];
      let timer: NodeJS.Timeout | undefined;
      let partial = '';
      const decoder = new StringDecoder('utf8');

      const session = provider.exec(id, [
        'inotifywait',
        '-m',
        '-r',
        '-q',
        '-e',
        'create,close_write,delete,moved_to,moved_from',
        '--exclude',
        '(^|/)(node_modules|\\.git)(/|$)',
        '--format',
        '%w,%e,%f',
        WORKDIR,
      ]);

      // A stopped or vanished sandbox makes exec reject; that must never become an unhandled rejection.
      session
        .then((s) => {
          s.exit.catch(() => undefined);

          if (stopped) {
            return s.kill();
          }

          s.onData((chunk) => {
            const lines = (partial + decoder.write(Buffer.from(chunk))).split('\n');
            partial = lines.pop() ?? '';

            for (const line of lines) {
              const event = parseInotifyLine(line);

              if (event) {
                pending.push(event);
              }
            }

            // Same 100 ms batching as the WebContainer watcher (bufferWatchEvents(100, …)).
            timer ??= setTimeout(() => {
              timer = undefined;

              const batch = pending;
              pending = [];

              if (batch.length && !stopped) {
                cb(batch);
              }
            }, 100);
          });
        })
        .catch(() => undefined);

      return () => {
        stopped = true;
        clearTimeout(timer);
        void session.then((s) => s.kill()).catch(() => undefined);
      };
    },

    watchPorts: (cb) => {
      let open = new Set<number>();
      let busy = false;

      const poll = async () => {
        if (busy) {
          return;
        }

        busy = true;

        try {
          const out = await run(['sh', '-c', 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null; true']);
          const now = new Set(parseListeningPorts(out.toString('utf8')));
          now.forEach((port) => open.has(port) || cb(port, 'open'));
          open.forEach((port) => now.has(port) || cb(port, 'close'));
          open = now;
        } catch {
          // Sandbox stopping or restarting; the next poll catches up.
        } finally {
          busy = false;
        }
      };

      const interval = setInterval(poll, 1000);
      void poll();

      return () => clearInterval(interval);
    },

    runStatus,

    watchRun: (cb, intervalMs = 2000) => {
      let last: string | undefined;
      let busy = false;

      const poll = async () => {
        if (busy) {
          return;
        }

        busy = true;

        try {
          const status = await runStatus();
          const key = status === undefined ? undefined : JSON.stringify(status);

          if (key !== undefined && key !== last) {
            last = key;
            cb(status);
          }
        } finally {
          busy = false;
        }
      };

      const interval = setInterval(poll, intervalMs);
      void poll();

      return () => clearInterval(interval);
    },
  };
}
