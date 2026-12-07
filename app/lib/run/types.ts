// Mirrors RunStatus in services/runtime/src/runner/rakit-run.ts; keep the two in sync.

export type RunProcessState = 'stopped' | 'starting' | 'running' | 'failed' | 'exited' | 'blocked';

/** Ports that are databases/queues/etc., never a web preview. */
export const NON_WEB_PORTS = new Set([22, 25, 1433, 1521, 2181, 3306, 5432, 5672, 6379, 9092, 11211, 27017]);

export interface RunProcessStatus {
  name: string;
  state: RunProcessState;
  port?: number;
  preview?: boolean;
  pid?: number;
  exitCode?: number;
  startedAt?: number;
  readyAt?: number;
  error?: string;
  logTail?: string[];
}

export interface RunJob {
  id: string;
  action: 'up' | 'down' | 'restart';
  names: string[];
  state: 'running' | 'done';
  startedAt: number;
  finishedAt?: number;
}

export interface RunStatus {
  runner: string;
  config: 'ok' | 'missing' | 'invalid';
  error?: string;
  job?: RunJob;
  setup?: { state: 'running' | 'ok' | 'failed'; step?: string; error?: string; logTail?: string[] };

  /** From run.json; without a valid run.json, the alive processes from state (as running). */
  processes: RunProcessStatus[];

  /** Set by up/down/restart when they followed another job instead of running their own. */
  busy?: Pick<RunJob, 'action' | 'names'>;
}

const STATES = ['stopped', 'starting', 'running', 'failed', 'exited', 'blocked'];
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function parseRunStatus(value: unknown): RunStatus | undefined {
  const v = value as Partial<RunStatus> | null;

  if (
    typeof v !== 'object' ||
    v === null ||
    typeof v.runner !== 'string' ||
    !['ok', 'missing', 'invalid'].includes(v.config as string) ||
    !Array.isArray(v.processes) ||
    !v.processes.every((p) => p && typeof p.name === 'string' && STATES.includes(p.state))
  ) {
    return undefined;
  }

  return v as RunStatus;
}

/** Names are validated, so they are shell-safe without quoting. */
export function runCommand(action: 'up' | 'down' | 'restart' | 'status', names: string[] = [], waitSeconds?: number) {
  for (const name of names) {
    if (!NAME_RE.test(name)) {
      throw new Error(`Invalid process name: ${name}`);
    }
  }

  const wait = action !== 'status' && waitSeconds !== undefined ? ` --wait ${waitSeconds}` : '';

  return `rakit-run ${action} --json${wait}${names.map((n) => ` ${n}`).join('')}`;
}
