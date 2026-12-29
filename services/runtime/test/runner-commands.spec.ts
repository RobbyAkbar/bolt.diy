import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RunnerPaths,
  listStateNames,
  main,
  readJob,
  readState,
  status,
  type RunStatus,
  type RunnerContext,
} from '../src/runner/rakit-run.js';
import { until } from './helpers.js';

// The worker is re-run from source: the host Node executes .ts natively.
const RUNNER = fileURLToPath(new URL('../src/runner/rakit-run.ts', import.meta.url));

// The runner stops every process in /proc tagged with a name: names of this run only keep two suite runs on one host apart.
const uniq = (name: string) => `${name}-${process.pid}`;
const [DB, WEB, API, OLD] = ['db', 'web', 'api', 'old'].map(uniq);

let tmp: string;
let project: string;
let ctx: RunnerContext;
let extraPids: number[];
let foreign: net.Server | undefined;

const makeCtx = (env: NodeJS.ProcessEnv = process.env): RunnerContext => ({
  projectDir: project,
  paths: new RunnerPaths(path.join(tmp, 'rakit')),
  env: { ...env, RAKIT_TEST: tmp },
  now: Date.now,
  pollMs: 50,
  self: [process.execPath, RUNNER],
});

const writeConfig = (processes: object[], setup?: object[]) =>
  fs.writeFileSync(path.join(project, '.rakit/run.json'), JSON.stringify({ version: 1, setup, processes }));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** A node server that records its name in stop.log on SIGTERM and listens after `delayMs`. */
const server = (name: string, port: number, delayMs = 0) =>
  `exec node -e "process.on('SIGTERM',()=>{require('fs').appendFileSync('${tmp}/stop.log','${name},');process.exit(0)});` +
  `setTimeout(()=>require('net').createServer().listen(${port}),${delayMs})"`;

/** Runs `fn` with stdout captured; returns the printed lines. */
async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  let out = '';

  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    out += String(chunk);
    return true;
  });

  try {
    const result = await fn();
    return { result, lines: out.split('\n').filter(Boolean) };
  } finally {
    spy.mockRestore();
  }
}

async function run(args: string[], c = ctx) {
  const { result: code, lines } = await capture(() => main(args, c));
  const json = lines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as RunStatus);

  return { code, lines, json: json.at(-1)! };
}

const proc = (s: RunStatus, name: string) => s.processes.find((p) => p.name === name)!;

/** Gone or a zombie waiting to be reaped. */
function gone(pid: number) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z');
  } catch {
    return true;
  }
}

/** Process groups of live processes tagged RAKIT_RUN=<name> by this test. */
/** Live pids started for this test (optionally only those tagged RAKIT_RUN=<name>). */
function testPids(name?: string): number[] {
  return fs
    .readdirSync('/proc')
    .filter((p) => /^\d+$/.test(p))
    .map(Number)
    .filter((pid) => {
      try {
        const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');

        return (
          env.includes(`RAKIT_TEST=${tmp}`) && (name === undefined || env.includes(`RAKIT_RUN=${name}`)) && !gone(pid)
        );
      } catch {
        return false; // vanished or not ours
      }
    });
}

/** Process groups of live processes tagged RAKIT_RUN=<name> by this test. */
function groupsOf(name: string): Set<string> {
  return new Set(
    testPids(name).map((pid) => {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');

      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2];
    }),
  );
}

const portFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, () => s.close(() => resolve(true)));
  });

const environOf = (pid: number) => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');

const kill = (pid: number, signal: NodeJS.Signals = 'SIGKILL') => {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rakit-cmd-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(path.join(project, '.rakit'), { recursive: true });
  ctx = makeCtx();
  extraPids = [];
  foreign = undefined;
});

