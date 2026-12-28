import type {
  Runtime,
  RuntimeDirent,
  RuntimeFs,
  RuntimeProcess,
  RuntimeWatchEvent,
  RuntimeWatchOptions,
  TerminalSize,
  Unsubscribe,
} from './types';
import { MAX_WATCH_CONTENT_BYTES } from './types';
import { NON_WEB_PORTS } from '~/lib/run/types';
import type { PreviewError } from '~/utils/previewErrors';

/** The runtime service could not give us a sandbox (e.g. all are busy); the message is meant for the user. */
export class RuntimeUnavailableError extends Error {}

const WORKDIR = '/home/project';
const CONTROL = '\u0000';
const MAX_RECONNECT_DELAY_MS = 30_000;

// Below the runtime's idle timeout; a visible tab keeps its sandbox alive.
const HEARTBEAT_MS = 240_000;

// Linux hands out ports from 32768 up to tooling (esbuild, inspectors); apps listen below. Each preview costs a cert.
const FIRST_EPHEMERAL_PORT = 32768;

// Databases, caches and brokers a Remote project runs next to its app; they never serve a page.

type Options = {
  baseUrl: string;

  /** The project's sandbox id (the runtime asks the app who may open it). */
  sandboxId: () => string | undefined;
  onSandboxId: (cb: (id: string) => void) => () => void;
  origin?: string;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  visibility?: () => DocumentVisibilityState;

  /** Calls back once, the next time the page is shown. */
  onVisible?: (cb: () => void) => void;

  /** Where previews post their errors (the bolt window); see the runtime service's error reporter. */
  messages?: Pick<EventTarget, 'addEventListener'>;
  onPreviewError?: (error: PreviewError) => void;
};

type Sandbox = { id: string; previewDomain: string; fresh?: boolean };
type PortListener = (port: number, type: 'open' | 'close', url: string) => void;
type ReadyListener = (port: number, url: string) => void;
type Watcher = { options: RuntimeWatchOptions; callback: (events: RuntimeWatchEvent[]) => void };

const fsError = (message: string, code?: string) => Object.assign(new Error(message), code ? { code } : {});

type ErrorBody = { error: string; code?: string };

const errorBody = async (res: Response): Promise<ErrorBody> =>
  ((await res.json().catch(() => undefined)) as ErrorBody | undefined) ?? {
    error: `Runtime service answered ${res.status}`,
  };

