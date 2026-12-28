import type { Duplex } from 'node:stream';

/**
 * A sandbox backend. Only lifecycle and `exec` are provider-specific; files, watching and ports are built
 * on top of `exec` (see sandbox-ops.ts), so a new backend (gVisor, E2B, …) only implements this.
 */
export interface SandboxSpec {
  id: string;
  owner: string;
  chatId: string;
  image: string;
  cpus: number;
  memoryBytes: number;
  pidsLimit: number;
}

export interface SandboxInfo {
  id: string;
  owner: string;
  chatId: string;
  running: boolean;

  /** When a stopped sandbox stopped (ms epoch), as recorded by the backend. */
  stoppedAt?: number;
}

export interface ExecOptions {
  tty?: boolean;
  cols?: number;
  rows?: number;
  stdin?: boolean;
  cwd?: string;
  env?: Record<string, string>;
}

export interface ExecSession {
  write(data: string | Uint8Array): void;

  /** Close stdin. */
  end(): void;

  /** stdout and stderr, merged. Chunks emitted before the first listener are replayed to it. */
  onData(cb: (chunk: Uint8Array) => void): void;
  exit: Promise<number>;
  resize(cols: number, rows: number): Promise<void>;
  kill(): Promise<void>;
}

/** A short-lived container next to a sandbox, sharing its project volume (the only place network git credentials may exist). */
export interface HelperSession {
  exec(argv: string[], opts?: ExecOptions): Promise<ExecSession>;

  /** Force-removes the container; never throws. */
  remove(): Promise<void>;
}

export interface SandboxProvider {
  /** Create the sandbox if missing, start it if stopped. `createdVolume`: the project volume did not exist before this call. */
  ensure(spec: SandboxSpec): Promise<{ createdVolume: boolean }>;
  stop(id: string): Promise<void>;
  destroy(id: string, opts?: { removeVolume?: boolean }): Promise<void>;
  exec(id: string, argv: string[], opts?: ExecOptions): Promise<ExecSession>;
  list(): Promise<SandboxInfo[]>;

  /** A raw TCP stream to `port` inside the sandbox (previews, HMR). */
  connect(id: string, port: number): Promise<Duplex>;

  /** A fresh container from sandbox `id`'s image that mounts its project volume and runs nothing but `sleep`. */
  helper(id: string): Promise<HelperSession>;
}
