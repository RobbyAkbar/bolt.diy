import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path/posix';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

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

    const n = name(o.name, where, seen);

    if (n === 'setup') {
      fail(`${where}.name "setup" is reserved for the setup log`);
    }

    return {
      name: n,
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

/** Field 22 of /proc/<pid>/stat, undefined for a zombie; parsed after the last ')' because comm may contain spaces and parentheses. */
export function procStarttime(paths: RunnerPaths, pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(path.join(paths.procRoot, String(pid), 'stat'), 'utf8');

    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');

    return fields[0] === 'Z' ? undefined : fields[19] || undefined;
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
  } catch (error) {
    // A server that switched to its own user (PostgreSQL) hides its environ, even from root; the start time matched.
    return ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');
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

// ---- status contract (mirrored in app/lib/run/types.ts) ----

export type RunProcessState = 'stopped' | 'starting' | 'running' | 'failed' | 'exited' | 'blocked';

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

export interface RunStatus {
  runner: string;
  config: 'ok' | 'missing' | 'invalid';
  error?: string;
  job?: Pick<Job, 'id' | 'action' | 'names' | 'state' | 'startedAt' | 'finishedAt'>;
  setup?: { state: 'running' | 'ok' | 'failed'; step?: string; error?: string; logTail?: string[] };

  /** From run.json; without a valid run.json, the alive processes from state (as running). */
  processes: RunProcessStatus[];

  /** Set by up/down/restart when they followed another job instead of running their own. */
  busy?: Pick<Job, 'action' | 'names'>;
}

// ---- worker and CLI ----

export interface RunnerContext {
  projectDir: string;
  paths: RunnerPaths;
  env: NodeJS.ProcessEnv;
  now(): number;

  /** 1000 in production, 50 in tests. */
  pollMs: number;

  /** argv that re-runs this runner, e.g. [process.execPath, file]. */
  self: string[];
}

type SetupState = NonNullable<RunStatus['setup']>;

const STOP_GRACE_MS = 10_000;
const READY_WITHOUT_PORT_MS = 3000;
const WORKER_START_MS = 30_000;
const LOG_TAIL_LINES = 40;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const setupFile = (paths: RunnerPaths) => path.join(paths.root, 'setup.json');
const out = (text: string) => process.stdout.write(text + '\n');

function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // BOLT_EXEC is the tag KILL_TREE kills by
  const copy = { ...env };
  delete copy.BOLT_EXEC;

  return copy;
}

function loadConfig(ctx: RunnerContext): { config?: RunConfig; state: RunStatus['config']; error?: string } {
  let text: string;

  try {
    text = fs.readFileSync(path.join(ctx.projectDir, '.rakit', 'run.json'), 'utf8');
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    return { state: missing ? 'missing' : 'invalid', error: missing ? 'no .rakit/run.json' : (err as Error).message };
  }

  try {
    return { config: parseRunConfig(text, ctx.projectDir), state: 'ok' };
  } catch (err) {
    if (err instanceof RunConfigError) {
      return { state: 'invalid', error: err.message };
    }

    throw err;
  }
}

/** `down` without names works without a valid run.json: everything still alive is "not in config" and stops. */
function configFor(ctx: RunnerContext, action: Job['action'], names: string[]): RunConfig | undefined {
  return loadConfig(ctx).config ?? (action === 'down' && names.length === 0 ? { setup: [], processes: [] } : undefined);
}

function listeningPorts(paths: RunnerPaths): number[] {
  let text = '';

  for (const file of ['tcp', 'tcp6']) {
    try {
      text += fs.readFileSync(path.join(paths.procRoot, 'net', file), 'utf8') + '\n';
    } catch {
      // no IPv6
    }
  }

  return parseListeningPorts(text);
}

function logTail(file: string, lines = LOG_TAIL_LINES): string[] {
  try {
    const fd = fs.openSync(file, 'r');

    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, lines * 1024));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);

      const text = buf.toString('utf8').replace(/\n$/, '');

      return text ? text.split('\n').slice(-lines) : [];
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** State written before this container's pid 1 started is from a previous boot: its pid may be anyone's now. */
function fromEarlierBoot(paths: RunnerPaths): (s: ProcessState) => boolean {
  const init = Number(procStarttime(paths, 1) ?? 0);

  let btime = 0;

  try {
    btime = Number(/^btime (\d+)$/m.exec(fs.readFileSync(path.join(paths.procRoot, 'stat'), 'utf8'))?.[1] ?? 0);
  } catch {
    // unknown: only the tick comparison applies
  }

  // same kernel (runc): start ticks are comparable; new kernel (Kata VM): wall clock, ticks are USER_HZ (100/s)
  return (s) =>
    (s.starttime !== '' && Number(s.starttime) < init) || (btime > 0 && s.startedAt < btime * 1000 + init * 10);
}