afterEach(async () => {
  const job = readJob(ctx.paths);

  if (job?.state === 'running' && job.workerPid) {
    kill(job.workerPid);
  }

  if (fs.existsSync(path.join(project, '.rakit/run.json'))) {
    await run(['down'], ctx).catch(() => undefined);
  }

  for (const name of listStateNames(ctx.paths)) {
    const s = readState(ctx.paths, name);

    if (s?.pid) {
      kill(-s.pid);
    }
  }

  extraPids.forEach((pid) => kill(pid));
  testPids().forEach((pid) => kill(pid)); // also setsid'd survivors
  foreign?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('rakit-run commands', () => {
  it('up starts processes in after order and reports running with readyAt', async () => {
    const [a, b] = [await freePort(), await freePort()];
    writeConfig([
      { name: WEB, command: server(WEB, b), port: b, after: [DB] },
      { name: DB, command: server(DB, a, 300), port: a },
    ]);

    const { code, json } = await run(['up', '--json']);

    expect(code).toBe(0);
    expect(json.config).toBe('ok');
    expect(json.job?.state).toBe('done');
    expect(json.processes.map((p) => [p.name, p.state, p.port])).toEqual([
      [WEB, 'running', b],
      [DB, 'running', a],
    ]);
    expect(proc(json, DB).readyAt).toBeGreaterThan(0);
    expect(proc(json, WEB).startedAt).toBeGreaterThanOrEqual(proc(json, DB).readyAt!);
  });

  it('up is idempotent: a second up keeps the same pids', async () => {
    const port = await freePort();
    writeConfig([{ name: DB, command: server(DB, port), port }]);

    const first = await run(['up', '--json']);
    const second = await run(['up', '--json']);

    expect(second.code).toBe(0);
    expect(proc(second.json, DB).state).toBe('running');
    expect(proc(second.json, DB).pid).toBe(proc(first.json, DB).pid);
    expect(second.json.job?.id).not.toBe(first.json.job?.id);
  });

  it('a second up while a job runs follows that job', async () => {
    const [a, b] = [await freePort(), await freePort()];
    writeConfig([
      { name: DB, command: server(DB, a, 500), port: a },
      { name: WEB, command: server(WEB, b), port: b, after: [DB] },
    ]);

    const { result, lines } = await capture(() =>
      Promise.all([main(['up', '--json'], ctx), main(['up', '--json'], ctx)]),
    );

    const ids = lines.filter((l) => l.startsWith('{')).map((l) => (JSON.parse(l) as RunStatus).job?.id);

    expect(result).toEqual([0, 0]);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]);
    expect(status(ctx).processes.map((p) => p.state)).toEqual(['running', 'running']);
    expect(groupsOf(DB).size).toBe(1);
    expect(groupsOf(WEB).size).toBe(1);
  });

  it('up fails a process whose port is taken by a foreign listener', async () => {
    const [a, b] = [await freePort(), await freePort()];
    foreign = net.createServer().listen(a);
    await new Promise((r) => foreign!.once('listening', r));
    writeConfig([
      { name: DB, command: server(DB, a), port: a },
      { name: API, command: server(API, b), port: b, after: [DB] },
    ]);

    const { code, json } = await run(['up', '--json']);

    expect(code).toBe(1);
    expect(proc(json, DB).state).toBe('failed');
    expect(proc(json, DB).error).toContain('already in use');
    expect(proc(json, API).state).toBe('blocked');
    expect(foreign.listening).toBe(true);
    expect(groupsOf(DB).size).toBe(0);
  });

  it('up reports failed with logTail when a process exits before ready', async () => {
    writeConfig([{ name: DB, command: 'echo boom; exit 3' }]);

    const { code, json } = await run(['up', '--json']);

    expect(code).toBe(1);
    expect(proc(json, DB)).toMatchObject({ state: 'failed', exitCode: 3 });
    expect(proc(json, DB).logTail).toContain('boom');
  });

  it('up times out a process that never opens its port', async () => {
    const port = await freePort();
    writeConfig([{ name: DB, command: 'sleep 1000', port, readyTimeout: 1 }]);

    const { code, json } = await run(['up', '--json']);
    const pid = readState(ctx.paths, DB)!.pid;

    expect(code).toBe(1);
    expect(proc(json, DB).state).toBe('failed');
    expect(proc(json, DB).error).toContain('timeout');
    await until(() => gone(pid), 3000);
  });

  it('a process whose cwd leaves the project or is missing fails', async () => {
    const [a, b] = [uniq('a'), uniq('b')];

    fs.symlinkSync(os.tmpdir(), path.join(project, 'out'));
    writeConfig([
      { name: a, command: 'sleep 1000', cwd: 'out' },
      { name: b, command: 'sleep 1000', cwd: 'nope' },
    ]);

    const { code, json } = await run(['up', '--json']);

    expect(code).toBe(1);
    expect(proc(json, a)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('cwd leaves the project'),
    });
    expect(proc(json, b)).toMatchObject({ state: 'failed', error: expect.stringContaining('does not exist') });
  });

  it('setup failure stops up', async () => {
    const port = await freePort();
    writeConfig([{ name: DB, command: server(DB, port), port }], [{ name: 'deps', command: 'echo nope; exit 1' }]);

    const { code, json } = await run(['up', '--json']);

    expect(code).toBe(1);
    expect(json.setup).toMatchObject({ state: 'failed', step: 'deps' });
    expect(json.setup?.logTail).toContain('nope');
    expect(proc(json, DB).state).toBe('stopped');
    expect(listStateNames(ctx.paths)).toEqual([]);
  });

  it('setup step timeout fails setup', async () => {
    const port = await freePort();
    writeConfig([{ name: DB, command: server(DB, port), port }], [{ name: 'deps', command: 'sleep 5', timeout: 1 }]);

    const started = Date.now();
    const { code, json } = await run(['up', '--json']);

    expect(code).toBe(1);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(json.setup?.state).toBe('failed');
    expect(json.setup?.error).toContain('timeout');
    expect(proc(json, DB).state).toBe('stopped');
  });

  it('down stops in reverse order and kills the whole process group', async () => {
    const [a, b] = [await freePort(), await freePort()];
    writeConfig([
      { name: DB, command: server(DB, a), port: a },
      { name: WEB, command: `sleep 1000 & echo $! > ${tmp}/child.pid; ${server(WEB, b)}`, port: b, after: [DB] },
    ]);
    expect((await run(['up'])).code).toBe(0);

    const child = Number(fs.readFileSync(`${tmp}/child.pid`, 'utf8'));
    extraPids.push(child);
    expect(gone(child)).toBe(false);

    const { code, json } = await run(['down', '--json']);

    expect(code).toBe(0);
    expect(json.processes.map((p) => p.state)).toEqual(['stopped', 'stopped']);
    expect(fs.readFileSync(`${tmp}/stop.log`, 'utf8')).toBe(`${WEB},${DB},`);
    await until(() => gone(child), 3000);
  });

  it('down stops a running process that is no longer in the config', async () => {
    const [a, b] = [await freePort(), await freePort()];
    writeConfig([
      { name: DB, command: server(DB, a), port: a },
      { name: OLD, command: server(OLD, b), port: b },
    ]);
    expect((await run(['up'])).code).toBe(0);

    const pid = readState(ctx.paths, OLD)!.pid;
    writeConfig([{ name: DB, command: server(DB, a), port: a }]);

    expect((await run(['down'])).code).toBe(0);

    await until(() => gone(pid), 3000);
    expect(listStateNames(ctx.paths)).toEqual([]);
  });

  // PostgreSQL runs as its own user: without CAP_SYS_PTRACE even root cannot read that process's environ.
  it('sees and stops a server whose environ it may not read', async () => {
    const port = await freePort();
    const node = `${tmp}/node`;
    fs.copyFileSync(process.execPath, node);
    fs.chmodSync(node, 0o111); // the kernel hides /proc/<pid> of a program its user may not read

    const root = process.getuid!() === 0 ? 'setpriv --reuid=65534 --clear-groups ' : '';
    const program = root ? process.execPath : node;
    writeConfig([
      { name: DB, command: `exec ${root}${program} -e "require('net').createServer().listen(${port})"`, port },
    ]);
    expect((await run(['up'])).code).toBe(0);

    const { pid } = readState(ctx.paths, DB)!;
    extraPids.push(pid);
    expect(() => environOf(pid)).toThrow(/EACCES|EPERM/);
    expect(proc(status(ctx), DB).state).toBe('running');

    expect((await run(['down'])).code).toBe(0);
    await until(() => gone(pid), 3000);
  });

  it('down stops a backgrounded child that outlived its exited leader', async () => {
    const port = await freePort();
    writeConfig([
      {
        name: DB,
        command: `node -e "require('net').createServer().listen(${port})" & echo $! > ${tmp}/child.pid; sleep 1; exit 0`,
        port,
      },
    ]);
    expect((await run(['up'])).code).toBe(0);
    await until(() => proc(status(ctx), DB).state === 'exited', 5000);

    const child = Number(fs.readFileSync(`${tmp}/child.pid`, 'utf8'));
    extraPids.push(child);
    expect(gone(child)).toBe(false);

    expect((await run(['down'])).code).toBe(0);

    await until(() => gone(child), 3000);
    expect(await portFree(port)).toBe(true);

    const again = await run(['up', '--json']);
    expect(again.code).toBe(0);
    expect(proc(again.json, DB).error ?? '').not.toContain('already in use');
  });

  it('a process that fails before ready leaves no survivors', async () => {
    writeConfig([{ name: DB, command: 'sleep 1000 & setsid sleep 1001 & sleep 0.2; exit 3' }]);

    const { code, json } = await run(['up', '--json']);

    expect(code).toBe(1);
    expect(proc(json, DB)).toMatchObject({ state: 'failed', exitCode: 3 });
    expect(testPids(DB)).toEqual([]);
  });

  it('a process that exits after ready is exited', async () => {
    const port = await freePort();
    writeConfig([
      {
        name: DB,
        command: `node -e "require('net').createServer().listen(${port});setTimeout(()=>process.exit(5),400)"`,
        port,
      },
    ]);

    expect((await run(['up'])).code).toBe(0);

    await until(() => proc(status(ctx), DB).state === 'exited', 3000);
  });

  it('started processes do not carry BOLT_EXEC', async () => {
    ctx = makeCtx({ ...process.env, BOLT_EXEC: 't' });

    const port = await freePort();
    writeConfig([{ name: DB, command: server(DB, port, 1000), port }]);

    expect((await run(['up', '--wait', '0'])).code).toBe(0);

    const worker = readJob(ctx.paths)!.workerPid!;
    expect(environOf(worker)).not.toContain('BOLT_EXEC=t');

    await until(() => proc(status(ctx), DB).state === 'running', 5000);

    const env = environOf(readState(ctx.paths, DB)!.pid);
    expect(env).toContain(`RAKIT_RUN=${DB}`);
    expect(env).not.toContain('BOLT_EXEC=t');
  });

  it('--wait 0 returns at once with job.state running', async () => {
    const port = await freePort();
    writeConfig([{ name: DB, command: server(DB, port, 1500), port }]);

    const started = Date.now();
    const { code, json } = await run(['up', '--json', '--wait', '0']);

    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(json.job?.state).toBe('running');
  });

  it('down without names stops alive processes when run.json is invalid', async () => {
    const port = await freePort();
    writeConfig([{ name: DB, command: server(DB, port), port }]);
    expect((await run(['up'])).code).toBe(0);

    const pid = readState(ctx.paths, DB)!.pid;
    fs.writeFileSync(path.join(project, '.rakit/run.json'), '{');

    expect((await run(['down', DB])).code).toBe(2);
    expect(gone(pid)).toBe(false);
    expect((await run(['up'])).code).toBe(2);

    const { json } = await run(['down', '--json']);

    expect(json.config).toBe('invalid');
    expect(json.job?.action).toBe('down');
    await until(() => gone(pid), 3000);
    expect(listStateNames(ctx.paths)).toEqual([]);
  });

  it('status lists alive processes when run.json is missing', async () => {
    const port = await freePort();
    writeConfig([{ name: DB, command: server(DB, port), port }]);
    expect((await run(['up'])).code).toBe(0);

    const pid = readState(ctx.paths, DB)!.pid;
    fs.rmSync(path.join(project, '.rakit/run.json'));

    const s = status(ctx);

    expect(s.config).toBe('missing');
    expect(s.error).toBeDefined();
    expect(s.processes).toEqual([expect.objectContaining({ name: DB, state: 'running', port, pid })]);

    expect((await run(['down'])).code).toBe(2);
    await until(() => gone(pid), 3000);
    expect(status(ctx).processes).toEqual([]);
  });

  it('a restart while an up job runs reports busy with the up job', async () => {
    const port = await freePort();
    writeConfig([{ name: DB, command: server(DB, port, 1000), port }]);

    const up = await run(['up', '--json', '--wait', '0']);
    const restart = await run(['restart', '--json']);

    expect(up.json.busy).toBeUndefined();
    expect(restart.code).toBe(0);
    expect(restart.json.job?.id).toBe(up.json.job?.id);
    expect(restart.json.busy).toEqual({ action: 'up', names: [] });
    expect(proc(restart.json, DB).state).toBe('running');
  });

  it('main returns 2 for a missing config and 64 for an unknown command', async () => {
    expect((await run(['up'])).code).toBe(2);
    expect((await run(['status', '--json'])).json.config).toBe('missing');
    expect((await run(['bogus'])).code).toBe(64);
  });
});