/** `**​/name` and `name` patterns match a path segment or suffix; enough for bolt's own exclude lists. */
const excluded = (path: string, patterns: string[] = []) =>
  patterns.some((pattern) => {
    const name = pattern.replace(/^\*\*\//, '');
    return path.split('/').includes(name) || path.endsWith(`/${name}`);
  });

export function createRemoteRuntime(options: Options): Runtime {
  const request = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const socketImpl = options.WebSocket ?? WebSocket;
  const origin = options.origin ?? globalThis.location?.origin ?? '';
  const wsBase = `${origin.replace(/^http/, 'ws')}${options.baseUrl}`;

  const watchers = new Set<Watcher>();
  const portListeners = new Set<PortListener>();
  const readyListeners = new Set<ReadyListener>();
  const previewUrls = new Map<number, string>();
  const runListeners = new Set<(status: unknown) => void>();

  let lastRunStatus: { value: unknown } | undefined;

  const visibility =
    options.visibility ?? (() => (typeof document === 'undefined' ? 'hidden' : document.visibilityState));

  const onVisible =
    options.onVisible ??
    ((cb: () => void) => {
      if (typeof document === 'undefined') {
        return;
      }

      const listener = () => {
        if (document.visibilityState === 'visible') {
          document.removeEventListener('visibilitychange', listener);
          cb();
        }
      };
      document.addEventListener('visibilitychange', listener);
    });

  const messages = options.messages ?? (typeof window === 'undefined' ? undefined : window);
  messages?.addEventListener('message', (event) => {
    const { origin, data } = event as MessageEvent;
    const port = [...previewUrls].find(([, url]) => new URL(url).origin === origin)?.[0];

    // Only previews this page opened may raise alerts; anything else can post messages too.
    if (port === undefined || data?.type !== 'bolt-preview-error') {
      return;
    }

    options.onPreviewError?.({
      type: data.kind === 'PREVIEW_UNHANDLED_REJECTION' ? 'PREVIEW_UNHANDLED_REJECTION' : 'PREVIEW_UNCAUGHT_EXCEPTION',
      message: String(data.message ?? ''),
      stack: String(data.stack ?? ''),
      pathname: String(data.pathname ?? ''),
      search: String(data.search ?? ''),
      hash: String(data.hash ?? ''),
      port,
    });
  });

  let sandbox: Promise<Sandbox> | undefined;
  let reconnectDelay = 1000;

  const waitForSandboxId = () =>
    new Promise<string>((resolve) => {
      const current = options.sandboxId();

      if (current) {
        resolve(current);
        return;
      }

      let done = false;

      const off = options.onSandboxId((id) => {
        if (!done) {
          done = true;
          queueMicrotask(() => off?.());
          resolve(id);
        }
      });
    });

  // Opened lazily: a project's sandbox id is known only once the project is open.
  const open = () =>
    (sandbox ??= (async () => {
      const sandboxId = await waitForSandboxId();

      const res = await request(`${options.baseUrl}/sandboxes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sandboxId }),
      });

      if (!res.ok) {
        const { error } = await errorBody(res);
        throw res.status === 503 ? new RuntimeUnavailableError(error) : new Error(error);
      }

      const opened = (await res.json()) as Sandbox;
      listen(opened);

      return opened;
    })().catch((error) => {
      sandbox = undefined;
      throw error;
    }));

  async function call(path: string, init?: RequestInit, retried = false): Promise<Response> {
    const { id } = await open();
    const res = await request(`${options.baseUrl}/sandboxes/${id}${path}`, init);

    // The sandbox was idle-stopped or the service restarted: open it again (starts it) and retry once.
    if (!retried && res.status >= 500 && res.status !== 503) {
      sandbox = undefined;
      return call(path, init, true);
    }

    if (!res.ok) {
      const { error, code } = await errorBody(res);
      throw fsError(error, code);
    }

    return res;
  }

  const fsPath = (endpoint: string, path: string) => `${endpoint}?path=${encodeURIComponent(path)}`;

  const post = (endpoint: string, body: unknown) =>
    call(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const fs = {
    readFile: async (path: string, encoding?: string) => {
      const bytes = new Uint8Array(await (await call(fsPath('/fs', path))).arrayBuffer());
      return encoding ? new TextDecoder().decode(bytes) : bytes;
    },
    writeFile: async (path: string, data: string | Uint8Array) => {
      await call(fsPath('/fs', path), { method: 'PUT', body: data as BodyInit });
    },
    mkdir: async (path: string, opts?: { recursive?: boolean }) => {
      await post('/fs/mkdir', { path, recursive: Boolean(opts?.recursive) });
    },
    readdir: async (path: string, opts?: { withFileTypes?: boolean }) => {
      const entries = (await (await call(fsPath('/fs/dir', path))).json()) as { name: string; type: 'file' | 'dir' }[];

      return opts?.withFileTypes
        ? entries.map((entry): RuntimeDirent => ({
            name: entry.name,
            isFile: () => entry.type === 'file',
            isDirectory: () => entry.type === 'dir',
          }))
        : entries.map((entry) => entry.name);
    },
    rm: async (path: string, opts?: { recursive?: boolean; force?: boolean }) => {
      await post('/fs/rm', { path, recursive: Boolean(opts?.recursive), force: Boolean(opts?.force) });
    },
  } as RuntimeFs;

  async function withContent(events: RuntimeWatchEvent[]) {
    return Promise.all(
      events.map(async (event) => {
        if (event.type !== 'add_file' && event.type !== 'change') {
          return event;
        }

        try {
          const buffer = (await fs.readFile(event.path)) as Uint8Array;
          return buffer.byteLength <= MAX_WATCH_CONTENT_BYTES
            ? { ...event, buffer }
            : { ...event, contentOmitted: true as const };
        } catch {
          return event; // deleted again before we could read it
        }
      }),
    );
  }

  function scheduleReopen() {
    setTimeout(() => {
      /*
       * Opening a sandbox stops the user's other ones over the per-user limit (1 by default). A page nobody looks at
       * therefore waits: taking its sandbox back would stop the workspace in use, whose page would take it back in turn.
       */
      if (visibility() !== 'visible') {
        onVisible(() => {
          reconnectDelay = 1000;
          scheduleReopen();
        });

        return;
      }

      sandbox = undefined;
      open().catch(scheduleReopen);
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
  }

  function listen({ id }: Sandbox) {
    const socket = new socketImpl(`${wsBase}/sandboxes/${id}/events`);

    let heartbeat: ReturnType<typeof setInterval> | undefined;

    socket.addEventListener('open', () => {
      reconnectDelay = 1000;
      heartbeat = setInterval(() => {
        if (socket.readyState === 1 && visibility() === 'visible') {
          socket.send(JSON.stringify({ type: 'ping' }));
        }
      }, HEARTBEAT_MS);
    });

    socket.addEventListener('error', () => clearInterval(heartbeat));

    // Service restart, idle stop or a network blip: re-open the sandbox (which reconnects events) with backoff.
    socket.addEventListener('close', () => {
      clearInterval(heartbeat);
      scheduleReopen();
    });

    socket.addEventListener('message', async (event: MessageEvent) => {
      const message = JSON.parse(String(event.data));

      if (message.type === 'run') {
        lastRunStatus = { value: message.status };
        runListeners.forEach((listener) => listener(message.status));
      } else if (message.type === 'watch') {
        for (const watcher of watchers) {
          const events = (message.events as RuntimeWatchEvent[]).filter(
            (e) => !excluded(e.path, watcher.options.exclude),
          );

          if (events.length) {
            watcher.callback(watcher.options.includeContent ? await withContent(events) : events);
          }
        }
      } else if (message.type === 'port' && (message.port >= FIRST_EPHEMERAL_PORT || NON_WEB_PORTS.has(message.port))) {
        return;
      } else if (message.type === 'port' && message.state === 'open') {
        const url = await previewUrl(message.port);
        portListeners.forEach((listener) => listener(message.port, 'open', url));
        readyListeners.forEach((listener) => listener(message.port, url));
      } else if (message.type === 'port' && message.state === 'close') {
        portListeners.forEach((listener) => listener(message.port, 'close', previewUrls.get(message.port) ?? ''));
      }
    });
  }

  async function previewUrl(port: number) {
    const res = await call(`/preview-token?port=${port}`);
    const { url } = (await res.json()) as { url: string };
    previewUrls.set(port, url);

    return url;
  }

  async function run(argv: string[], terminal?: TerminalSize, interactiveShell = false): Promise<RuntimeProcess> {
    const { id } = await open();
    const size = terminal ? `&tty=1&cols=${terminal.cols}&rows=${terminal.rows}` : '';

    const socket = new socketImpl(
      `${wsBase}/sandboxes/${id}/exec?argv=${encodeURIComponent(JSON.stringify(argv))}${size}`,
    );

    const control = (message: unknown) => socket.readyState === 1 && socket.send(CONTROL + JSON.stringify(message));

    let resolveExit!: (code: number) => void;

    const exit = new Promise<number>((resolve) => (resolveExit = resolve));

    let finished = false;

    /*
     * BoltShell sends Ctrl-C before each command and then waits for a prompt it may already have buffered.
     * jsh shrugs that off; bash's readline throws away the typed-ahead characters (`npm` became `pm`).
     * At an idle prompt Ctrl-C does nothing useful, so it is not forwarded there.
     */
    let idleAtPrompt = false;

    const output = new ReadableStream<string>({
      start(controller) {
        const finish = (code: number) => {
          if (!finished) {
            finished = true;
            resolveExit(code);
            controller.close();
          }
        };

        socket.addEventListener('message', (event: MessageEvent) => {
          const text = String(event.data);

          if (text.startsWith(CONTROL)) {
            const message = JSON.parse(text.slice(1));

            if (message.type === 'exit') {
              finish(message.code);
            }

            return;
          }

          if (interactiveShell && /\x1b\]654;(?:prompt|interactive)\x07/.test(text)) {
            idleAtPrompt = true;
          }

          if (!finished) {
            controller.enqueue(text);
          }
        });
        socket.addEventListener('close', () => finish(-1));
      },
    });

    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error('Could not reach the remote runtime')));
    });

    return {
      output,
      input: new WritableStream<string>({
        write: (chunk) => {
          if (interactiveShell && idleAtPrompt && chunk === '\x03') {
            return;
          }

          if (/[\r\n]/.test(chunk)) {
            idleAtPrompt = false;
          }

          socket.send(chunk);
        },
      }),
      exit,
      resize: ({ cols, rows }) => control({ type: 'resize', cols, rows }),
      kill: () => control({ type: 'kill' }),
    };
  }

  return {
    kind: 'remote',
    workdir: WORKDIR,
    fs,
    remote: {
      sandboxId: async () => (await open()).id,
      fresh: async () => (await open()).fresh === true,
      settle: async () => {
        try {
          const { id } = await open();
          await request(`${options.baseUrl}/sandboxes/${id}/restored`, { method: 'POST' });
        } catch {
          // The marker is only an optimisation: a missed settle just means the next open reports fresh again.
        }
      },
    },
    spawn: (command, args = [], opts) => run([command, ...args], opts?.terminal),
    spawnShell: (opts) => run(['bash', '-i'], opts?.terminal ?? { cols: 80, rows: 24 }, true),
    exec: (command) => run(['bash', '-lc', command]),
    previewUrl,
    watchPaths: (watchOptions, callback): Unsubscribe => {
      const watcher = { options: watchOptions, callback };
      watchers.add(watcher);

      return () => watchers.delete(watcher);
    },
    on: ((event: 'port' | 'server-ready' | 'run-status', listener: PortListener & ReadyListener) => {
      if (event === 'run-status') {
        const runListener = listener as unknown as (status: unknown) => void;
        runListeners.add(runListener);

        if (lastRunStatus) {
          runListener(lastRunStatus.value);
        }

        return () => runListeners.delete(runListener);
      }

      const set = event === 'port' ? portListeners : readyListeners;
      set.add(listener);

      return () => set.delete(listener);
    }) as Runtime['on'],
  };
}