function processStatus(
  ctx: RunnerContext,
  p: RunProcessConfig,
  stale: (s: ProcessState) => boolean,
  jobRunning: boolean,
): RunProcessStatus {
  const st: RunProcessStatus = { name: p.name, state: 'stopped', port: p.port, preview: p.preview || undefined };
  const s = readState(ctx.paths, p.name);

  if (!s || stale(s)) {
    return st;
  }

  const log = ctx.paths.log(p.name);
  capLog(log);
  Object.assign(st, {
    pid: s.pid || undefined,
    startedAt: s.startedAt,
    readyAt: s.readyAt,
    exitCode: s.exitCode,
    error: s.failed,
  });

  if (s.blocked) {
    st.state = 'blocked';
  } else if (s.failed) {
    st.state = 'failed';
  } else if (isAlive(ctx.paths, s)) {
    st.state = s.readyAt ? 'running' : 'starting';
  } else if (s.readyAt) {
    st.state = 'exited';
  } else if (jobRunning) {
    st.state = 'starting'; // the worker has not recorded the outcome yet
  } else {
    st.state = 'failed';
    st.error = 'stopped before it was ready';
  }

  if (st.state === 'failed' || st.state === 'exited') {
    st.logTail = logTail(log);
  }

  return st;
}

export function status(ctx: RunnerContext): RunStatus {
  const { paths } = ctx;
  const job = readJob(paths);
  const loaded = loadConfig(ctx);
  const st: RunStatus = { runner: RUNNER_VERSION, config: loaded.state, error: loaded.error, processes: [] };

  if (job) {
    st.job = {
      id: job.id,
      action: job.action,
      names: job.names,
      state: job.state,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    };
  }

  const setup = readJson<SetupState>(setupFile(paths));

  if (setup) {
    capLog(paths.log('setup'));
    st.setup =
      setup.state === 'running' && job?.state !== 'running'
        ? { ...setup, state: 'failed', error: 'setup was interrupted' }
        : setup;

    if (st.setup.state === 'failed') {
      st.setup = { ...st.setup, logTail: logTail(paths.log('setup')) };
    }
  }

  const stale = fromEarlierBoot(paths);

  if (loaded.config) {
    st.processes = loaded.config.processes.map((p) => processStatus(ctx, p, stale, job?.state === 'running'));
  } else {
    // so a broken or deleted run.json does not hide servers that still run
    st.processes = listStateNames(paths).flatMap((name) => {
      const s = readState(paths, name);

      return s && !stale(s) && isAlive(paths, s)
        ? [{ name, state: 'running' as const, port: s.port, pid: s.pid, startedAt: s.startedAt, readyAt: s.readyAt }]
        : [];
    });
  }

  return st;
}

const signalGroup = (pid: number, signal: NodeJS.Signals | 0) => {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
};

/**
 * Every live process tagged RAKIT_RUN=<name>: the runner sets the tag only on what it starts, and it is inherited
 * by children that outlive their leader or setsid away. Zombies have an empty environ and are skipped.
 * The recorded leader counts too when its environ is not readable.
 */
