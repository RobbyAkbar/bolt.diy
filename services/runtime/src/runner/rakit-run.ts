import fs from 'node:fs';
import path from 'node:path/posix';

// Single self-contained file (node:* imports only, no TS-only runtime syntax): it is compiled and copied into
// sandboxes as `rakit-run`. Nothing may run at import time; the service imports helpers from here.

export const RUNNER_VERSION = '1';

export interface SetupStep {
  name: string;
  command: string;
  /** Absolute. */
  cwd: string;
  timeoutMs: number;
}

export interface RunProcessConfig {
  name: string;
  command: string;
  /** Absolute. */
  cwd: string;
  port?: number;
  after: string[];
  preview: boolean;
  env: Record<string, string>;
  readyTimeoutMs: number;
}

export interface RunConfig {
  setup: SetupStep[];
  processes: RunProcessConfig[];
}

export class RunConfigError extends Error {}

const MAX_BYTES = 64 * 1024;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

type Obj = Record<string, unknown>;

function fail(message: string): never {
  throw new RunConfigError(message);
}

function object(value: unknown, where: string, allowed?: string[]): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${where} must be an object`);
  }

  for (const key of Object.keys(value)) {
    if (allowed && !allowed.includes(key)) {
      fail(`${where}: unknown field "${key}"`);
    }
  }

  return value as Obj;
}

function str(value: unknown, where: string): string {
  if (typeof value !== 'string' || value === '') {
    fail(`${where} must be a non-empty string`);
  }

  return value;
}

function int(value: unknown, where: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    fail(`${where} must be an integer between 1 and ${max}`);
  }

  return value;
}

function name(value: unknown, where: string, seen: Set<string>): string {
  const n = str(value, `${where}.name`);

  if (!NAME_RE.test(n)) {
    fail(`${where}.name "${n}" must match ${NAME_RE}`);
  }

  if (seen.has(n)) {
    fail(`duplicate name "${n}"`);
  }

  seen.add(n);

  return n;
}

function cwdOf(value: unknown, where: string, projectDir: string): string {
  if (value === undefined) {
    return projectDir;
  }

  const rel = str(value, `${where}.cwd`);
  const abs = path.resolve(projectDir, rel);

  if (path.isAbsolute(rel) || (abs !== projectDir && !abs.startsWith(projectDir + '/'))) {
    fail(`${where}.cwd must be relative and stay inside the project: ${rel}`);
  }

  return abs;
}

export function parseRunConfig(text: string, projectDir = '/home/project'): RunConfig {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) {
    fail('run.json is larger than 64 KB');
  }

  let raw: unknown;

  try {
    raw = JSON.parse(text);
  } catch (error) {
    fail(`Invalid JSON: ${(error as Error).message}`);
  }

  const top = object(raw, 'run.json', ['version', 'setup', 'processes']);

  if (top.version !== 1) {
    fail('version must be 1 (unknown recipe version)');
  }

  const seen = new Set<string>();
  const setupRaw = top.setup ?? [];

  if (!Array.isArray(setupRaw)) {
    fail('setup must be an array');
  }

  const setup = setupRaw.map((item, i): SetupStep => {
    const where = `setup[${i}]`;
    const o = object(item, where, ['name', 'command', 'cwd', 'timeout']);

    return {
      name: name(o.name, where, seen),
      command: str(o.command, `${where}.command`),
      cwd: cwdOf(o.cwd, where, projectDir),
      timeoutMs: (o.timeout === undefined ? 1800 : int(o.timeout, `${where}.timeout`, 3600)) * 1000,
    };
  });

  if (!Array.isArray(top.processes) || top.processes.length < 1 || top.processes.length > 10) {
    fail('processes must be an array of 1 to 10 items');
  }

  const ports = new Set<number>();
  const processes = top.processes.map((item, i): RunProcessConfig => {
    const where = `processes[${i}]`;
    const o = object(item, where, ['name', 'command', 'cwd', 'port', 'after', 'preview', 'env', 'readyTimeout']);
    const port = o.port === undefined ? undefined : int(o.port, `${where}.port`, 65535);

    if (port !== undefined) {
      if (ports.has(port)) {
        fail(`${where}.port ${port} is used by another process`);
      }

      ports.add(port);
    }

    const after = o.after ?? [];

    if (!Array.isArray(after)) {
      fail(`${where}.after must be an array`);
    }

    if (o.preview !== undefined && typeof o.preview !== 'boolean') {
      fail(`${where}.preview must be a boolean`);
    }

    const env: Record<string, string> = {};

    for (const [k, v] of Object.entries(object(o.env ?? {}, `${where}.env`))) {
      if (k === '' || typeof v !== 'string') {
        fail(`${where}.env values must be strings with non-empty keys`);
      }

      env[k] = v;
    }

    return {
      name: name(o.name, where, seen),
      command: str(o.command, `${where}.command`),
      cwd: cwdOf(o.cwd, where, projectDir),
      port,
      after: after.map((a, j) => str(a, `${where}.after[${j}]`)),
      preview: o.preview === true,
      env,
      readyTimeoutMs: (o.readyTimeout === undefined ? 180 : int(o.readyTimeout, `${where}.readyTimeout`, 900)) * 1000,
    };
  });

  const previews = processes.filter((p) => p.preview);

  if (previews.length > 1) {
    fail('only one process may set preview');
  }

  if (previews[0] && previews[0].port === undefined) {
    fail(`preview process "${previews[0].name}" needs a port`);
  }

  const names = new Set(processes.map((p) => p.name));

  for (const p of processes) {
    for (const a of p.after) {
      if (!names.has(a)) {
        fail(`"${p.name}" waits for unknown process "${a}"`);
      }
    }
  }

  const config = { setup, processes };

  startOrder(config); // throws on a cycle

  return config;
}

/** Topological order, stable by config order. With `names`, only those plus their transitive `after` dependencies. */
export function startOrder(config: RunConfig, names?: string[]): string[] {
  const byName = new Map(config.processes.map((p) => [p.name, p]));
  const wanted = new Set<string>();
  const add = (n: string) => {
    if (!wanted.has(n)) {
      wanted.add(n);
      byName.get(n)?.after.forEach(add);
    }
  };

  (names ?? [...byName.keys()]).forEach(add);

  const order: string[] = [];
  const pending = config.processes.filter((p) => wanted.has(p.name));

  while (pending.length > 0) {
    const i = pending.findIndex((p) => p.after.every((a) => order.includes(a)));

    if (i < 0) {
      fail(`dependency cycle between: ${pending.map((p) => p.name).join(', ')}`);
    }

    order.push(pending.splice(i, 1)[0].name);
  }

  return order;
}

/** Reverse start order. With `names`, also the processes that transitively depend on them. */
export function stopOrder(config: RunConfig, names?: string[]): string[] {
  const wanted = new Set(names ?? config.processes.map((p) => p.name));

  for (let grew = true; grew; ) {
    grew = false;

    for (const p of config.processes) {
      if (!wanted.has(p.name) && p.after.some((a) => wanted.has(a))) {
        wanted.add(p.name);
        grew = true;
      }
    }
  }

  return startOrder(config).reverse().filter((n) => wanted.has(n));
}

/** Listening TCP ports (state 0A) from /proc/net/tcp and /proc/net/tcp6 contents, unique and ascending. */
export function parseListeningPorts(procNetTcp: string): number[] {
  const ports = new Set<number>();

  for (const line of procNetTcp.split('\n')) {
    const [, local, , state] = line.trim().split(/\s+/);

    if (state === '0A' && local?.includes(':')) {
      ports.add(parseInt(local.split(':')[1], 16));
    }
  }

  return [...ports].sort((a, b) => a - b);
}

export class RunnerPaths {
  readonly root: string;
  readonly procRoot: string;

  constructor(root = '/var/lib/rakit', procRoot = '/proc') {
    this.root = root;
    this.procRoot = procRoot;
  }

  state(name: string): string {
    return path.join(this.root, 'state', `${name}.json`);
  }

  log(name: string): string {
    return path.join(this.root, 'logs', `${name}.log`);
  }

  get job(): string {
    return path.join(this.root, 'job.json');
  }

  get lock(): string {
    return path.join(this.root, 'lock');
  }
}

export interface ProcessState {
  name: string;
  pid: number;
  starttime: string;
  port?: number;
  startedAt: number;
  readyAt?: number;
  exitCode?: number;
  failed?: string;
  blocked?: boolean;
}

export interface Job {
  id: string;
  action: 'up' | 'down' | 'restart';
  names: string[];
  state: 'running' | 'done';
  workerPid?: number;
  workerStarttime?: string;
  startedAt: number;
  finishedAt?: number;
}

function readJson<T>(file: string): T | undefined {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));

    return v !== null && typeof v === 'object' ? (v as T) : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(value));
  fs.renameSync(`${file}.${process.pid}.tmp`, file);
}

export const readState = (paths: RunnerPaths, name: string): ProcessState | undefined =>
  readJson<ProcessState>(paths.state(name));

export const writeState = (paths: RunnerPaths, s: ProcessState): void => writeJson(paths.state(s.name), s);

export const removeState = (paths: RunnerPaths, name: string): void => fs.rmSync(paths.state(name), { force: true });

export function listStateNames(paths: RunnerPaths): string[] {
  try {
    return fs
      .readdirSync(path.join(paths.root, 'state'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5));
  } catch {
    return [];
  }
}

/** Field 22 of /proc/<pid>/stat; parsed after the last ')' because comm may contain spaces and parentheses. */
export function procStarttime(paths: RunnerPaths, pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(path.join(paths.procRoot, String(pid), 'stat'), 'utf8');

    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || undefined;
  } catch {
    return undefined;
  }
}

/** The pid exists, is the same process (starttime), and carries the RAKIT_RUN=<name> tag (guards against pid reuse). */
export function isAlive(paths: RunnerPaths, s: ProcessState): boolean {
  if (procStarttime(paths, s.pid) !== s.starttime) {
    return false;
  }

  try {
    const environ = fs.readFileSync(path.join(paths.procRoot, String(s.pid), 'environ'), 'utf8');

    return environ.split('\0').includes(`RAKIT_RUN=${s.name}`);
  } catch {
    return false;
  }
}

const pidAlive = (paths: RunnerPaths, pid: number | undefined, starttime: string | undefined) =>
  pid !== undefined && starttime !== undefined && procStarttime(paths, pid) === starttime;

export function readJob(paths: RunnerPaths): Job | undefined {
  const job = readJson<Job>(paths.job);

  if (job?.state === 'running' && !pidAlive(paths, job.workerPid, job.workerStarttime)) {
    return { ...job, state: 'done' };
  }

  return job;
}

export const writeJob = (paths: RunnerPaths, job: Job): void => writeJson(paths.job, job);

const LOCK_NO_OWNER_GRACE_MS = 10_000;
const rand = () => Math.random().toString(36).slice(2);

/**
 * The lock dir is built under a temp name (owner file inside) and renamed into place, so a live lock always has
 * its owner file; renaming onto an existing non-empty dir fails, which means "held". A stale lock is renamed
 * away before deletion so only one reaper wins.
 */
export function tryLock(paths: RunnerPaths): boolean {
  fs.mkdirSync(paths.root, { recursive: true });

  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = `${paths.lock}.${process.pid}.${rand()}`;

    fs.mkdirSync(tmp);
    writeJson(path.join(tmp, 'owner'), { pid: process.pid, starttime: procStarttime(paths, process.pid) });

    try {
      fs.renameSync(tmp, paths.lock);

      return true;
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });

      const code = (err as NodeJS.ErrnoException).code;

      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
        throw err;
      }
    }

    const ownerFile = path.join(paths.lock, 'owner');
    const owner = readJson<{ pid?: number; starttime?: string }>(ownerFile);

    if (owner) {
      if (pidAlive(paths, owner.pid, owner.starttime)) {
        return false;
      }
    } else {
      try {
        // no readable owner can only be corruption (or a lock being removed): hold it until it is old
        if (Date.now() - fs.statSync(paths.lock).mtimeMs < LOCK_NO_OWNER_GRACE_MS) {
          return false;
        }
      } catch {
        continue; // vanished meanwhile
      }
    }

    const stale = `${paths.lock}.stale.${process.pid}.${rand()}`;

    try {
      fs.renameSync(paths.lock, stale);
    } catch {
      continue; // someone else reaped it; retry the take
    }

    // we may have moved a fresh lock taken after we read the owner: put it back
    const moved = readJson<{ pid?: number; starttime?: string }>(path.join(stale, 'owner'));

    if (moved && (moved.pid !== owner?.pid || moved.starttime !== owner?.starttime) && pidAlive(paths, moved.pid, moved.starttime)) {
      try {
        fs.renameSync(stale, paths.lock);
      } catch {
        // lost the restore race; nothing more to do
      }

      return false;
    }

    fs.rmSync(stale, { recursive: true, force: true });
  }

  return false;
}

export const unlock = (paths: RunnerPaths): void => fs.rmSync(paths.lock, { recursive: true, force: true });

/** Keep the last half of the file once it exceeds maxBytes. */
export function capLog(file: string, maxBytes = 5 * 1024 * 1024): void {
  try {
    if (fs.statSync(file).size <= maxBytes) {
      return;
    }

    const buf = fs.readFileSync(file);

    fs.writeFileSync(file, buf.subarray(buf.length - Math.floor(maxBytes / 2)));
  } catch {
    // missing file: nothing to cap
  }
}
