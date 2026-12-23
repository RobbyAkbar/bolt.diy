/**
 * Vendor-neutral runtime the workbench talks to. Implementations: WebContainer
 * (in the browser) today; a remote sandbox later. Keep this file free of
 * `@webcontainer/api` imports.
 */
export type RuntimeKind = 'webcontainer' | 'remote';

/** Above this a file's body is not read into the file map (`contentOmitted`). */
export const MAX_WATCH_CONTENT_BYTES = 1024 * 1024;

export interface RuntimeDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
}

export interface RuntimeFs {
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: 'utf8' | 'utf-8'): Promise<string>;
  writeFile(path: string, data: string | Uint8Array, options?: string | { encoding?: string | null }): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  readdir(path: string): Promise<string[]>;
  readdir(path: string, options: { withFileTypes: true }): Promise<RuntimeDirent[]>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface RuntimeProcess {
  output: ReadableStream<string>;
  input: WritableStream<string>;
  exit: Promise<number>;
  kill(): void;
  resize(dimensions: TerminalSize): void;
}

export interface RuntimeWatchEvent {
  type: 'change' | 'add_file' | 'remove_file' | 'add_dir' | 'remove_dir' | 'update_directory';
  path: string;
  buffer?: Uint8Array;

  /** The file exists but its bytes were not sent (too large), so `buffer` is not its content. */
  contentOmitted?: true;
}

export interface RuntimeWatchOptions {
  include?: string[];
  exclude?: string[];
  includeContent?: boolean;
}

export type Unsubscribe = () => void;

export interface Runtime {
  readonly kind: RuntimeKind;
  readonly workdir: string;
  readonly fs: RuntimeFs;

  /** Only on the remote runtime: the backing sandbox (container deploys build from it). */
  readonly remote?: { sandboxId(): Promise<string>; fresh(): Promise<boolean>; settle(): Promise<void> };
  spawn(
    command: string,
    args?: string[],
    options?: { cwd?: string; env?: Record<string, string>; terminal?: TerminalSize },
  ): Promise<RuntimeProcess>;

  /** Interactive shell that emits bolt's OSC 654 markers (interactive / exit / prompt). */
  spawnShell(options?: { terminal?: TerminalSize }): Promise<RuntimeProcess>;

  /** Non-interactive `<shell> -c <command>` in the project workdir. */
  exec(command: string): Promise<RuntimeProcess>;
  watchPaths(options: RuntimeWatchOptions, callback: (events: RuntimeWatchEvent[]) => void): Unsubscribe;
  on(event: 'port', listener: (port: number, type: 'open' | 'close', url: string) => void): Unsubscribe;
  on(event: 'server-ready', listener: (port: number, url: string) => void): Unsubscribe;

  /** Remote only: the project's run status as the runtime reports it (unvalidated); the last one is replayed to new listeners. */
  on(event: 'run-status', listener: (status: unknown) => void): Unsubscribe;

  /** Remote only: a fresh link to a preview. The one a port event carries stops working after a minute. */
  previewUrl?(port: number): Promise<string>;
}