function tagged(paths: RunnerPaths, name: string): number[] {
  const tag = `RAKIT_RUN=${name}`;
  const leader = readState(paths, name);

  let entries: string[];

  try {
    entries = fs.readdirSync(paths.procRoot);
  } catch {
    return [];
  }

  return entries
    .filter((e) => /^\d+$/.test(e) && Number(e) !== process.pid)
    .map(Number)
    .filter((pid) => {
      try {
        return fs
          .readFileSync(path.join(paths.procRoot, String(pid), 'environ'), 'utf8')
          .split('\0')
          .includes(tag);
      } catch {
        return leader?.pid === pid && isAlive(paths, leader);
      }
    });
}

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
};

/** SIGTERM to every process tagged with `name`, grace period, then SIGKILL to the ones left. */
async function stopProcess(ctx: RunnerContext, name: string): Promise<void> {
  let pids = tagged(ctx.paths, name);
  pids.forEach((pid) => signal(pid, 'SIGTERM'));

  for (const end = Date.now() + STOP_GRACE_MS; pids.length > 0 && Date.now() < end;) {
    await sleep(Math.min(ctx.pollMs, 100));
    pids = tagged(ctx.paths, name);
  }

  pids.forEach((pid) => signal(pid, 'SIGKILL'));
}

/** parseRunConfig checks cwd lexically; here symlinks are resolved. */
function cwdError(ctx: RunnerContext, cwd: string): string | undefined {
  const rel = path.relative(ctx.projectDir, cwd) || '.';

  let real: string;

  try {
    real = fs.realpathSync(cwd);
  } catch {
    return `cwd does not exist: ${rel}`;
  }

  const root = fs.realpathSync(ctx.projectDir);

  return real === root || real.startsWith(root + '/') ? undefined : `cwd leaves the project: ${rel}`;
}

function openLog(file: string, truncate: boolean): number {
  fs.mkdirSync(path.dirname(file), { recursive: true });

  if (truncate) {
    fs.writeFileSync(file, '');
  }

  return fs.openSync(file, 'a'); // O_APPEND: capLog may shorten the file while a server writes to it
}

function runStep(ctx: RunnerContext, step: SetupStep, log: string): Promise<string | undefined> {
  const fd = openLog(log, false);
  fs.writeSync(fd, `> ${step.name}: ${step.command}\n`);

  const child = spawn('bash', ['-lc', step.command], {
    cwd: step.cwd,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: cleanEnv(ctx.env),
  });
  fs.closeSync(fd);

  return new Promise((resolve) => {
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child.pid!, 'SIGKILL');
    }, step.timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve(`step "${step.name}" could not start: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve(
        timedOut
          ? `step "${step.name}" timeout after ${step.timeoutMs / 1000}s`
          : code === 0
            ? undefined
            : `step "${step.name}" exited with ${code ?? signal}`,
      );
    });
  });
}

async function runSetup(ctx: RunnerContext, config: RunConfig): Promise<boolean> {
  const file = setupFile(ctx.paths);

  if (config.setup.length === 0) {
    fs.rmSync(file, { force: true });
    return true;
  }

  const log = ctx.paths.log('setup');
  fs.closeSync(openLog(log, true));

  for (const step of config.setup) {
    writeJson(file, { state: 'running', step: step.name });

    const error = cwdError(ctx, step.cwd) ?? (await runStep(ctx, step, log));

    if (error) {
      writeJson(file, { state: 'failed', step: step.name, error });
      return false;
    }
  }

  writeJson(file, { state: 'ok' });

  return true;
}

/** Starts one process and waits until it is ready; false (and a `failed` state) otherwise. */
async function startProcess(ctx: RunnerContext, p: RunProcessConfig): Promise<boolean> {
  const { paths } = ctx;

  const failBefore = (error: string) => {
    writeState(paths, { name: p.name, pid: 0, starttime: '', port: p.port, startedAt: ctx.now(), failed: error });
    return false;
  };

  const error = cwdError(ctx, p.cwd);

  if (error) {
    return failBefore(error);
  }

  if (p.port !== undefined && listeningPorts(paths).includes(p.port)) {
    return failBefore(`port ${p.port} is already in use by another process`);
  }

  const fd = openLog(paths.log(p.name), true);

  const child = spawn('bash', ['-lc', p.command], {
    cwd: p.cwd,
    detached: true, // own process group, so stop reaches its children
    stdio: ['ignore', fd, fd],
    env: { ...cleanEnv(ctx.env), ...p.env, RAKIT_RUN: p.name },
  });
  fs.closeSync(fd);

  const pid = child.pid;

  let spawnError = '';
  let exit: number | undefined;

  child.on('error', (err) => (spawnError = err.message));

  if (pid === undefined) {
    await sleep(0); // 'error' is emitted on the next tick
    return failBefore(`could not start: ${spawnError}`);
  }

  child.on('exit', (code, signal) => {
    exit = code ?? 128 + (os.constants.signals[signal as NodeJS.Signals] ?? 0);

    const cur = readState(paths, p.name);

    if (cur?.pid === pid) {
      writeState(paths, { ...cur, exitCode: exit });
    }
  });
  child.unref();

  const startedAt = ctx.now();
  writeState(paths, { name: p.name, pid, starttime: procStarttime(paths, pid) ?? '', port: p.port, startedAt });

  const failAfter = (message: string) => {
    writeState(paths, { ...readState(paths, p.name)!, failed: message, exitCode: exit });
    return false;
  };

  for (;;) {
    if (exit !== undefined) {
      await stopProcess(ctx, p.name); // what it left behind
      return failAfter(`exited with code ${exit} before it was ready`);
    }

    if (
      p.port !== undefined ? listeningPorts(paths).includes(p.port) : ctx.now() - startedAt >= READY_WITHOUT_PORT_MS
    ) {
      writeState(paths, { ...readState(paths, p.name)!, readyAt: ctx.now() });
      return true;
    }

    if (ctx.now() - startedAt >= p.readyTimeoutMs) {
      await stopProcess(ctx, p.name);
      return failAfter(`not ready after ${p.readyTimeoutMs / 1000}s (timeout)`);
    }

    await sleep(ctx.pollMs);
  }
}

async function startAll(ctx: RunnerContext, config: RunConfig, names?: string[]): Promise<void> {
  if (!(await runSetup(ctx, config))) {
    return;
  }

  const notStarted = new Set<string>();

  for (const name of startOrder(config, names)) {
    const p = config.processes.find((c) => c.name === name)!;
    const s = readState(ctx.paths, name);

    if (s && isAlive(ctx.paths, s)) {
      continue; // already running: left alone
    }

    await stopProcess(ctx, name); // survivors of an earlier run would hold its port

    const dep = p.after.find((a) => notStarted.has(a));

    if (dep) {
      writeState(ctx.paths, {
        name,
        pid: 0,
        starttime: '',
        port: p.port,
        startedAt: ctx.now(),
        blocked: true,
        failed: `waits for "${dep}", which did not start`,
      });
      notStarted.add(name);
    } else if (!(await startProcess(ctx, p))) {
      notStarted.add(name);
    }
  }
}

/** Stops in reverse start order; without names also alive state entries that are no longer in the config. */
async function stopAll(ctx: RunnerContext, config: RunConfig, names?: string[]): Promise<void> {
  const known = new Set(config.processes.map((p) => p.name));
  const extra = names ? [] : listStateNames(ctx.paths).filter((n) => !known.has(n));

  for (const name of [...extra, ...stopOrder(config, names)]) {
    const s = readState(ctx.paths, name);

    if (s) {
      await stopProcess(ctx, name);
      removeState(ctx.paths, name);
    }
  }
}

/** What up/restart start: the names (restart: plus what depends on them, as down stopped those too). */
const upNames = (config: RunConfig, action: Job['action'], names: string[]) =>
  names.length === 0 ? undefined : action === 'restart' ? stopOrder(config, names) : names;

/** The worker body. Runs detached from the calling exec; servers it starts outlive it. */
export async function runJob(ctx: RunnerContext, job: Job): Promise<void> {
  const { paths } = ctx;
  const me = { pid: process.pid, starttime: procStarttime(paths, process.pid) };

  // the front command took the lock for us and may exit any time: own it, and register so callers follow us
  writeJson(path.join(paths.lock, 'owner'), me);
  writeJob(paths, { ...job, workerPid: me.pid, workerStarttime: me.starttime });

  try {
    const config = configFor(ctx, job.action, job.names);

    if (config) {
      if (job.action !== 'up') {
        await stopAll(ctx, config, job.names.length ? job.names : undefined);
      }

      if (job.action !== 'down') {
        await startAll(ctx, config, upNames(config, job.action, job.names));
      }
    }
  } finally {
    writeJob(paths, { ...job, workerPid: me.pid, workerStarttime: me.starttime, state: 'done', finishedAt: ctx.now() });
    unlock(paths);
  }
}

/** Follows the running job, or takes the lock and starts a detached worker for a new one. */
export async function startJob(ctx: RunnerContext, action: Job['action'], names: string[]): Promise<Job> {
  const { paths } = ctx;

  for (const end = Date.now() + WORKER_START_MS; ; await sleep(ctx.pollMs)) {
    const current = readJob(paths);

    if (current?.state === 'running') {
      return current;
    }

    if (tryLock(paths)) {
      break;
    }

    if (Date.now() > end) {
      throw new Error('the runner lock is held by another process');
    }
  }

  const job: Job = { id: `${ctx.now().toString(36)}-${rand()}`, action, names, state: 'running', startedAt: ctx.now() };

  try {
    writeJob(paths, job);

    // double fork: the worker is reparented to init, out of the exec's process tree, and without BOLT_EXEC
    const where = JSON.stringify({
      root: paths.root,
      procRoot: paths.procRoot,
      projectDir: ctx.projectDir,
      pollMs: ctx.pollMs,
    });

    const sh = spawn('sh', ['-c', 'setsid "$@" >/dev/null 2>&1 &', 'sh', ...ctx.self, '__worker', where], {
      env: cleanEnv(ctx.env),
      stdio: 'ignore',
    });
    await new Promise((resolve, reject) => {
      sh.on('error', reject);
      sh.on('exit', resolve);
    });

    for (const end = Date.now() + WORKER_START_MS; ; await sleep(ctx.pollMs)) {
      const current = readJson<Job>(paths.job);

      if (current?.id === job.id && (current.workerPid !== undefined || current.state === 'done')) {
        return current;
      }

      if (Date.now() > end) {
        throw new Error('the runner worker did not start');
      }
    }
  } catch (err) {
    writeJob(paths, { ...job, state: 'done', finishedAt: ctx.now() });
    unlock(paths);
    throw err;
  }
}

function print(st: RunStatus, json: boolean | undefined): void {
  if (json) {
    out(JSON.stringify(st));
    return;
  }

  const lines: string[] = [];

  if (st.config !== 'ok') {
    lines.push(`config  ${st.config}  ${st.error ?? ''}`.trim());
  }

  if (st.setup && st.setup.state !== 'ok') {
    lines.push(['setup', st.setup.state, st.setup.step, st.setup.error].filter(Boolean).join('  '));
  }

  for (const p of st.processes) {
    lines.push([p.name, p.state, p.port, p.error].filter((v) => v !== undefined).join('  '));
  }

  out(lines.join('\n'));
}

async function logs(ctx: RunnerContext, name: string, lines: number, follow: boolean): Promise<number> {
  const file = ctx.paths.log(name);
  const tail = logTail(file, lines);

  if (tail.length) {
    out(tail.join('\n'));
  }

  for (let pos = fs.existsSync(file) ? fs.statSync(file).size : 0; follow; await sleep(ctx.pollMs)) {
    try {
      const size = fs.statSync(file).size;
      pos = size < pos ? 0 : pos; // truncated by a restart or capLog

      if (size > pos) {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(size - pos);
        fs.readSync(fd, buf, 0, buf.length, pos);
        fs.closeSync(fd);
        process.stdout.write(buf);
        pos = size;
      }
    } catch {
      // not created yet
    }
  }

  return 0;
}

const USAGE =
  'usage: rakit-run up|down|restart [name...] [--json] [--wait <s>] | status [--json] | logs <name|setup> [-n 200] [-f] | --version';

const usage = (message = USAGE) => {
  process.stderr.write(message + '\n');
  return 64;
};

const productionContext = (): RunnerContext => ({
  projectDir: '/home/project',
  paths: new RunnerPaths(),
  env: process.env,
  now: Date.now,
  pollMs: 1000,
  self: [process.execPath, fs.realpathSync(process.argv[1])],
});

export async function main(argv: string[], ctx: RunnerContext = productionContext()): Promise<number> {
  const [cmd, ...rest] = argv;

  if (cmd === '--version') {
    out(RUNNER_VERSION);
    return 0;
  }

  if (cmd === '__worker') {
    const where = JSON.parse(rest[0]) as { root: string; procRoot: string; projectDir: string; pollMs: number };

    const wctx = {
      ...ctx,
      projectDir: where.projectDir,
      paths: new RunnerPaths(where.root, where.procRoot),
      pollMs: where.pollMs,
    };

    const job = readJson<Job>(wctx.paths.job);

    if (job?.state !== 'running' || job.workerPid !== undefined) {
      return 1; // given up on by the front command, or taken by another worker
    }

    try {
      await runJob(wctx, job);
      return 0;
    } catch (err) {
      fs.appendFileSync(path.join(where.root, 'worker.log'), `${new Date().toISOString()} ${(err as Error).stack}\n`);
      return 1;
    }
  }

  let values: { json?: boolean; wait?: string; lines?: string; follow?: boolean };
  let names: string[];

  try {
    ({ values, positionals: names } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        wait: { type: 'string' },
        lines: { type: 'string', short: 'n' },
        follow: { type: 'boolean', short: 'f' },
      },
    }));
  } catch (err) {
    return usage((err as Error).message);
  }

  if (cmd === 'status') {
    print(status(ctx), values.json);
    return 0;
  }

  if (cmd === 'logs') {
    const lines = Number(values.lines ?? 200);

    if (
      names.length !== 1 ||
      (names[0] !== 'setup' && !NAME_RE.test(names[0])) ||
      !Number.isInteger(lines) ||
      lines < 0
    ) {
      return usage();
    }

    return logs(ctx, names[0], lines, values.follow === true);
  }

  if (cmd !== 'up' && cmd !== 'down' && cmd !== 'restart') {
    return usage();
  }

  const waitMs = values.wait === undefined ? Infinity : Number(values.wait) * 1000;

  if (!(waitMs >= 0)) {
    return usage('--wait needs a number of seconds');
  }

  const config = configFor(ctx, cmd, names);

  if (!config) {
    print(status(ctx), values.json);
    return 2;
  }

  const unknown = names.find((n) => !config.processes.some((p) => p.name === n));

  if (unknown) {
    return usage(`unknown process "${unknown}"`);
  }

  let job: Job;

  try {
    job = await startJob(ctx, cmd, names);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    return 1;
  }

  const followed = job.action !== cmd || job.names.join() !== names.join();

  if (!values.json && followed) {
    process.stderr.write(`busy: ${job.action} ${job.names.join(' ')}\n`);
  }

  let st = status(ctx);

  for (const end = Date.now() + waitMs; st.job?.id === job.id && st.job.state === 'running' && Date.now() < end;) {
    await sleep(ctx.pollMs);
    st = status(ctx);
  }

  print(followed ? { ...st, busy: { action: job.action, names: job.names } } : st, values.json);

  if (st.config !== 'ok') {
    return 2;
  }

  if (cmd === 'down' || st.job?.state === 'running') {
    return 0;
  }

  const targets = new Set(startOrder(config, upNames(config, cmd, names)));

  const failed =
    st.setup?.state === 'failed' ||
    st.processes.some((p) => targets.has(p.name) && (p.state === 'failed' || p.state === 'blocked'));

  return failed ? 1 : 0;
}

function isEntryScript(): boolean {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isEntryScript()) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
